/**
 * 节点运行时（Phase 0b）。
 *
 * 组成：
 * - 传输/身份：js-libp2p + Noise
 * - 公告平面：gossipsub（StrictSign），topic = `/rag/d/<sha256(domain)[:32]>`
 * - 发现平面：LAN Kademlia DHT（provider 记录：域哈希 → 提供该域的 peer）
 * - 查询平面：`/p2p-rag/search/1.0.0`
 *
 * 硬规则（设计 §4.3 / §4.4）：
 * - 公告作者身份**只取自验签通过的签名者**，payload 自报 peer_id 只用于检测冒名。
 * - 服务端**绝不转发、再搜索**（禁止递归扇出，深度 = 1）。
 * - 写/读失败必须显式报错，**不得静默返回空结果**。
 */

import { identify } from '@libp2p/identify';
import { gossipsub, StrictSign } from '@libp2p/gossipsub';
import { kadDHT, removePublicAddressesMapper } from '@libp2p/kad-dht';
import type { KadDHT } from '@libp2p/kad-dht';
import type { GossipSub } from '@libp2p/gossipsub';
import type { Identify } from '@libp2p/identify';
import type { Ping } from '@libp2p/ping';
import { noise } from '@libp2p/noise';
import { ping } from '@libp2p/ping';
import { tcp } from '@libp2p/tcp';
import { yamux } from '@libp2p/yamux';
import { multiaddr } from '@multiformats/multiaddr';
import type { Stream } from '@libp2p/interface';
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';
import { createLibp2p } from 'libp2p';
import type { Libp2p } from 'libp2p';

import { chunkId } from '../../core/src/contract.ts';
import type { Corpus } from '../../core/src/index.ts';
import { buildAdvert, checkAdvert, parseAdvert, DEFAULT_NODE_ANNOUNCE_INTERVAL_MS } from './advert.ts';
import type { Advert } from './advert.ts';
import { merkleRoot } from './merkle.ts';
import { createResilienceState } from './resilience.ts';
import type { ResilienceState } from './resilience.ts';
import {
  DEFAULT_RESPONSE_MODE,
  ErrorCode,
  PROTOCOL_ID,
  ResponseMode,
  advertTopic,
  decodeMessage,
  domainHash,
  encodeMessage,
  hitsDigest,
  isAdvertTopic,
  makeSnippet,
  randomNonce,
  validateRequest,
} from './protocol.ts';
import type { SearchRequest, SearchResponse, WireHit } from './protocol.ts';

export interface NodeMetrics {
  adverts_sent: number;
  adverts_received: number;
  adverts_rejected_spoofed: number;
  adverts_rejected_embed_mismatch: number;
  adverts_rejected_malformed: number;
  queries_received: number;
  queries_rejected_embed_mismatch: number;
  queries_rejected_domain: number;
  queries_rejected_bad_request: number;
  queries_failed: number;
  /**
   * 因**故障注入**而被人为破坏掉的请求数（仅实测模式会非 0）。
   *
   * 它的作用是**独立取证**：客户端侧看到「超时/失败」时，
   * 需要有一个不依赖客户端的证据证明故障确实被注入了。
   */
  faults_injected: number;
}

/**
 * **仅供韧性实测使用**的请求级故障注入模式。
 *
 * - `fail_first_per_nonce`：**同一个 nonce 的第一次请求直接断开流**，
 *   之后的同 nonce 请求正常应答。
 *   客户端重试时**复用同一个 nonce**（请求对象只构造一次），
 *   所以这个模式精确模拟「一次瞬时故障 ⇒ 重试可救回」。
 * - `fail_all`：所有请求都断开流（客户端看到通信失败 ⇒ 可重试）。
 * - `delay_all`：所有请求都延迟 `delayMs` 后再应答
 *   （配合客户端超时 ⇒ 稳定触发超时）。
 * - `reject_all`：所有请求都返回**带错误码的显式拒答**
 *   （客户端看到 `rejected` ⇒ 按口径不重试）。
 */
