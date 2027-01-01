/**
 * 客户端侧可观测指标（设计 §5.6「可观测性缺失」+ §7.3 的 Gate 指标）。
 *
 * 为什么必须现在做：Phase 1 的 Gate 要用**实测数字**判定
 * （热 p95 < 800ms、每查询下行字节 ≤ 30KB、单 peer 不可达时的召回下降 ≤10%），
 * 而 §7.4 里那些 150–450ms / 6–88KB 全是**估算模型输出**。
 * 没有埋点就没有实测口径，只能继续拿估算值当结论。
 *
 * 本文件同时放两侧指标（原先 `NodeMetrics` 住在 `node.ts` 里）：
 * - `NodeMetrics`：节点视角（收到多少公告、拒了多少、收到多少查询）
 * - `ClientMetrics`：查询视角（发了多少请求、下行多少字节、各阶段耗时）
 *
 * 放在一起的理由：两者都是**纯计数器**，没有任何行为；
 * 而检索服务（`search-service.ts`）需要节点计数器、服务端（`node.ts`）需要客户端计数器，
 * 放在一个纯模块里，谁都不必反向依赖对方。
 *
 * 召回率（recall@10）**不在这里**：它需要 ground truth 命中集，
 * 属于 Phase 1 评测集的范围，不是运行时能算的量。
 */

/** 节点侧累计指标（服务端视角） */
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

/** 客户端侧累计指标（跨多次查询累加） */
export interface ClientMetrics {
  /** 实际发出的查询请求数（每个候选 peer 算一次） */
  queries_sent: number;
  /** 拿到正常应答的 peer 数 */
  queries_ok: number;
  /** 拿到带错误码的显式拒答的 peer 数 */
  queries_rejected: number;
  /** 超时的 peer 数 */
  queries_timeout: number;
  /** 通信失败 / 验签失败 / 内容被篡改作废的 peer 数 */
  queries_error: number;
  /** 下行字节（收到的响应体大小累计） */
  bytes_down: number;
  /** 上行字节（发出的请求体大小累计） */
  bytes_up: number;
  /** 单个 peer 的往返耗时样本（毫秒） */
  peer_latencies_ms: number[];
  /** 每次端到端查询的总耗时样本（毫秒，含发现阶段） */
  query_latencies_ms: number[];
  /** 每次查询的发现阶段耗时样本（毫秒） */
  discovery_latencies_ms: number[];
  /**
   * 因失败（超时 / 通信错误）而重试的次数。
   *
   * 重试**不**重复计入 `queries_sent`：一个候选 peer 无论试几次都只算一次请求，
   * 这样 `ok+rejected+timeout+error == queries_sent` 这条不变量才成立。
   */
  retries_total: number;
  /** 因每 peer 并发上限 / 最小间隔而等待的次数 */
  rate_limit_waits: number;
  /** 被合并到同 key 在途请求上的查询次数（自己没发请求） */
  requests_coalesced: number;
  /** 命中结果缓存的查询次数（自己没发请求） */
  result_cache_hits: number;
}

/** 指标汇总（用于 CLI 打印与测试断言） */
export interface MetricsSummary {
  queries_sent: number;
  queries_ok: number;
  queries_rejected: number;
  queries_timeout: number;
  queries_error: number;
  bytes_down: number;
  bytes_up: number;
  peer_latency_p50: number | null;
  peer_latency_p95: number | null;
  peer_latency_max: number | null;
  query_latency_p50: number | null;
  query_latency_p95: number | null;
  query_latency_max: number | null;
  discovery_latency_p95: number | null;
  retries_total: number;
  rate_limit_waits: number;
  requests_coalesced: number;
  result_cache_hits: number;
}

/** 新建一个空的指标累加器 */
export function createClientMetrics(): ClientMetrics {
  return {
    queries_sent: 0,
    queries_ok: 0,
    queries_rejected: 0,
    queries_timeout: 0,
    queries_error: 0,
    bytes_down: 0,
    bytes_up: 0,
    peer_latencies_ms: [],
    query_latencies_ms: [],
    discovery_latencies_ms: [],
    retries_total: 0,
    rate_limit_waits: 0,
    requests_coalesced: 0,
    result_cache_hits: 0,
  };
}

/**
 * 百分位（最近秩法 nearest-rank）。
 *
 * 定义必须写死，否则同一个「p95」在不同实现里会差出 10% 以上：
 * 升序排序后取第 `ceil(p/100 × n)` 个（1 基），越界则夹到首尾。
 * 样本为空时返回 `null` —— **不返回 0**：0 会被误读成「延迟 0 毫秒」，
 * 而真实含义是「没有样本」，两者必须可区分。
 */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  if (!Number.isFinite(p) || p <= 0 || p > 100) {
    throw new Error(`百分位 p 必须在 (0, 100] 区间，收到 ${p}`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(Math.max(rank - 1, 0), sorted.length - 1);
  return sorted[index]!;
}

/** 最大值；无样本返回 null */
export function maxOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return Math.max(...values);
}

/** 把累加器汇总成扁平结构（便于打印与断言） */
export function summarizeMetrics(m: ClientMetrics): MetricsSummary {
  return {
    queries_sent: m.queries_sent,
    queries_ok: m.queries_ok,
    queries_rejected: m.queries_rejected,
    queries_timeout: m.queries_timeout,
    queries_error: m.queries_error,
    bytes_down: m.bytes_down,
    bytes_up: m.bytes_up,
    peer_latency_p50: percentile(m.peer_latencies_ms, 50),
    peer_latency_p95: percentile(m.peer_latencies_ms, 95),
    peer_latency_max: maxOf(m.peer_latencies_ms),
    query_latency_p50: percentile(m.query_latencies_ms, 50),
    query_latency_p95: percentile(m.query_latencies_ms, 95),
    query_latency_max: maxOf(m.query_latencies_ms),
    discovery_latency_p95: percentile(m.discovery_latencies_ms, 95),
    retries_total: m.retries_total,
    rate_limit_waits: m.rate_limit_waits,
    requests_coalesced: m.requests_coalesced,
    result_cache_hits: m.result_cache_hits,
  };
}

/** 一行式汇总（CLI 用） */
export function formatMetrics(s: MetricsSummary): string {
  const ms = (v: number | null): string => (v === null ? 'n/a' : `${v}ms`);
  return [
    `queries_sent=${s.queries_sent}`,
    `ok=${s.queries_ok}`,
    `rejected=${s.queries_rejected}`,
    `timeout=${s.queries_timeout}`,
    `error=${s.queries_error}`,
    `bytes_down=${s.bytes_down}`,
    `bytes_up=${s.bytes_up}`,
    `peer_p50=${ms(s.peer_latency_p50)}`,
    `peer_p95=${ms(s.peer_latency_p95)}`,
    `query_p95=${ms(s.query_latency_p95)}`,
    `discovery_p95=${ms(s.discovery_latency_p95)}`,
    `retries=${s.retries_total}`,
    `rate_limit_waits=${s.rate_limit_waits}`,
    `coalesced=${s.requests_coalesced}`,
    `cache_hits=${s.result_cache_hits}`,
  ].join(' ');
}
