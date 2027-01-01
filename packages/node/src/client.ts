/**
 * 客户端扇出与合并（设计 §4.5）。
 *
 * 1. 选 peer：DHT provider 记录 ∪ 公告路由表（按域哈希）
 * 2. 并行发起，各自 top-k'
 * 3. 合并：按 chunk_id 去重（同一 id 说明多副本一致 → 提升置信度）
 * 4. 截 top-k；标记「来自哪个域、哪个 peer、是否多副本一致」
 *
 * 客户端做两级校验（设计 §5.4「内容可验证」）：
 * - 命中集合摘要必须与回执一致（否则整份响应作废）—— **所有响应模式都做**
 * - 每条命中的 chunk_id 用返回的文本重算（内容被改过 → 该条丢弃并计数）
 *   —— **只有 full 模式做**：snippet / idscore 不带完整原文，重算无从谈起，
 *   这时不能默默当作「已校验」，必须显式记 warning（口径限制，不是失败）
 */

import { peerIdFromString } from '@libp2p/peer-id';
import type { PeerId } from '@libp2p/interface';
import { createHash } from 'node:crypto';

import { chunkId } from '../../core/src/contract.ts';
import { domainCid, type RagNode } from './node.ts';
import {
  DEFAULT_RESPONSE_MODE,
  PROTOCOL_ID,
  ResponseMode,
  decodeMessage,
  domainHash,
  encodeMessage,
  hitsDigest,
  randomNonce,
} from './protocol.ts';
import type { ResponseModeValue, SearchRequest, SearchResponse, WireHit } from './protocol.ts';
import { readMessage } from './node.ts';
import type { ClientMetrics } from './metrics.ts';
import { analyzeReplicas, emptyReplicaAnalysis, isReplicaConfirmed, selectFailClosed } from './replica.ts';
import type { PeerReplicaView, ReplicaAnalysis, FilteredHit, RescoredHit } from './replica.ts';
import { DEFAULT_SELF_MATCH_THRESHOLD } from './replica.ts';
import {
  DEFAULT_COALESCE,
  DEFAULT_MAX_CONCURRENT_PER_PEER,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MIN_INTERVAL_PER_PEER_MS,
  DEFAULT_RATE_LIMIT_QUEUE,
  DEFAULT_RESULT_CACHE_TTL_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  RateLimitError,
  isRetryableStatus,
  runWithRetry,
} from './resilience.ts';

export interface QueryHit {
  chunk_id: string;
  score: number;
  text: string;
  domain: string;
  /** 命中该 chunk 的 peer 列表（多个 = 多副本一致） */
  peers: string[];
  /** 回执验签结果：true=通过，false=验签失败，null=拿不到公钥无法验 */
  receipt_verified: boolean | null;
  /**
   * 内容级校验结果：true=用返回的原文重算过 chunk_id 且一致。
   *
   * 只有 `full` 模式才可能为 true —— `snippet` / `idscore` 模式不携带完整原文，
   * 客户端**无法**重算 chunk_id（这是「省字节」必然付出的代价，见设计 §5.2）。
   */
  content_verified: boolean;
  /**
   * 返回这条命中的 peer 数（= 副本数）。
   * ≥2 表示这条命中被多个持有者独立返回。
   */
  replicas: number;
  /**
   * 多副本确认：≥2 个 peer 返回了它，**且**各副本给出的分数一致。
   *
   * 这是 Phase 2「R≥2 跨副本交叉比对」给出的最强可用信号：
   * 它不依赖原文（所以 `snippet`/`idscore` 模式下也成立），
   * 但它证明的是「命中集合与分数一致」，**不是**「文本内容可验证」。
   */
  replica_confirmed: boolean;
}

export interface PeerOutcome {
  peer: string;
  status: 'ok' | 'timeout' | 'error' | 'rejected';
  detail?: string;
  hits: number;
  dropped_tampered: number;
}

export interface QueryDiscovery {
  /** 通过 gossipsub 公告路由表发现的 peer */
  routePeers: string[];
  /** 通过 LAN DHT provider 记录发现的 peer */
  dhtPeers: string[];
  /** 两个平面的并集（已去掉自己） */
  candidates: string[];
  /** 公告平面上观察到的最大公告周期（毫秒）；0 = 一个公告都没收到 */
  announceIntervalMs: number;
  /** 本次实际使用的等待窗口（毫秒）= max(settleMs, announceIntervalMs) */
  settleMs: number;
  /** 是否在发现预算内等到了静默窗口；false = 可能漏掉尚未公告的持有者 */
  settled: boolean;
}

export interface QueryResult {
  domain: string;
  hits: QueryHit[];
  peers: PeerOutcome[];
  errors: string[];
  /**
   * 告警（不是失败）。
   *
   * 与 errors 分开：errors = 这次查询确实失败了；warnings = 口径限制
   * （例如发现预算小于持有者的公告周期，可能漏掉持有者）。
   * 但它同样**必须显式报出来**，不能默默当成「已经找齐所有持有者」。
   */
  warnings: string[];
  /** 没有任何 peer 应答 → 必须显式标记，不能静默当成「没有相关内容」 */
  unanswered: boolean;
  /** 发现过程的来源拆分（用于验证公告平面与 DHT 平面都真实生效） */
  discovery: QueryDiscovery;
  /**
   * 降级标记（Phase 2）：发现到的持有者里**有没应答的**。
   *
   * 含义：结果**可能不完整**（少了一个副本 ⇒ 可能少了它独有的那部分命中）。
   * 与 `errors` 分开：每个失败 peer 的具体原因在 errors 里，
   * 这里是「这次结果是不是降级出来的」这个**状态**。
   */
  degraded: boolean;
  /** 跨副本交叉比对结果（R≥2 时才有内容） */
  replica: ReplicaAnalysis;
  /**
   * 被判定为可疑并**剔除**掉的命中（fail-closed）。
   *
   * - 空数组：这次查询没有任何命中被判为可疑。
   * - 非空：这些 chunk_id **一定不在** `hits` 里 —— 检出即剔除，不是「标记了还留着」。
   *
   * 里面包含两类证据：
   * - `content_mismatch`：某个 peer 返回的原文重算 chunk_id 对不上（该份内容当场丢弃）；
   * - `self_match` / `score_conflict` / `set_divergence_extra`：命中级的剔除判定。
   */
  filtered: FilteredHit[];
  /**
   * 被**降权**的命中（fail-closed，可归因的分数冲突）。
   *
   * 与 `filtered` 的区别：这里不是「整条命中被扔掉」，而是
   * 「某个 peer 给出的**假高分**（余弦 ≈ 1）被剔除，命中本身保留、
   * 分数换成其它副本给出的诚实分数」。
   *
   * 为什么可以这样处置：`chunk_id` 是原文的哈希 ⇒ 同一 `chunk_id` 的两份副本
   * **原文必然相同** ⇒ 被篡改的只可能是**向量** ⇒ 留下的内容仍是真内容，
   * 只是不再被假高分顶到 top-10 前面。
   */
  rescored: RescoredHit[];
}