export type FaultMode = 'fail_first_per_nonce' | 'fail_all' | 'delay_all' | 'reject_all';

export interface FaultInjection {
  mode: FaultMode;
  /** `delay_all` 的延迟毫秒数，默认 3000 */
  delayMs?: number;
}

export interface RagNodeOptions {
  /** 本节点持有的语料（每个语料一个域） */
  corpora: Corpus[];
  /** 监听地址，默认 127.0.0.1 随机端口 */
  listen?: string[];
  /** 引导节点 multiaddr */
  bootstrap?: string[];
  /** 公告重发间隔（毫秒），默认 1s（第 26.5 轮由 30s 下调） */
  announceIntervalMs?: number;
  /** DHT provider 记录重发间隔（毫秒），默认 60s */
  provideIntervalMs?: number;
  /** 是否启用 LAN DHT，默认 true */
  useDht?: boolean;
  /** 客户端默认超时（毫秒） */
  requestTimeoutMs?: number;
  /** 查询方使用的嵌入指纹（纯客户端节点没有语料时必须显式给出） */
  localEmbedFp?: string;
  /**
   * 副本组标识（Phase 2）：持有**完全相同内容**的节点用同一个标识。
   *
   * 客户端据此在 R≥2 时做跨副本交叉比对（分数一致性 + 少报检测）。
   * 缺省 '' = 未声明 ⇒ 该节点不参与集合一致性比对（只参与分数一致性比对）。
   */
  replicaGroup?: string;
  /**
   * gossipsub 的 IP 共址惩罚策略（默认 'off' = 关闭该惩罚）。
   *
   * 背景：gossipsub 默认 `IPColocationFactorWeight = -5`、
   * `IPColocationFactorThreshold = 10` —— 同一源 IP 上的 peer 超过 10 个之后，
   * 罚分按 (n-10)² 累加，score 很快变负。负分 peer 会被
   * `GRAFT: ignoring peer with negative score` 拒绝、被 heartbeat 以
   * `Prune peer with negative score` 踢出 mesh ⇒ mesh 塌成 0，公告根本发不出去
   * （`selectPeersToPublish()` 选出 0 个 peer，而 `allowPublishToZeroTopicPeers`
   * 会让这次发布**静默丢弃**，不报错）。
   *
   * 为什么本项目默认关掉：
   * 1. 部署模型是内网 / 家庭 / 企业局域网，多个**合法**节点经常共用同一个
   *    出口 IP（NAT 后面的一整间办公室 / 一栋楼），用默认参数会把它们判成 Sybil
   *    并踢出 mesh —— 这是对真实用户更危险的失败模式；
   * 2. 本项目的 peer 由 DHT provider 记录 + bootstrap 引入，是**受控组网**，
   *    不做公网级 permissionless pubsub 的 IP 级 Sybil 防护；
   * 3. 单机测试床（R 份副本同机）本来就会同 IP 共址，测不出真实行为。
   *
   * 代价：失去 IP 维度的 Sybil 惩罚。若要把节点暴露到公网并做无许可接入，
   * 用 'default' 开回 gossipsub 默认惩罚。
   */
  ipColocationPenalty?: 'off' | 'default';
  /**
   * **仅供投毒抵抗实测使用**：跳过语料的入库自检（`chunk_id` 逐条重算比对）。
   *
   * 默认 false = 语料不自洽就**拒绝启动**（设计 Phase 0 验收④）。
   * 这道自检挡的是「快照被截断/拼接/参数不符」，它**不是**对恶意持有者的防御：
   * 真实攻击者持有者根本不会做自检，照样能把篡改后的语料端出去。
   *
   * 打开这个开关 = 「模拟一个不做自检的恶意持有者」，让 P2-2 的投毒实测
   * 能把篡改文本真正送到客户端面前，验证**客户端侧**的内容级校验
   * （丢命中 + 显式报错）是否成立。
   *
   * **绝不可在生产里打开**：它等于允许节点端出自相矛盾的语料。
   */
  allowInconsistentCorpus?: boolean;
  /**
   * **仅供韧性实测使用**：请求级故障注入。
   *
   * 默认 undefined = 不注入任何故障，行为与改造前完全一致。
   *
   * 为什么需要它：韧性（重试 / 限流 / 合并 / 缓存）的价值**只有在有故障时**才谈得上，
   * 而「第一次请求失败、第二次成功」这种瞬时故障**没法靠自然涌现复现**
   * （真实网络抖动不可控、不可重复）。没有确定性注入，就只能给出
   * 「理论上重试能救回」这种**不可复核**的结论。
   *
   * 口径纪律：
   * - 这是**测量脚手架**，不是产品功能 —— 不改协议、不改默认值、不改正常路径；
   * - 注入计数记在 `metrics.faults_injected`，可与客户端侧现象**互相印证**；
   * - **绝不可在生产里打开**：那等于给自己人制造故障。
   */
  faultInjection?: FaultInjection;
  log?: (msg: string) => void;
}

