/**
 * 节点运行时（Phase 0b）—— **适配层**：把 libp2p 接到本项目的协议与语料上。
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
 *
 * 分层（重构后）：本文件只做「接线」，业务规则在 `search-service.ts`，
 * 线协议在 `protocol.ts` / `advert.ts`，传输原语在 `transport.ts`，
 * 发现平面的 CID 映射在 `dht.ts`，端口契约在 `ports.ts`。
 */

import { gossipsub, StrictSign } from '@libp2p/gossipsub';
import { identify } from '@libp2p/identify';
import { kadDHT, removePublicAddressesMapper } from '@libp2p/kad-dht';
import type { KadDHT } from '@libp2p/kad-dht';
import { noise } from '@libp2p/noise';
import { ping } from '@libp2p/ping';
import { tcp } from '@libp2p/tcp';
import { yamux } from '@libp2p/yamux';
import { multiaddr } from '@multiformats/multiaddr';
import type { Stream } from '@libp2p/interface';
import { createLibp2p } from 'libp2p';

import { chunkId } from '../../core/src/contract.ts';
import type { Corpus } from '../../core/src/index.ts';
import { buildAdvert, checkAdvert, parseAdvert, DEFAULT_NODE_ANNOUNCE_INTERVAL_MS } from './advert.ts';
import type { Advert } from './advert.ts';
import { domainCid } from './dht.ts';
import type { RagLibp2p } from './libp2p-types.ts';
import { merkleRoot } from './merkle.ts';
import type { NodeMetrics } from './metrics.ts';
import type { RouteCacheEntry } from './ports.ts';
import { createResilienceState } from './resilience.ts';
import type { ResilienceState } from './resilience.ts';
import { SearchService } from './search-service.ts';
import { readMessage } from './transport.ts';
import {
  ErrorCode,
  PROTOCOL_ID,
  advertTopic,
  decodeMessage,
  domainHash,
  encodeMessage,
  isAdvertTopic,
  randomNonce,
} from './protocol.ts';
import type { SearchRequest, SearchResponse } from './protocol.ts';

export type { NodeMetrics } from './metrics.ts';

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

/** 域 → 提供该域的 peer（按 peer id 存最新公告） */
export type RouteTable = Map<string, Map<string, Advert>>;

const encoder = new TextEncoder();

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
  readonly routeCache = new Map<string, RouteCacheEntry>();

  /**
   * 客户端韧性状态：每 peer 限流器 / 请求合并器 / 结果缓存。
   *
   * 挂在**节点**上而不是查询上：合并与缓存必须跨查询共享
   * （同 key 的并发查询要能搭同一趟车，重复查询要能复用同一份结果）。
   */
  readonly resilience: ResilienceState = createResilienceState();

  readonly dht: KadDHT | null = null;
  readonly requestTimeoutMs: number;

  /** 检索服务（业务规则层）：本文件只负责把请求喂进去、把应答送出去 */
  private readonly searchService: SearchService;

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

    this.searchService = new SearchService({
      corpora: this.corpora,
      roots: this.roots,
      metrics: this.metrics,
      signDigest: (digest) => this.signDigest(digest),
    });
  }

  static async create(opts: RagNodeOptions): Promise<RagNode> {
    const useDht = opts.useDht ?? true;
    const libp2p = (await createLibp2p({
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

  /**
   * 本地查询某个域：只查自己的语料，绝不转发。
   *
   * 业务规则在 `search-service.ts`，这里只做转发（保持对外的公开 API 形状不变）。
   */
  async handleSearchRequest(req: SearchRequest): Promise<SearchResponse> {
    return await this.searchService.handleSearchRequest(req);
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

  /** 用节点私钥给命中集合摘要签名（回执用） */
  async signDigest(digest: string): Promise<string> {
    const sig = await this.libp2p.components.privateKey.sign(encoder.encode(digest));
    return Buffer.from(sig).toString('base64');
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

/** 用命中文本重算 chunk_id（客户端侧内容级校验） */
export function recomputeChunkId(
  domain: string,
  text: string,
  embedFp: string,
): string {
  return chunkId(domain, text, embedFp);
}

export { randomNonce };