export interface QueryOptions {
  k?: number;
  timeoutMs?: number;
  /** 等待公告到达的总预算（毫秒） */
  topicWaitMs?: number;
  /**
   * 路由表「静默窗口」下限（毫秒）。
   *
   * 实际等待窗口 = max(settleMs, 公告平面上观察到的最大公告周期)：
   * 持有者按自己的周期**重发**公告，若我们只等一个拍脑袋的静默期，
   * 就会在「某个持有者的公告刚好在我们订阅之后才发出」时漏掉它。
   * 所以窗口必须至少覆盖一个完整公告周期（公告里带了自己的周期）。
   */
  settleMs?: number;
  /** 是否启用 DHT provider 发现 */
  useDht?: boolean;
  /**
   * 指标累加器（可选）。
   *
   * 传入后本次查询的请求数 / 上下行字节 / 各阶段耗时会记进去，
   * 供 Phase 1 的 Gate 指标（热 p95、字节 ≤30KB）使用（设计 §5.6 / §7.3）。
   */
  metrics?: ClientMetrics;
  /**
   * 热路径路由缓存的有效期（毫秒）。
   *
   * 默认 5000ms：在这个窗口内**直接复用**上次的「域 → 持有者」，
   * 不再重等公告静默窗口，也不重查 DHT provider。
   * 设为 0 可关闭缓存（退化为「每次都重新发现」，冷启动口径）。
   */
  hotCacheTtlMs?: number;
  /**
   * 响应模式（设计 §5.2）：
   *
   * - `full`（默认，老行为）：服务端回原文 → 客户端能做**内容级校验**（重算 chunk_id），
   *   但原文出了持有方节点，下行字节最大。
   * - `snippet`：服务端回 id + score + 短摘要（≤300B）→ 有内容可展示，
   *   但摘要被截断，**不能**重算 chunk_id。
   * - `idscore`：服务端只回 id + score → 原文完全不出域，字节最小，
   *   同样**不能**重算 chunk_id（命中集合完整性靠回执签名覆盖）。
   */
  responseMode?: ResponseModeValue;
  /**
   * fail-closed 开关（设计 §5.4.4）。
   *
   * - `true`（**默认**）：**检出即剔除** —— 命中一旦被判为可疑
   *   （自我匹配 / 跨副本分数冲突），就**不进结果**，并显式报错。
   * - `false`（fail-open）：只报不改 —— 冲突命中仍留在结果里（这是改造前的行为）。
   *
   * 两种口径都必须**显式报出**可疑命中，绝不允许「检出但不报」。
   */
  failClosed?: boolean;
  /**
   * 自我匹配阈值（余弦），默认 0.99。
   *
   * 分数 ≥ 此值 ⇒ 该 chunk 的向量被换成了查询向量（正常语料实测上限约 0.82）。
   */
  selfMatchThreshold?: number;
  /**
   * 是否把「同组集合分歧里该 peer 独有的命中」也剔除（默认 false）。
   *
   * 默认关的原因：它的误伤面是「副本版本不同步」（一份副本比另一份新）。
   * 需要时应显式打开。
   */
  failClosedOnDivergence?: boolean;
  /**
   * 失败重试次数（**第 29 轮定案：默认 1**）。
   *
   * 只对 `timeout` / `error` 重试；`rejected`（带错误码的显式拒答）是**确定答案**，
   * 重试它只会把同一个错误再问一遍并放大负载。
   *
   * 默认值从 0 改成 1 的依据（第 28 轮实测）：「同一 nonce 首次失败」不重试时成功
   * 0/5，重试 1 次成功 5/5；重试 2 次仍是 5/5（`retries_total` 相同 ⇒ 成功即停）
   * ⇒ 多给次数没有额外收益；而恒超时下每多一次就多付满一个 timeout
   * （p95 957 → 1848 → 3056ms）⇒ **1 次是拐点**。
   *
   * ⚠️ 这是**测量口径变更**：第 29 轮之前的 Gate 数字是「不重试」口径下测的。
   */
  maxRetries?: number;
  /** 重试退避基数（毫秒）；第 n 次重试等待 base * 2^(n-1) */
  retryBaseDelayMs?: number;
  /** 重试退避上限（毫秒） */
  retryMaxDelayMs?: number;
  /**
   * 每个 peer 允许的并发请求数（**第 29 轮定案：默认 1**）。
   *
   * 限流是**保护 peer**：本机多查询并发压垮对方 ⇒ 全盘超时。
   * 队列满时显式报错（RateLimitError → 计入该 peer 的 error），
   * 不静默丢请求（静默丢请求会制造「无人应答」的错误结论）。
   *
   * 默认值从「不限」改成 1 的依据（第 28 轮实测）：服务端是 **CPU 同步全表扫描**
   * （单次查询 p50 187ms）⇒ 8 并发打同一个 peer 时不限流 **0/8 全部超时**，
   * 限流=1 ⇒ **8/8 应答**且 p95 几乎不变（1486 → 1506ms）。
   *
   * ⚠️ 限流队列上限是 64（`DEFAULT_RATE_LIMIT_QUEUE`）：**默认开启限流后，
   * 单个 peer 的等待请求超过 64 个就会抛 `RateLimitError`** ⇒ 该 peer 计 `status: 'error'`
   * （**显式失败**，不静默丢请求）。这是默认路径上的显式失败模式，不是静默降级。
   */
  maxConcurrentPerPeer?: number;
  /** 同一 peer 两次请求的最小间隔（毫秒，**第 29 轮定案：默认 0 = 不限**） */
  minIntervalPerPeerMs?: number;
  /**
   * 结果缓存 TTL（毫秒，**第 29 轮定案：默认 0 = 关闭**）。
   *
   * 只缓存**成功**的结果；失败/无人应答的结果不入缓存
   * （否则一次网络故障会被固化成整个 TTL 窗口的「查不到内容」）。
   *
   * 默认保持关闭的依据（第 28 轮实测）：TTL 内的**陈旧命中会零错误地返回旧结果**
   * ⇒ 掩盖上游故障，与「失败必须显式报错」冲突 ⇒ 要用就显式开，代价写进 SLA。
   */
  resultCacheTtlMs?: number;
  /**
   * 是否合并同一语义下的**并发**查询（**第 29 轮定案：默认开**）。
   *
   * 合并 = 共享同一个在途 promise，后到的查询不额外发请求。
   * 与结果缓存的区别：缓存跨请求复用（TTL），合并只作用于在途请求
   * ⇒ **合并没有陈旧代价**（不会掩盖上游故障），因此可以默认开。
   *
   * 依据（第 28 轮实测）：8 个并发同语义查询，不合并时上游打 8 次（0/8 应答），
   * 合并后上游只打 1 次（搭车 7 次）、**8/8 应答**。
   */
  coalesce?: boolean;
}