/** 域 → 提供该域的 peer（按 peer id 存最新公告） */
export type RouteTable = Map<string, Map<string, Advert>>;

/**
 * 本节点实际装的服务集合。
 * `dht` 是可选的（`useDht=false` 时不装）—— 写成可选键，
 * `createLibp2p` 的 services 映射类型就会自动把它标成可选，无需强转。
 * 注意：这里必须用 `type` 而不是 `interface` —— interface 没有隐式索引签名，
 * 满足不了 `createLibp2p<T extends ServiceMap>` 的约束。
 */
type RagServiceMap = {
  identify: Identify;
  ping: Ping;
  pubsub: GossipSub;
  dht?: KadDHT;
};

/**
 * libp2p 3.x 把 `components`（含 `privateKey`）移出了公开的 `Libp2p` 接口，
 * 但运行时仍然存在 —— 回执签名必须用节点私钥。
 * 这里显式声明我们真正用到的那一小块，避免在业务代码里到处 `as any`。
 */
interface Libp2pPrivateKeyAccess {
  components: {
    privateKey: { sign(data: Uint8Array): Promise<Uint8Array> };
  };
}

/** 节点内部持有的 libp2p 实例类型 */
export type RagLibp2p = Libp2p<RagServiceMap> & Libp2pPrivateKeyAccess;

const encoder = new TextEncoder();

/** 域哈希 → DHT provider 记录用的 CID */
export async function domainCid(domainH: string): Promise<CID> {
  const digest = await sha256.digest(encoder.encode(domainH));
  return CID.create(1, raw.code, digest);
}

export class RagNode {
  readonly libp2p: RagLibp2p;
  readonly metrics: NodeMetrics = {
    adverts_sent: 0,
    adverts_received: 0,
    adverts_rejected_spoofed: 0,
    adverts_rejected_embed_mismatch: 0,
    adverts_rejected_malformed: 0,
    queries_received: 0,
    queries_rejected_embed_mismatch: 0,
    queries_rejected_domain: 0,
    queries_rejected_bad_request: 0,
    queries_failed: 0,
    faults_injected: 0,
  };

  /** 域 → 本地语料 */
  readonly corpora = new Map<string, Corpus>();
  /** 域 → Merkle 根（公告用） */
  readonly roots = new Map<string, string>();
  /** 域 → 当前 epoch */
  readonly epochs = new Map<string, number>();
  /** 查询方使用的嵌入指纹（可显式指定；否则取本地语料的指纹） */
  private readonly explicitEmbedFp?: string;
  /** 域哈希 → (peer id → 公告) */
  readonly routes: RouteTable = new Map();
  /**
   * 热路径路由缓存：域哈希 → 最近一次「发现到的持有者 + 发现时刻」。
   *
   * 设计 §5.6：「冷启动发现慢」的对策之一是**热路径必须缓存「域 → peer 地址」**。
   * 没有它的话，每次查询都要重等一个完整的公告静默窗口（≥ 公告周期），
   * 热 p95 会被发现延迟而不是查询平面本身支配。
   */
  readonly routeCache = new Map<
    string,
    { peers: Set<string>; announceIntervalMs: number; at: number }
  >();

