/**
 * 客户端公共契约（从 `client.ts` 拆出）。
 *
 * 这里只放**类型与常量**，不含逻辑。拆分的目的：
 * 传输层（`transport.ts`）与编排层（`client.ts`）都要用这些类型，
 * 如果它们定义在 `client.ts` 里，传输层就得反向 import 编排层 ⇒ 形成环。
 *
 * 所有类型仍从 `client.ts` 原样再导出（`export type { ... } from './client-types.ts'`），
 * 所以**对外 API 不变**：`import { QueryResult } from '.../client.ts'` 继续可用。
 */

import type { ClientMetrics } from './metrics.ts';
import type { ResponseModeValue } from './protocol.ts';
import type { FilteredHit, RescoredHit } from './failclosed.ts';
import type { ReplicaAnalysis } from './replica.ts';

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