/** 热路径路由缓存默认有效期（毫秒） */
export const DEFAULT_HOT_CACHE_TTL_MS = 5_000;

/** 等待窗口的默认下限（毫秒） */
export const DEFAULT_SETTLE_MS = 1_500;

export interface RouteWaitResult {
  /** 观察到的最大公告周期（毫秒）；0 = 一个公告都没收到 */
  announceIntervalMs: number;
  /** 实际使用的等待窗口（毫秒） */
  windowMs: number;
  /** 是否在预算内等到了静默窗口 */
  settled: boolean;
  /** 实际等待时长（毫秒） */
  waitedMs: number;
}

/**
 * 等待某个域的公告到达（拿到 peer 路由）。
 *
 * 注意：不能「一收到第一个公告就返回」——不同持有者的公告到达时刻不同
 * （各节点按自己的 announce 周期重发），过早返回会导致只问到一个 peer，
 * 去重/多副本场景就会漏掉其他持有者。
 *
 * 因此这里用**稳定窗口**：首次发现路由后，继续等一个静默期，
 * 期间若又出现新持有者就重新计时。静默期长度不是拍脑袋定的，而是
 * `max(settleMs, 已观察到的最大公告周期)` —— 保证覆盖一个完整公告周期，
 * 这样「在我们订阅之后才发出公告」的持有者也能被等到。
 */