  /**
   * 客户端韧性状态：每 peer 限流器 / 请求合并器 / 结果缓存。
   *
   * 挂在**节点**上而不是查询上：合并与缓存必须跨查询共享
   * （同 key 的并发查询要能搭同一趟车，重复查询要能复用同一份结果）。
   */
  readonly resilience: ResilienceState = createResilienceState();

  readonly dht: KadDHT | null = null;
  readonly requestTimeoutMs: number;

  private readonly announceIntervalMs: number;
  private readonly provideIntervalMs: number;
  /** 副本组标识（Phase 2）；'' = 未声明 */
  private readonly replicaGroup: string;
  /** 故障注入配置（仅实测用；null = 不注入） */
  private readonly fault: FaultInjection | null;
  /** 已经见过故障的 nonce（`fail_first_per_nonce` 模式用） */
  private readonly faultNonces = new Set<string>();
  /** 引导节点 multiaddr（启动时拨号） */
  private readonly bootstrap: string[] | undefined;
  readonly log: (msg: string) => void;
  private timers: NodeJS.Timeout[] = [];
  private subscribed = new Set<string>();
  private started = false;

  private constructor(
    libp2p: RagLibp2p,
    opts: RagNodeOptions,
    dht: KadDHT | null,
  ) {
    this.libp2p = libp2p;
    this.dht = dht;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 8_000;
    this.announceIntervalMs = opts.announceIntervalMs ?? DEFAULT_NODE_ANNOUNCE_INTERVAL_MS;
    this.provideIntervalMs = opts.provideIntervalMs ?? 60_000;
    this.replicaGroup = opts.replicaGroup ?? '';
    this.fault = opts.faultInjection ?? null;
    this.bootstrap = opts.bootstrap;
    this.log = opts.log ?? (() => {});
    this.explicitEmbedFp = opts.localEmbedFp;

    for (const corpus of opts.corpora) {
      this.corpora.set(corpus.manifest.domain, corpus);
      this.roots.set(
        corpus.manifest.domain,
        merkleRoot(corpus.records.map((r) => r.chunk_id)),
      );
      this.epochs.set(corpus.manifest.domain, 1);
    }
  }

  static async create(opts: RagNodeOptions): Promise<RagNode> {
    const useDht = opts.useDht ?? true;
    const libp2p = (await createLibp2p<RagServiceMap>({
      addresses: { listen: opts.listen ?? ['/ip4/127.0.0.1/tcp/0'] },
      transports: [tcp()],
      connectionEncrypters: [noise()],
      // libp2p 3.x 不再自带默认流复用器；不显式配置会导致
      // "MuxerUnavailableError: Connection is not multiplexed"，
      // 进而 gossipsub 拿不到任何 peer（连接能建，但开不了流）。
      streamMuxers: [yamux()],
      services: {
        identify: identify(),
        ping: ping(),
        pubsub: gossipsub({
          globalSignaturePolicy: StrictSign,
          allowPublishToZeroTopicPeers: true,
          // IP 共址惩罚：默认关闭（见 RagNodeOptions.ipColocationPenalty 的理由）。
          // 权重置 0 = 关闭该惩罚（gossipsub 的取值校验允许 0 表示禁用），
          // 其余打分参数（阈值、白名单等）保持库默认。
          ...(opts.ipColocationPenalty === 'default'
            ? {}
            : { scoreParams: { IPColocationFactorWeight: 0 } }),
        }),
        ...(useDht
          ? {
              dht: kadDHT({
                protocol: '/ipfs/lan/kad/1.0.0',
                clientMode: false,
                peerInfoMapper: removePublicAddressesMapper,
                allowQueryWithZeroPeers: true,
              }),
            }
          : {}),
      },
    })) as RagLibp2p;

    const dht = libp2p.services.dht ?? null;
    const node = new RagNode(libp2p, opts, dht);

    // 语料自检：快照被截断 / 拼接 / 参数不符时必须**显式报错**，
    // 不能带着一份不自洽的语料开张（设计 Phase 0 验收④）。
    //
    // `allowInconsistentCorpus` 只给 P2-2 投毒实测用：真实攻击者不做自检，
    // 打开它 = 「模拟一个恶意持有者」，把篡改语料送到客户端面前。
    for (const corpus of opts.corpora) {
      const report = corpus.verify();
      if (report.mismatches.length > 0 && !opts.allowInconsistentCorpus) {
        await libp2p.stop();
        throw new Error(
          `语料 ${corpus.manifest.domain} 的 chunk_id 有 ${report.mismatches.length} 条对不上，拒绝启动`,
        );
      }
      if (report.mismatches.length > 0) {
        // 投毒实测模式：明确记一条警告，不能静默放行
        console.warn(
          `[node][投毒实测模式] 语料 ${corpus.manifest.domain} 有 ${report.mismatches.length} 条 chunk_id 对不上，` +
            '已跳过入库自检（模拟恶意持有者）',
        );
      }
      if (report.manifestMismatches.length > 0) {
        await libp2p.stop();
        throw new Error(
          `语料 ${corpus.manifest.domain} 的 manifest 与实际内容不一致：${report.manifestMismatches.join('；')}`,
        );
      }
    }

    await node.#registerProtocol();
    return node;
  }

  get peerId(): string {
    return this.libp2p.peerId.toString();
  }

  /** 查询方使用的嵌入指纹 */
  get localEmbedFp(): string {
    if (this.explicitEmbedFp) return this.explicitEmbedFp;
    for (const corpus of this.corpora.values()) return corpus.manifest.embed_fp;
    return '';
  }

  get multiaddrs(): string[] {
    return this.libp2p.getMultiaddrs().map((m) => m.toString());
  }

  /** 本节点的公告周期（毫秒）——客户端据此推导等待窗口 */
  get announceInterval(): number {
    return this.announceIntervalMs;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    // 公告订阅：只订阅自己持有的域（收到的公告用来更新路由表）
    for (const domain of this.corpora.keys()) {
      this.subscribeDomain(domain);
    }

    this.libp2p.services.pubsub.addEventListener('message', (ev) => {
      void this.#onPubsubMessage(ev.detail);
    });

    // 引导节点
    for (const addr of this.bootstrap ?? []) {
      try {
        await this.libp2p.dial(multiaddr(addr));
      } catch (err) {
        this.log(`[bootstrap] 拨号失败 ${addr}: ${(err as Error).message}`);
      }
    }

    await this.publishAdverts();
    this.timers.push(
      setInterval(() => {
        void this.publishAdverts();
      }, this.announceIntervalMs),
    );
    // 定期重发 DHT provider 记录（provider 记录有有效期）
    this.timers.push(
      setInterval(() => {
        void this.provideDomains();
      }, this.provideIntervalMs),
    );
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.started = false;
    await this.libp2p.stop();
  }

  /** 订阅某个域的公告 topic */
  subscribeDomain(domain: string): string {
    const domainH = domainHash(domain);
    const topic = advertTopic(domainH);
    if (!this.subscribed.has(topic)) {
      this.subscribed.add(topic);
      this.libp2p.services.pubsub.subscribe(topic);
      this.log(`[pubsub] 订阅 ${topic}`);
    }
    return topic;
  }