async function waitForRoutes(
  node: RagNode,
  domainH: string,
  opts: { settleMs: number; budgetMs: number },
): Promise<RouteWaitResult> {
  const started = Date.now();
  const deadline = started + opts.budgetMs;
  let seen = 0;
  let lastChange = started;
  let announceIntervalMs = 0;

  for (;;) {
    const peers = node.routes.get(domainH);
    const size = peers?.size ?? 0;
    if (size > seen) {
      // 出现了新持有者 → 重新计时
      seen = size;
      lastChange = Date.now();
    }
    for (const advert of peers?.values() ?? []) {
      if (advert.announce_interval_ms > announceIntervalMs) {
        announceIntervalMs = advert.announce_interval_ms;
      }
    }
    const windowMs = Math.max(opts.settleMs, announceIntervalMs);
    const now = Date.now();
    if (seen > 0 && now - lastChange >= windowMs) {
      return {
        announceIntervalMs,
        windowMs,
        settled: true,
        waitedMs: now - started,
      };
    }
    if (now >= deadline) {
      // 预算耗尽：可能还有持有者没公告出来 → 交给上层显式告警，不静默当「找齐了」
      return {
        announceIntervalMs,
        windowMs,
        settled: false,
        waitedMs: now - started,
      };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** 通过 DHT provider 记录找出持有该域的 peer */
async function dhtProviders(
  node: RagNode,
  domainH: string,
): Promise<string[]> {
  if (!node.dht) return [];
  const cid = await domainCid(domainH);
  const found = new Set<string>();
  try {
    for await (const event of node.dht.findProviders(cid)) {
      const providers = (event as { providers?: { id?: unknown }[] }).providers;
      for (const p of providers ?? []) {
        const id = p.id as { toString(): string } | undefined;
        if (id) found.add(id.toString());
      }
    }
  } catch (err) {
    // libp2p 3.x 的 logger 是 ComponentLogger：没有 .error，必须先 forComponent
    node.libp2p.logger.forComponent('p2p-rag/client').error(`[dht] findProviders 失败：${(err as Error).message}`);
  }
  return [...found];
}

/** 向单个 peer 发一次查询 */
async function queryPeer(
  node: RagNode,
  peerId: string,
  req: SearchRequest,
  timeoutMs: number,
  metrics?: ClientMetrics,
): Promise<{ response?: SearchResponse; outcome: PeerOutcome }> {
  const outcome: PeerOutcome = {
    peer: peerId,
    status: 'error',
    hits: 0,
    dropped_tampered: 0,
  };
  const started = Date.now();
  let stream;
  let target: PeerId;
  try {
    target = peerIdFromString(peerId);
    stream = await node.libp2p.dialProtocol(target, PROTOCOL_ID);
  } catch (err) {
    outcome.detail = `拨号失败：${(err as Error).message}`;
    metrics?.peer_latencies_ms.push(Date.now() - started);
    return { outcome };
  }

  const timer = setTimeout(() => {
    outcome.status = 'timeout';
    outcome.detail = `超时（${timeoutMs}ms）`;
    stream.abort(new Error('timeout'));
  }, timeoutMs);

  try {
    const payload = encodeMessage(req);
    if (metrics) metrics.bytes_up += payload.byteLength;
    await stream.send(payload);
    const raw = await readMessage(stream, timeoutMs);
    if (metrics) metrics.bytes_down += raw.byteLength;
    const res = decodeMessage<SearchResponse>(raw);
    clearTimeout(timer);
    if (!res.ok) {
      outcome.status = 'rejected';
      outcome.detail = `${res.error.code}: ${res.error.message}`;
      return { outcome };
    }
    outcome.status = 'ok';
    outcome.hits = res.hits.length;
    return { response: res, outcome };
  } catch (err) {
    clearTimeout(timer);
    if (outcome.status !== 'timeout') {
      outcome.status = 'error';
      outcome.detail = (err as Error).message;
    }
    return { outcome };
  } finally {
    metrics?.peer_latencies_ms.push(Date.now() - started);
    await stream.close().catch(() => {});
  }
}

/**
 * 向单个 peer 发查询，带**每 peer 限流**与**失败重试**。
 *
 * 顺序：限流许可 → 单次请求 → 必要时重试。
 * - 限流只在 `maxConcurrentPerPeer > 0` 或 `minIntervalPerPeerMs > 0` 时启用；
 * - 队列满 ⇒ 抛 `RateLimitError`，这里捕获成该 peer 的 `error` 结局
 *   （**显式失败**，不静默丢请求）；
 * - 重试只对 `timeout` / `error` 生效：`rejected` 是确定答案，重试无意义。
 *
 * 指标口径：**重试不重复计入 `queries_sent`** —— `queries_sent` 仍等于
 * 候选 peer 数，保证 `ok+rejected+timeout+error == queries_sent` 这条不变量；
 * 重试次数单独记在 `retries_total`。
 */
async function queryPeerWithRetry(
  node: RagNode,
  peerId: string,
  req: SearchRequest,
  timeoutMs: number,
  metrics: ClientMetrics | undefined,
  opts: QueryOptions,
): Promise<{ response?: SearchResponse; outcome: PeerOutcome }> {
  const maxConcurrent = opts.maxConcurrentPerPeer ?? DEFAULT_MAX_CONCURRENT_PER_PEER;
  const minInterval = opts.minIntervalPerPeerMs ?? DEFAULT_MIN_INTERVAL_PER_PEER_MS;
  const useLimiter = maxConcurrent > 0 || minInterval > 0;

  const attempt = async (): Promise<{
    response?: SearchResponse;
    outcome: PeerOutcome;
  }> => {
    let release: (() => void) | null = null;
    try {
      if (useLimiter) {
        const permit = await node.resilience.limiter.acquire(peerId, {
          maxConcurrent,
          minIntervalMs: minInterval,
          maxQueue: DEFAULT_RATE_LIMIT_QUEUE,
        });
        release = permit.release;
        if (permit.waited && metrics) metrics.rate_limit_waits += 1;
      }
      return await queryPeer(node, peerId, req, timeoutMs, metrics);
    } catch (err) {
      // 限流队列满等「显式失败」：必须能被上层报出来
      const detail =
        err instanceof RateLimitError
          ? err.message
          : `请求失败：${(err as Error).message}`;
      return {
        outcome: {
          peer: peerId,
          status: 'error',
          hits: 0,
          dropped_tampered: 0,
          detail,
        },
      };
    } finally {
      if (release) release();
    }
  };

  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  if (maxRetries <= 0) return await attempt();

  const { value } = await runWithRetry(
    async () => {
      const r = await attempt();
      return { value: r, retryable: isRetryableStatus(r.outcome.status) };
    },
    {
      maxRetries,
      baseDelayMs: opts.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
      maxDelayMs: opts.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
      onRetry: () => {
        if (metrics) metrics.retries_total += 1;
      },
    },
  );
  return value;
}

/**
 * 后台刷新某个域的路由缓存（过期时触发，不阻塞正在进行的查询）。
 *
 * 失败只记日志：后台刷新失败不影响本次查询的正确性，
 * 下次查询会再用旧路由试一次 —— 缓存是**优化**，不是**正确性依赖**。
 */
async function refreshRouteCache(
  node: RagNode,
  domain: string,
  domainH: string,
  settleMs: number,
  topicWaitMs: number,
  useDht: boolean,
): Promise<void> {
  try {
    const [dht, waited] = await Promise.all([
      useDht ? dhtProviders(node, domainH) : Promise.resolve([] as string[]),
      waitForRoutes(node, domainH, { settleMs, budgetMs: topicWaitMs }),
    ]);
    const peers = new Set<string>();
    for (const p of node.routes.get(domainH)?.keys() ?? []) peers.add(p);
    for (const p of dht) peers.add(p);
    peers.delete(node.peerId);
    if (peers.size > 0) {
      node.routeCache.set(domainH, {
        peers,
        announceIntervalMs: waited.announceIntervalMs,
        at: Date.now(),
      });
    }
  } catch (err) {
    node.log(`[client] 后台刷新域 ${domain} 的路由缓存失败：${(err as Error).message}`);
  }
}

/** 校验回执（摘要 + 签名） */
async function verifyReceipt(
  node: RagNode,
  peerId: string,
  res: { receipt: { digest: string; sig: string }; hits: WireHit[] },
): Promise<boolean | null> {
  if (res.receipt.digest !== hitsDigest(res.hits)) return false;
  let verified: boolean | null = null;
  try {
    const pub = await node.libp2p.getPublicKey(peerIdFromString(peerId));
    const sig = new Uint8Array(Buffer.from(res.receipt.sig, 'base64'));
    const data = new TextEncoder().encode(res.receipt.digest);
    verified = await pub.verify(data, sig);
  } catch {
    verified = null; // 拿不到公钥 → 明确标记「无法验签」，不当作通过
  }
  return verified;
}

/**
 * 查询向量指纹（用于结果缓存 / 请求合并的 key）。
 *
 * 用 sha256(Float64 字节) 而不是字符串拼接：512 维浮点拼字符串既慢又会
 * 引入分隔符歧义。
 */
function vectorFingerprint(vector: number[]): string {
  const bytes = Buffer.from(new Float64Array(vector).buffer);
  return createHash('sha256').update(bytes).digest('hex').slice(0, 32);
}

/**
 * 韧性层的缓存 / 合并 key。
 *
 * 必须覆盖**全部影响结果的语义项**：域、向量、k、响应模式、超时、发现预算、
 * fail-closed 各项开关、嵌入指纹，以及韧性自身的开关
 * （重试/限流参数不同 ⇒ 结果口径也不同，不能互相污染）。
 *
 * 少一项的后果：两种口径的结果混在一起 —— 例如把 `snippet` 模式的缓存
 * 当成 `full` 模式的返回（内容级校验被静默跳过），这是不可接受的。
 */
function resilienceKey(
  node: RagNode,
  domain: string,
  vector: number[],
  k: number,
  opts: QueryOptions,
): string {
  const h = createHash('sha256');
  const parts: string[] = [
    `domain=${domain}`,
    `k=${k}`,
    `mode=${opts.responseMode ?? DEFAULT_RESPONSE_MODE}`,
    `timeout=${opts.timeoutMs ?? node.requestTimeoutMs}`,
    `topicWait=${opts.topicWaitMs ?? 3_000}`,
    `settle=${opts.settleMs ?? DEFAULT_SETTLE_MS}`,
    `failClosed=${String(opts.failClosed ?? true)}`,
    `selfMatch=${String(opts.selfMatchThreshold ?? DEFAULT_SELF_MATCH_THRESHOLD)}`,
    `divergence=${String(opts.failClosedOnDivergence ?? false)}`,
    `dht=${String(opts.useDht ?? true)}`,
    `hotCache=${String(opts.hotCacheTtlMs ?? DEFAULT_HOT_CACHE_TTL_MS)}`,
    `maxRetries=${opts.maxRetries ?? DEFAULT_MAX_RETRIES}`,
    `retryBase=${opts.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS}`,
    `retryMax=${opts.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS}`,
    `maxConc=${opts.maxConcurrentPerPeer ?? DEFAULT_MAX_CONCURRENT_PER_PEER}`,
    `minInterval=${opts.minIntervalPerPeerMs ?? DEFAULT_MIN_INTERVAL_PER_PEER_MS}`,
    `cacheTtl=${opts.resultCacheTtlMs ?? DEFAULT_RESULT_CACHE_TTL_MS}`,
    `embedFp=${node.localEmbedFp ?? ''}`,
    `vec=${vectorFingerprint(vector)}`,
  ];
  h.update(parts.join('\u0000'));
  return h.digest('hex');
}

/** 复制查询结果（缓存里存的是快照，返回时再复制一份，避免调用方改到缓存） */
function cloneResult(r: QueryResult): QueryResult {
  if (typeof structuredClone === 'function') return structuredClone(r);
  return JSON.parse(JSON.stringify(r)) as QueryResult;
}

/**
 * 查询一个域（外层）：结果缓存 → 请求合并 → 内层实现。
 *
 * 外层存在的意义是**在打网络之前**先做两件事：
 * - 结果缓存命中 ⇒ 直接返回，连发现阶段都不付；
 * - 同 key 的并发查询合并 ⇒ 只有第一个真正发请求，其余搭车。
 *
 * 两者默认**缓存关闭**（`resultCacheTtlMs = 0`）、**合并开启**（`coalesce = true`）：
 * - 缓存关闭：陈旧命中会零错误返回旧结果，掩盖上游故障（与「失败必须显式报错」冲突）。
 * - 合并开启：合并只作用于**在途**请求，没有陈旧代价，且能把上游扇出从 N 压到 1。
 * 这是第 29 轮的**测量口径变更**（原默认：两者均关闭）。
 */
export async function queryDomain(
  node: RagNode,
  domain: string,
  vector: number[],
  k = 10,
  opts: QueryOptions = {},
): Promise<QueryResult> {
  const metrics = opts.metrics;
  const resultCacheTtlMs = opts.resultCacheTtlMs ?? DEFAULT_RESULT_CACHE_TTL_MS;
  const key = resilienceKey(node, domain, vector, k, opts);

  if (resultCacheTtlMs > 0) {
    const cached = node.resilience.resultCache.get<QueryResult>(key);
    if (cached !== undefined) {
      if (metrics) metrics.result_cache_hits += 1;
      return cloneResult(cached);
    }
  }

  const run = async (): Promise<QueryResult> =>
    await queryDomainInner(node, domain, vector, k, opts);

  let result: QueryResult;
  let coalesced = false;
  if (opts.coalesce ?? DEFAULT_COALESCE) {
    const c = await node.resilience.coalescer.run<QueryResult>(key, run);
    coalesced = c.coalesced;
    // 搭车的查询拿到的是**leader 的同一个对象** ⇒ 复制一份，
    // 否则一个调用方改了结果会连带改到另一个调用方（以及缓存里的快照）。
    result = c.coalesced ? cloneResult(c.value) : c.value;
  } else {
    result = await run();
  }

  if (coalesced && metrics) {
    metrics.requests_coalesced += 1;
  }

  // 只缓存**成功**的结果：失败/无人应答入缓存会把一次网络故障
  // 固化成整个 TTL 窗口的「查不到内容」。
  if (resultCacheTtlMs > 0 && !coalesced && !result.unanswered) {
    node.resilience.resultCache.set(key, cloneResult(result), resultCacheTtlMs);
  }
  return result;
}

/**
 * 查询一个域（内层）：扇出 → 合并 → 去重 → 校验。
 */
async function queryDomainInner(
  node: RagNode,
  domain: string,
  vector: number[],
  k = 10,
  opts: QueryOptions = {},
): Promise<QueryResult> {
  const timeoutMs = opts.timeoutMs ?? node.requestTimeoutMs;
  const topicWaitMs = opts.topicWaitMs ?? 3_000;
  const settleMs = opts.settleMs ?? DEFAULT_SETTLE_MS;
  const domainH = domainHash(domain);
  const errors: string[] = [];
  const warnings: string[] = [];
  const metrics = opts.metrics;
  const queryStartedAt = Date.now();;

  // 订阅该域的公告 topic（拿到「谁持有这个域」）
  node.subscribeDomain(domain);

  // 0) 热路径缓存：设计 §5.6 要求「热路径必须缓存 域 → peer 地址」。
  //    否则每次查询都要付 ≥ 一个公告周期的发现延迟，热 p95 测的就不是查询平面了。
  //    缓存**过期时也不阻塞本次查询**：先用旧路由把查询发出去，
  //    同时在后台刷新缓存（刷新失败只记警告，不影响本次结果）。
  const hotCacheTtlMs = opts.hotCacheTtlMs ?? DEFAULT_HOT_CACHE_TTL_MS;
  const cached = node.routeCache.get(domainH);
  const cacheUsable = hotCacheTtlMs > 0 && cached !== undefined && cached.peers.size > 0;
  const cacheFresh = cacheUsable && Date.now() - cached.at < hotCacheTtlMs;

  let dhtPeers: string[] = [];
  let routePeers: string[];
  let wait: RouteWaitResult;

  if (cacheUsable) {
    routePeers = [...cached.peers];
    wait = {
      announceIntervalMs: cached.announceIntervalMs,
      windowMs: 0,
      settled: true,
      waitedMs: 0,
    };
    if (!cacheFresh) {
      // 过期：后台刷新，不阻塞本次查询
      void refreshRouteCache(node, domain, domainH, settleMs, topicWaitMs, opts.useDht ?? true);
    }
  } else {
    // 1) 等公告 与 2) DHT provider 并行进行
    const [dht, waited] = await Promise.all([
      (async () => {
        if (opts.useDht ?? true) return await dhtProviders(node, domainH);
        return [] as string[];
      })(),
      waitForRoutes(node, domainH, { settleMs, budgetMs: topicWaitMs }),
    ]);
    dhtPeers = dht;
    wait = waited;
    routePeers = [...(node.routes.get(domainH)?.keys() ?? [])];
  }

  // 3) 候选 peer = 公告路由 ∪ DHT provider（去掉自己）
  //    两个平面都**不完整**：公告可能滞后/丢失，DHT provider 也会过期。
  //    所以取并集，并且把「两个平面不一致」显式报出来（见下面的告警）。
  const candidates = new Set<string>();
  for (const peer of routePeers) candidates.add(peer);
  for (const peer of dhtPeers) candidates.add(peer);
  candidates.delete(node.peerId);

  // 写入热路径缓存（仅在真正做过发现时写；缓存命中路径由后台刷新负责更新）
  if (!cacheUsable && candidates.size > 0) {
    node.routeCache.set(domainH, {
      peers: new Set(candidates),
      announceIntervalMs: wait.announceIntervalMs,
      at: Date.now(),
    });
  }
  const discovery: QueryDiscovery = {
    routePeers,
    dhtPeers,
    candidates: [...candidates],
    announceIntervalMs: wait.announceIntervalMs,
    settleMs: wait.windowMs,
    settled: wait.settled,
  };

  // 发现口径的告警：预算不够 / 两个平面不一致 → 显式说明，绝不默默当「找齐了」
  metrics?.discovery_latencies_ms.push(wait.waitedMs);
  if (!wait.settled) {
    if (wait.announceIntervalMs > topicWaitMs) {
      warnings.push(
        `持有者公告周期 ${wait.announceIntervalMs}ms 超过本次发现预算 ${topicWaitMs}ms，` +
          '可能漏掉尚未公告的持有者（可调大 --topic-wait，或让服务端降低 --announce-interval）',
      );
    } else {
      warnings.push(
        `发现预算 ${topicWaitMs}ms 内路由表未静默，可能漏掉尚未公告的持有者`,
      );
    }
  }
  const dhtOnly = dhtPeers.filter(
    (p) => p !== node.peerId && !routePeers.includes(p),
  );
  if (dhtOnly.length > 0) {
    warnings.push(
      `DHT 平面发现 ${dhtOnly.length} 个公告平面未披露的持有者（${dhtOnly.join(', ')}）：` +
        '公告可能滞后或丢失，已按并集提问',
    );
  }

  if (candidates.size === 0) {
    errors.push(`域 ${domain} 没有可用 peer（公告与 DHT 均未发现持有者）`);
    metrics?.query_latencies_ms.push(Date.now() - queryStartedAt);
    return {
      domain,
      hits: [],
      peers: [],
      errors,
      warnings,
      unanswered: true,
      discovery,
      degraded: false,
      replica: emptyReplicaAnalysis(),
      filtered: [],
      rescored: [],
    };
  }

  // 4) 并行扇出（每个 peer 走「限流 → 单次请求 → 必要时重试」）
  const responseMode = opts.responseMode ?? DEFAULT_RESPONSE_MODE;
  const req: SearchRequest = {
    v: 1,
    nonce: randomNonce(),
    domain_h: domainH,
    embed_fp: node.localEmbedFp ?? '',
    chunker_fp: '',
    dim: vector.length,
    k,
    q: vector,
    deadline_ms: timeoutMs,
    response_mode: responseMode,
  };

  if (metrics) metrics.queries_sent += candidates.size;
  const results = await Promise.all(
    [...candidates].map((peer) =>
      queryPeerWithRetry(node, peer, req, timeoutMs, metrics, opts),
    ),
  );

  // 5) 合并 + 去重 + 校验
  const merged = new Map<string, QueryHit>();
  const peers: PeerOutcome[] = [];
  /**
   * 每个应答 peer 的副本视图（Phase 2 跨副本交叉比对的输入）。
   * 只放**通过校验**的命中 —— 被判定篡改而丢弃的条目不能参与比对，
   * 否则会把「客户端已识别的篡改」重复算成「副本不一致」。
   */
  const replicaViews: PeerReplicaView[] = [];
  /**
   * 内容级校验失败的条目（fail-closed 的第一类证据）。
   *
   * 它们在合并**之前**就被逐条丢弃了 —— 那时还知道是「哪个 peer 的哪份内容」不可信，
   * 比合并后按 chunk_id 剔除要精确得多（同一 id 的另一份内容可能完全正常）。
   */
  const contentFiltered: FilteredHit[] = [];

  for (const { response, outcome } of results) {
    peers.push(outcome);
    if (!response || !response.ok) {
      // 每一个未成功的 peer 都必须给出显式说明：
      // rejected = 带错误码的显式拒答；timeout/error = 通信失败。
      // 不允许出现 hits=[] 且 errors=[] 的「静默空结果」。
      errors.push(`peer ${outcome.peer}：${outcome.detail ?? outcome.status}`);
      continue;
    }
    const receiptOk = await verifyReceipt(node, outcome.peer, response);
    if (receiptOk === false) {
      outcome.status = 'error';
      outcome.detail = '回执验签失败或命中集合被篡改，整份响应作废';
      outcome.hits = 0;
      errors.push(`peer ${outcome.peer}：${outcome.detail}`);
      continue;
    }
    if (receiptOk === null) {
      // 拿不到公钥 → **无法**验签。这不是「通过」，是降级状态：
      // 命中仍然保留（内容级校验仍在），但必须显式说明，不能默默当作已验签。
      errors.push(
        `peer ${outcome.peer}：无法验签（拿不到该 peer 的公钥），命中内容已通过 chunk_id 校验，但回执未经验证`,
      );
    }
    let accepted = 0;
    /** 该 peer 通过校验的命中（用于副本比对） */
    const viewIds: string[] = [];
    const viewScores = new Map<string, number>();
    // 内容级校验能不能做，取决于响应模式：
    //   full    → 用返回的原文重算 chunk_id（强校验）
    //   snippet → 原文被截断，重算必然对不上 → 不能校验
    //   idscore → 没有原文 → 不能校验
    // 不能校验时**不能默默当作已校验**：记 warning，并靠回执签名兜住「命中集合」这一层。
    const canVerifyContent = responseMode === ResponseMode.Full;
    let unverifiedPeers = 0;
    for (const hit of response.hits) {
      if (canVerifyContent) {
        // 内容级校验：用返回的文本重算 chunk_id
        if (typeof hit.text !== 'string' || hit.text.length === 0) {
          // full 模式却没给原文 → 协议违反，按篡改处理（不能当成「没内容」）
          outcome.dropped_tampered += 1;
          contentFiltered.push({
            chunk_id: hit.chunk_id,
            score: hit.score,
            peers: [outcome.peer],
            reasons: ['content_mismatch'],
            detail: 'full 模式未返回原文，无法做内容级校验（按篡改处理）',
          });
          continue;
        }
        const expected = chunkId(domain, hit.text, response.embed_fp);
        if (expected !== hit.chunk_id) {
          outcome.dropped_tampered += 1;
          contentFiltered.push({
            chunk_id: hit.chunk_id,
            score: hit.score,
            peers: [outcome.peer],
            reasons: ['content_mismatch'],
            detail: '用返回的原文重算 chunk_id 对不上（疑似篡改）',
          });
          continue;
        }
      } else {
        unverifiedPeers += 1;
      }
      accepted += 1;
      viewIds.push(hit.chunk_id);
      viewScores.set(hit.chunk_id, hit.score);
      const existing = merged.get(hit.chunk_id);
      if (existing) {
        if (!existing.peers.includes(outcome.peer)) existing.peers.push(outcome.peer);
        if (hit.score > existing.score) {
          existing.score = hit.score;
          existing.text = hit.text ?? '';
        }
        existing.receipt_verified =
          existing.receipt_verified === false ? false : receiptOk;
        existing.content_verified = existing.content_verified && canVerifyContent;
      } else {
        merged.set(hit.chunk_id, {
          chunk_id: hit.chunk_id,
          score: hit.score,
          text: hit.text ?? '',
          domain,
          peers: [outcome.peer],
          receipt_verified: receiptOk,
          content_verified: canVerifyContent,
          replicas: 1,
          replica_confirmed: false,
        });
      }
    }
    // 记录该 peer 的副本视图（Phase 2）：
    // 副本组来自公告的可选字段 `replica_group`；未声明 ⇒ ''（不参与集合比对）。
    replicaViews.push({
      peer: outcome.peer,
      group: node.routes.get(domainH)?.get(outcome.peer)?.replica_group ?? '',
      ids: viewIds,
      scores: viewScores,
    });
    if (unverifiedPeers > 0) {
      warnings.push(
        `peer ${outcome.peer}：响应模式 ${responseMode} 未携带完整原文，` +
          `${unverifiedPeers} 条命中**未做**内容级校验（无法重算 chunk_id）；` +
          '命中集合的完整性由回执签名覆盖',
      );
    }
    // 只统计通过内容校验的命中；被篡改的条目必须**显式报错**，
    // 否则「全部命中都被篡改」会退化成 hits=[] / errors=[] 的静默空结果。
    outcome.hits = accepted;
    if (outcome.dropped_tampered > 0) {
      errors.push(
        `peer ${outcome.peer}：${outcome.dropped_tampered} 条命中的内容与 chunk_id 不符（疑似篡改），已丢弃`,
      );
    }
  }

  const hits = [...merged.values()].sort(
    (a, b) => b.score - a.score || a.chunk_id.localeCompare(b.chunk_id),
  );

  // 6) 跨副本交叉比对（Phase 2，R≥2 才有意义）
  //
  // 分数不一致 ⇒ 同 embed_fp 下同一 chunk 的余弦分必须一致 → 副本的向量/内容被改过
  //   ⇒ 记 **error**（显式失败，不许静默）。
  // 集合不一致 ⇒ 少报信号（root/chunk_count 只是自述弱承诺）⇒ 记 **warning**。
  const replica = analyzeReplicas(replicaViews);
  for (const conflict of replica.score_conflicts) {
    errors.push(
      `跨副本交叉比对失败：chunk_id ${conflict.chunk_id} 在 ${conflict.peers.length} 个副本上的分数不一致` +
        `（最大差值 ${conflict.max_delta.toExponential(3)}）——疑似副本内容/向量被篡改` +
        `（${conflict.peers.map((p) => `${p.peer.slice(0, 12)}…=${p.score.toFixed(6)}`).join(', ')}）`,
    );
  }
  for (const div of replica.set_divergence) {
    warnings.push(
      `副本组 ${div.group} 内 ${div.peer} 返回的命中集合与同组其它副本不一致：` +
        `少 ${div.missing.length} 条、多 ${div.extra.length} 条` +
        (div.missing.length > 0 ? `（少报候选：${div.missing.slice(0, 3).join(', ')}）` : '') +
        '——可能是少报，也可能只是副本未同步，需进一步核对',
    );
  }
  // 副本内同分簇：被其它副本「佐证」的簇说明**语料自身**存在重复向量（合法），
  // 只记 warning 说明「没有因为它剔除任何东西」——这是口径限制，必须显式说出来。
  for (const cluster of replica.duplicate_vector_clusters) {
    if (cluster.corroborated_by.length === 0) continue; // 未被佐证的簇由 fail-closed 剔除（见下）
    warnings.push(
      `副本 ${cluster.peer} 内有 ${cluster.chunk_ids.length} 个不同 chunk_id 的分数逐位相同` +
        `（${cluster.score.toFixed(6)}），副本 ${cluster.corroborated_by.join('/')} 也给出相同分数` +
        ' ⇒ 判定为语料自身存在重复向量（合法），未剔除',
    );
  }
  for (const hit of hits) {
    hit.replicas = hit.peers.length;
    hit.replica_confirmed = isReplicaConfirmed(replica, hit.chunk_id);
  }

  // 7) fail-closed：检出即剔除（默认开启）
  //
  // 改造前这里是 fail-open：冲突命中只被记进 errors/warnings，**仍然留在结果里**
  // （合并循环先取 max score，再比对）⇒ 投毒项照样占着 top-10 的位置。
  // 现在改成「一旦判为可疑就剔除」，并把剔除明细放进 `filtered`（可追责）。
  const failClosed = opts.failClosed ?? true;
  const selfMatchThreshold = opts.selfMatchThreshold ?? DEFAULT_SELF_MATCH_THRESHOLD;
  const failClosedOnDivergence = opts.failClosedOnDivergence ?? false;
  let filtered: FilteredHit[] = contentFiltered;
  let keptHits = hits;
  let rescored: RescoredHit[] = [];
  if (failClosed) {
    const decision = selectFailClosed(
      hits.map((h) => ({ chunk_id: h.chunk_id, score: h.score, peers: h.peers })),
      replica,
      { selfMatchThreshold, onDivergence: failClosedOnDivergence },
    );
    filtered = [...contentFiltered, ...decision.filtered];
    // 降权：剔除被篡改副本的「假高分」，命中本身保留（chunk_id 相同 ⇒ 原文相同）。
    // 必须在排序之前改分数，否则排序用的还是那个假高分。
    for (const r of decision.rescored) {
      const h = merged.get(r.chunk_id);
      if (!h) continue;
      h.score = r.score;
      h.peers = h.peers.filter((p) => !r.dropped_peers.includes(p));
    }
    keptHits = decision.keep
      .map((k) => merged.get(k.chunk_id)!)
      .sort((a, b) => b.score - a.score || a.chunk_id.localeCompare(b.chunk_id));
    rescored = decision.rescored;
    if (decision.filtered.length > 0) {
      const byReason = new Map<string, number>();
      for (const f of decision.filtered) {
        for (const r of f.reasons) byReason.set(r, (byReason.get(r) ?? 0) + 1);
      }
      errors.push(
        `fail-closed：剔除 ${decision.filtered.length} 条可疑命中（` +
          `${[...byReason.entries()].map(([r, n]) => `${r} ${n} 条`).join('，')}` +
          '）——检出即剔除，这些命中不再出现在结果里',
      );
    }
    if (decision.rescored.length > 0) {
      errors.push(
        `fail-closed：降权 ${decision.rescored.length} 条命中（score_conflict）——` +
          '被篡改副本给出的假高分（余弦≈1）已剔除，命中保留诚实副本的内容与分数',
      );
    }
  } else if (contentFiltered.length > 0) {
    // fail-open 也必须显式报出（内容级校验失败本来就会丢弃那一份内容）
    errors.push(
      `peer 侧剔除 ${contentFiltered.length} 条内容级校验失败的命中（疑似篡改）`,
    );
  }
  if (filtered.length > 0 && keptHits.length < k) {
    warnings.push(
      `fail-closed 剔除可疑命中后只剩 ${keptHits.length} 条（请求 ${k} 条）——` +
        '这是「宁可少召回、不可错召回」的代价，不是静默少报',
    );
  }

  // 6b) 剔除/降权之后，再定「副本确认」标记
  // （降权会改变命中所属的 peer 集合 ⇒ replicas 数要跟着变）
  for (const hit of keptHits) {
    hit.replicas = hit.peers.length;
    hit.replica_confirmed = isReplicaConfirmed(replica, hit.chunk_id);
  }

  // 降级判定：发现到的持有者里有没有没应答的。
  // 有应答但不是全部 ⇒ 结果可能不完整 ⇒ 显式标记 degraded（并在 warnings 里说明）。
  const answeredPeers = peers.filter((p) => p.status === 'ok').length;
  const degraded = answeredPeers > 0 && answeredPeers < candidates.size;
  if (degraded) {
    warnings.push(
      `降级：${candidates.size} 个持有者里只有 ${answeredPeers} 个应答，结果可能不完整` +
        '（少一个副本 ⇒ 可能少了它独有的那部分命中）',
    );
  }

  // 状态计数放在这里（而不是每个分支里）：peers 里存的已经是**最终**状态
  // （例如回执验签失败会把 ok 改成 error），这里才不会被算错。
  if (metrics) {
    for (const p of peers) {
      if (p.status === 'ok') metrics.queries_ok += 1;
      else if (p.status === 'rejected') metrics.queries_rejected += 1;
      else if (p.status === 'timeout') metrics.queries_timeout += 1;
      else metrics.queries_error += 1;
    }
  }

  // 「无人应答」= 没有任何 peer 给出明确回应。
  // peer 显式拒答（rejected）也算**有回应**：那是带错误码的显式失败，
  // 不是「查不到内容」的空结果（设计要求失败必须显式报错）。
  const answered = peers.some((p) => p.status === 'ok' || p.status === 'rejected');
  if (!answered) {
    errors.push(`域 ${domain} 没有 peer 应答（全部超时或失败）`);
  }

  metrics?.query_latencies_ms.push(Date.now() - queryStartedAt);
  return {
    domain,
    hits: keptHits.slice(0, k),
    peers,
    errors,
    warnings,
    unanswered: !answered,
    discovery,
    degraded,
    replica,
    filtered,
    rescored,
  };
}