  /** 发布本节点所有域的公告 */
  async publishAdverts(): Promise<void> {
    for (const [domain, corpus] of this.corpora) {
      const advert = buildAdvert({
        domainH: domainHash(domain),
        embedFp: corpus.manifest.embed_fp,
        chunkerFp: corpus.manifest.chunker_fp ?? '',
        dim: corpus.manifest.embed.dim,
        norm: corpus.manifest.embed.norm,
        chunkCount: corpus.manifest.chunk_count,
        vectorCount: corpus.vectorCount,
        root: this.roots.get(domain) ?? '',
        epoch: this.epochs.get(domain) ?? 1,
        peerId: this.peerId,
        // 把公告周期写进公告：客户端据此推导「等多久才算发现完」，
        // 否则客户端只能拍脑袋定一个静默窗口（早退会漏持有者，慢等拖长查询）。
        announceIntervalMs: this.announceIntervalMs,
        // 副本组标识（Phase 2）：客户端据此做跨副本交叉比对。
        replicaGroup: this.replicaGroup,
      });
      const topic = this.subscribeDomain(domain);
      try {
        await this.libp2p.services.pubsub.publish(topic, encodeMessage(advert));
        this.metrics.adverts_sent += 1;
      } catch (err) {
        this.log(`[pubsub] 发布失败 ${topic}: ${(err as Error).message}`);
      }
    }
    await this.provideDomains();
  }

  /** 发布一条**未经校验**的公告（测试用：模拟伪造 peer id 的公告） */
  async publishAdvertFor(advert: Advert): Promise<void> {
    const topic = advertTopic(advert.domain_h);
    await this.libp2p.services.pubsub.publish(topic, encodeMessage(advert));
    this.metrics.adverts_sent += 1;
  }

  /** 把本节点持有的域登记到 DHT（provider 记录） */
  async provideDomains(): Promise<void> {
    if (!this.dht) return;
    for (const domain of this.corpora.keys()) {
      const cid = await domainCid(domainHash(domain));
      try {
        for await (const _event of this.dht.provide(cid)) {
          // 只需触发广播
        }
      } catch (err) {
        this.log(`[dht] provide 失败 ${domain}: ${(err as Error).message}`);
      }
    }
  }

  /** 处理一条 gossipsub 公告 */
  async #onPubsubMessage(message: unknown): Promise<void> {
    const msg = message as {
      topic?: string;
      data?: Uint8Array;
      from?: { toString(): string };
      type?: string;
    };
    if (!msg?.topic || !isAdvertTopic(msg.topic) || !msg.data) return;
    // StrictSign 下消息带 from（= 已验证的签名者）；没有 from 说明不是签名消息
    if (msg.type !== 'signed' || !msg.from) {
      this.metrics.adverts_rejected_malformed += 1;
      this.log('[pubsub] 拒收未签名公告');
      return;
    }
    const signer = msg.from.toString();

    let advert: Advert;
    try {
      advert = parseAdvert(msg.data);
    } catch (err) {
      this.metrics.adverts_rejected_malformed += 1;
      this.log(`[pubsub] 公告格式非法：${(err as Error).message}`);
      return;
    }

    // 规则 1：作者身份只取自验签签名者；payload 自报 peer_id 只用于检测冒名
    const check = checkAdvert(advert, signer);
    if (!check.accepted) {
      this.metrics.adverts_rejected_spoofed += 1;
      this.log(`[pubsub] 拒收公告：${check.reason}`);
      return;
    }

    // 规则 2：embed_fp 与本地不匹配 → 丢弃（不报错、不重试）
    const localEmbedFp = this.#localEmbedFps();
    if (localEmbedFp.size > 0 && !localEmbedFp.has(advert.embed_fp)) {
      this.metrics.adverts_rejected_embed_mismatch += 1;
      this.log(`[pubsub] 丢弃公告：embed_fp 不匹配（${advert.embed_fp}）`);
      return;
    }

    this.metrics.adverts_received += 1;
    let peers = this.routes.get(advert.domain_h);
    if (!peers) {
      peers = new Map();
      this.routes.set(advert.domain_h, peers);
    }
    const prev = peers.get(signer);
    // 规则 3：epoch 落后 → 不覆盖本地更新的记录
    if (prev && prev.epoch > advert.epoch) {
      this.log(`[pubsub] 忽略旧公告 epoch=${advert.epoch} < ${prev.epoch}`);
      return;
    }
    peers.set(signer, advert);
    this.log(
      `[pubsub] 收到公告 ${advert.domain_h} from ${signer} epoch=${advert.epoch} chunks=${advert.chunk_count}`,
    );
  }

  #localEmbedFps(): Set<string> {
    const set = new Set<string>();
    for (const corpus of this.corpora.values()) set.add(corpus.manifest.embed_fp);
    return set;
  }

  /** 本地查询某个域：只查自己的语料，绝不转发 */
  async handleSearchRequest(req: SearchRequest): Promise<SearchResponse> {
    const bad = validateRequest(req);
    if (bad !== null) {
      this.metrics.queries_rejected_bad_request += 1;
      return {
        v: 1,
        nonce: typeof req?.nonce === 'string' ? req.nonce : '',
        ok: false,
        error: { code: ErrorCode.BadRequest, message: bad },
      };
    }
    this.metrics.queries_received += 1;

    const domain = this.#domainByHash(req.domain_h);
    if (!domain) {
      this.metrics.queries_rejected_domain += 1;
      return {
        v: 1,
        nonce: req.nonce,
        ok: false,
        error: {
          code: ErrorCode.DomainNotServed,
          message: `本节点不持有域 ${req.domain_h}`,
        },
      };
    }
    const corpus = this.corpora.get(domain)!;
    if (corpus.manifest.embed_fp !== req.embed_fp) {
      this.metrics.queries_rejected_embed_mismatch += 1;
      return {
        v: 1,
        nonce: req.nonce,
        ok: false,
        error: {
          code: ErrorCode.EmbedFpMismatch,
          message:
            `embed_fp 不匹配：本地 ${corpus.manifest.embed_fp}，请求 ${req.embed_fp}`,
        },
      };
    }
    if (!corpus.hasVectors) {
      this.metrics.queries_failed += 1;
      return {
        v: 1,
        nonce: req.nonce,
        ok: false,
        error: {
          code: ErrorCode.NoVectors,
          message: '本地语料不含向量，无法检索（has_vectors=false）',
        },
      };
    }

    let hits: WireHit[];
    try {
      // 响应模式决定回多少内容（设计 §5.2）：
      //   full    → 回原文（老行为）；snippet → 回短摘要；idscore → 只回 id + score（原文不出域）
      const mode = req.response_mode ?? DEFAULT_RESPONSE_MODE;
      hits = corpus.topK(req.q, req.k).map((h) => {
        if (mode === ResponseMode.Idscore) {
          return { chunk_id: h.chunk_id, score: h.score };
        }
        if (mode === ResponseMode.Snippet) {
          return { chunk_id: h.chunk_id, score: h.score, text: makeSnippet(h.text) };
        }
        return { chunk_id: h.chunk_id, score: h.score, text: h.text };
      });
    } catch (err) {
      this.metrics.queries_failed += 1;
      return {
        v: 1,
        nonce: req.nonce,
        ok: false,
        error: { code: ErrorCode.Internal, message: (err as Error).message },
      };
    }

    const digest = hitsDigest(hits);
    const sig = await this.libp2p.components.privateKey.sign(encoder.encode(digest));
    return {
      v: 1,
      nonce: req.nonce,
      ok: true,
      served_domain_h: req.domain_h,
      embed_fp: corpus.manifest.embed_fp,
      chunker_fp: corpus.manifest.chunker_fp ?? '',
      hits,
      receipt: {
        alg: 'ed25519',
        root: this.roots.get(domain) ?? '',
        count: hits.length,
        digest,
        sig: Buffer.from(sig).toString('base64'),
      },
      server_ms: 0,
    };
  }

  #domainByHash(domainH: string): string | undefined {
    for (const domain of this.corpora.keys()) {
      if (domainHash(domain) === domainH) return domain;
    }
    return undefined;
  }

  /**
   * 决定本次请求要不要被**注入故障**（仅实测模式）。
   *
   * 返回 `'fail'` = 直接断开流（客户端看到通信失败 ⇒ 可重试）；
   * 返回 `'delay'` = 延迟应答（配合客户端超时 ⇒ 稳定触发超时）；
   * 返回 `'reject'` = 返回带错误码的显式拒答（客户端看到 rejected ⇒ 不重试）；
   * 返回 `'ok'` = 正常处理。
   */
  #faultAction(req: SearchRequest): 'fail' | 'delay' | 'reject' | 'ok' {
    const fault = this.fault;
    if (!fault) return 'ok';
    if (fault.mode === 'fail_all') {
      this.metrics.faults_injected += 1;
      return 'fail';
    }
    if (fault.mode === 'delay_all') {
      this.metrics.faults_injected += 1;
      return 'delay';
    }
    if (fault.mode === 'reject_all') {
      this.metrics.faults_injected += 1;
      return 'reject';
    }
    // fail_first_per_nonce：同一 nonce 的第一次失败，之后正常
    const nonce = typeof req?.nonce === 'string' ? req.nonce : '';
    if (this.faultNonces.has(nonce)) return 'ok';
    this.faultNonces.add(nonce);
    this.metrics.faults_injected += 1;
    return 'fail';
  }

  async #registerProtocol(): Promise<void> {
    await this.libp2p.handle(PROTOCOL_ID, async (stream: Stream) => {
      let response: SearchResponse;
      try {
        const raw = await readMessage(stream, this.requestTimeoutMs);
        const req = decodeMessage<SearchRequest>(raw);
        const action = this.#faultAction(req);
        if (action === 'fail') {
          // 直接断开流：客户端读不到消息 ⇒ 通信失败（可重试）
          this.metrics.queries_failed += 1;
          try {
            stream.abort(new Error('故障注入：本次请求被丢弃'));
          } catch {
            // 对端可能已经走了：忽略（故障已计数）
          }
          return;
        }
        if (action === 'delay') {
          const ms = this.fault?.delayMs ?? 3_000;
          await new Promise((r) => setTimeout(r, ms));
        }
        if (action === 'reject') {
          response = {
            v: 1,
            nonce: typeof req?.nonce === 'string' ? req.nonce : '',
            ok: false,
            error: { code: ErrorCode.Internal, message: '故障注入：显式拒答' },
          };
        } else {
          response = await this.handleSearchRequest(req);
        }
      } catch (err) {
        this.metrics.queries_failed += 1;
        response = {
          v: 1,
          nonce: '',
          ok: false,
          error: { code: ErrorCode.Internal, message: (err as Error).message },
        };
      }
      try {
        await stream.send(encodeMessage(response));
      } catch {
        // 对端已断开：忽略（已计入 queries_failed）
      }
      await stream.close().catch(() => {});
    });
  }
}

/** 从流里读一条消息（libp2p 的 message 事件 = 一条完整消息） */
export function readMessage(stream: Stream, timeoutMs = 10_000): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('读取消息超时'));
    }, timeoutMs);

    const cleanup = (): void => {
      clearTimeout(timer);
      stream.removeEventListener('message', onMessage as never);
      stream.removeEventListener('close', onClose as never);
    };
    const onMessage = (ev: { data: unknown }): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const data = ev.data as Uint8Array | { subarray(): Uint8Array };
      const bytes =
        data instanceof Uint8Array ? data : new Uint8Array((data as { subarray(): Uint8Array }).subarray());
      resolve(bytes);
    };
    const onClose = (ev: { error?: Error }): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(
          `流在收到消息前关闭${ev?.error ? `：${ev.error.message}` : ''}`,
        ),
      );
    };

    stream.addEventListener('message', onMessage as never);
    stream.addEventListener('close', onClose as never);
    stream.resume();
  });
}

/** 用命中文本重算 chunk_id（客户端侧内容级校验） */
export function recomputeChunkId(
  domain: string,
  text: string,
  embedFp: string,
): string {
  return chunkId(domain, text, embedFp);
}

export { randomNonce };
