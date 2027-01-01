/**
 * 客户端韧性三件套（设计 §5.6「不可靠网络下的脆弱客户端」）。
 *
 * 三件套各自解决一个**独立的**失效模式，缺一不可：
 *
 * 1. **重试（runWithRetry）**：单次请求因超时/通信失败而丢。
 *    只对 `timeout` / `error` 重试 —— `rejected`（带错误码的显式拒答）是
 *    **确定答案**，重试它只会把同一个错误再问一遍（并放大负载）。
 * 2. **每 peer 限流（PeerLimiter）**：本机（多查询并发）对同一个 peer 压太多，
 *    把对方打挂 → 反而全盘超时。限流是**保护 peer**，不是保护自己。
 *    队列满时必须**显式报错**（RateLimitError），不能静默丢请求。
 * 3. **请求合并 + 结果缓存（RequestCoalescer / ResultCache）**：同一语义下的
 *    重复查询不该重复打网络。合并共享**同一个在途 promise**，
 *    缓存按 TTL 复用**已经成功**的结果。
 *
 * 设计纪律（与本仓库其它口径一致）：
 * - 失败必须显式报错：限流拒绝、重试耗尽都进 `errors`，不允许静默。
 * - **不缓存失败结果**：`unanswered` 的结果不进缓存 —— 否则一次网络故障会被
 *   固化成整个 TTL 窗口的「查不到内容」。
 * - 默认**全部关闭**（重试 0 次 / 不限流 / 不合并 / 不缓存），
 *   以免改变既有 Gate 数字的测量口径（热 p95 等是「无结果缓存」口径下测的）。
 *
 * 本模块不依赖 libp2p，纯逻辑 + 可注入时钟 ⇒ 可以直接单测。
 */

/** 默认重试退避基数（毫秒） */
export const DEFAULT_RETRY_BASE_DELAY_MS = 200;

/** 默认重试退避上限（毫秒） */
export const DEFAULT_RETRY_MAX_DELAY_MS = 2_000;

/** 每 peer 限流：等待队列上限（超过即显式拒绝） */
export const DEFAULT_RATE_LIMIT_QUEUE = 64;

/** 限流队列已满时抛出：必须能被上层识别成「显式失败」而不是「未知错误」 */
export class RateLimitError extends Error {
  readonly peer: string;

  constructor(peer: string, message: string) {
    super(message);
    this.name = 'RateLimitError';
    this.peer = peer;
  }
}

/** 单次许可（拿到后必须在 finally 里 release） */
export interface Permit {
  /** 归还许可 */
  release: () => void;
  /** 这次获取是否经历了等待（并发上限 / 最小间隔） */
  waited: boolean;
}

/** 限流参数（按 peer 生效） */
export interface LimitOptions {
  /** 该 peer 允许的并发请求数（≥1） */
  maxConcurrent: number;
  /** 同一 peer 两次请求的最小间隔（毫秒） */
  minIntervalMs: number;
  /** 等待队列上限；超过即显式拒绝 */
  maxQueue: number;
}

/** 每个 peer 的限流状态 */
interface PeerSlot {
  /** 正在进行的请求数 */
  active: number;
  /** 下一次请求最早可以开始的时间（毫秒时间戳） */
  nextAllowedAt: number;
  /** 等待许可的请求（按到达顺序） */
  waiters: Array<{ grant: (waited: boolean) => void; queued: boolean }>;
  /** 已排期但还没到点的授予（防止重复授予） */
  pending: number;
}

/**
 * 每 peer 限流器。
 *
 * 两条规则：
 * - **并发上限**：同一 peer 同时在飞的请求不超过 `maxConcurrent`；
 * - **最小间隔**：同一 peer 两次请求的起点至少相隔 `minIntervalMs`。
 *
 * 队列满 ⇒ 抛 `RateLimitError`（显式失败）。静默丢请求等于制造
 * 「无人应答」的错误结论，必须让上层能报出来。
 */
export class PeerLimiter {
  private readonly slots = new Map<string, PeerSlot>();
  /** 因并发上限/最小间隔而等待的总次数 */
  waits = 0;

  async acquire(peer: string, opts: LimitOptions): Promise<Permit> {
    const maxConcurrent = Math.max(1, Math.floor(opts.maxConcurrent));
    const minIntervalMs = Math.max(0, opts.minIntervalMs);
    const maxQueue = Math.max(0, Math.floor(opts.maxQueue));

    let slot = this.slots.get(peer);
    if (!slot) {
      slot = { active: 0, nextAllowedAt: 0, waiters: [], pending: 0 };
      this.slots.set(peer, slot);
    }
    const s = slot;

    if (s.waiters.length >= maxQueue && s.active >= maxConcurrent) {
      throw new RateLimitError(
        peer,
        `限流：peer ${peer} 的等待队列已满（${maxQueue}），显式拒绝该请求`,
      );
    }

    // 在入队瞬间就记下「这次一定要等」——否则拿到许可后无法区分是排队等来的
    // 还是恰好有空位。
    const queued = s.active >= maxConcurrent;
    let waited = queued;

    await new Promise<void>((resolve) => {
      s.waiters.push({
        grant: (w) => {
          if (w) waited = true;
          resolve();
        },
        queued,
      });
      this.pump(peer, s, maxConcurrent, minIntervalMs);
    });

    const release = (): void => {
      s.active = Math.max(0, s.active - 1);
      s.nextAllowedAt = Date.now() + minIntervalMs;
      this.pump(peer, s, maxConcurrent, minIntervalMs);
    };
    return { release, waited };
  }

  /** 授予许可（内部驱动） */
  private pump(
    peer: string,
    slot: PeerSlot,
    maxConcurrent: number,
    minIntervalMs: number,
  ): void {
    // 已有延时授予在排队 ⇒ 不再叠加新的授予，避免突破并发上限
    if (slot.pending > 0) return;
    if (slot.active >= maxConcurrent) return;
    const waiter = slot.waiters.shift();
    if (!waiter) return;

    const delay = Math.max(0, slot.nextAllowedAt - Date.now());
    if (delay > 0) {
      this.waits += 1;
      slot.pending += 1;
      const timer = setTimeout(() => {
        slot.pending -= 1;
        slot.active += 1;
        waiter.grant(true);
        this.pump(peer, slot, maxConcurrent, minIntervalMs);
      }, delay);
      if (typeof timer.unref === 'function') timer.unref();
      return;
    }
    slot.active += 1;
    waiter.grant(waiter.queued);
    this.pump(peer, slot, maxConcurrent, minIntervalMs);
  }

  /** 当前在飞的请求数（测试用） */
  activeOf(peer: string): number {
    return this.slots.get(peer)?.active ?? 0;
  }

  /** 当前排队等待许可的请求数（测试/诊断用） */
  queuedOf(peer: string): number {
    return this.slots.get(peer)?.waiters.length ?? 0;
  }
}

/** 请求合并的结果 */
export interface Coalesced<T> {
  value: T;
  /** true = 这次没有真正发请求，而是搭了同 key 在途请求的便车 */
  coalesced: boolean;
}

/**
 * 请求合并器：同一 key 的**并发**请求共享同一个在途 promise。
 *
 * 只合并「在途」的请求；请求结束（成功或失败）后 key 即释放，
 * 之后的请求会重新发起 —— 这是刻意的：结果缓存才负责跨请求复用。
 */
export class RequestCoalescer {
  private readonly inflight = new Map<string, Promise<unknown>>();
  /** 被合并掉的请求数 */
  coalesced = 0;

  async run<T>(key: string, fn: () => Promise<T>): Promise<Coalesced<T>> {
    const existing = this.inflight.get(key) as Promise<T> | undefined;
    if (existing) {
      this.coalesced += 1;
      return { value: await existing, coalesced: true };
    }
    const p = (async () => fn())();
    this.inflight.set(key, p);
    try {
      return { value: await p, coalesced: false };
    } finally {
      this.inflight.delete(key);
    }
  }

  /** 当前在途的 key 数量（测试用） */
  get inflightCount(): number {
    return this.inflight.size;
  }
}

/**
 * 结果缓存（TTL）。
 *
 * 只缓存**成功**的结果 —— 由调用方保证（失败/无人应答的结果不入缓存）。
 * 时钟可注入 ⇒ 过期行为可单测，不用真的等。
 */
export class ResultCache {
  private readonly entries = new Map<string, { value: unknown; expiresAt: number }>();
  /** 命中次数 */
  hits = 0;
  /** 未命中次数 */
  misses = 0;
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  get<T>(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlMs: number): void {
    if (!(ttlMs > 0)) return;
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** 重试参数 */
export interface RetryOptions {
  /** 最多重试几次（不含首次） */
  maxRetries: number;
  /** 退避基数（毫秒）；第 n 次重试等待 base * 2^(n-1) */
  baseDelayMs: number;
  /** 单次等待上限（毫秒） */
  maxDelayMs: number;
  /** 可注入的 sleep（测试用） */
  sleep?: (ms: number) => Promise<void>;
  /** 每次真正重试前的回调（用来记指标） */
  onRetry?: (attempt: number, delayMs: number) => void;
}

/** 一次尝试的结果 */
export interface AttemptResult<T> {
  value: T;
  /** 是否值得再试一次 */
  retryable: boolean;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 带指数退避的重试。
 *
 * 语义：
 * - `maxRetries = 0` ⇒ 只试一次（默认口径，不改变既有行为）。
 * - 一次尝试返回 `retryable=false` ⇒ 立刻停止（显式拒答是确定答案）。
 * - 退避 = `min(maxDelayMs, baseDelayMs * 2^(尝试序号))`。
 */
export async function runWithRetry<T>(
  attempt: (attemptIndex: number) => Promise<AttemptResult<T>>,
  opts: RetryOptions,
): Promise<{ value: T; attempts: number }> {
  const sleep = opts.sleep ?? defaultSleep;
  const maxRetries = Math.max(0, Math.floor(opts.maxRetries));
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const r = await attempt(attempts - 1);
    if (!r.retryable || attempts > maxRetries) {
      return { value: r.value, attempts };
    }
    const delay = Math.min(
      opts.maxDelayMs,
      Math.max(0, opts.baseDelayMs) * 2 ** (attempts - 1),
    );
    opts.onRetry?.(attempts, delay);
    await sleep(delay);
  }
}

/** 哪些 peer 状态值得重试：`timeout` / `error` 值得，`rejected` / `ok` 不值得 */
export function isRetryableStatus(status: string): boolean {
  return status === 'timeout' || status === 'error';
}

/** 节点级韧性状态（限流器 / 合并器 / 缓存 挂在节点上，才能跨查询共享） */
export interface ResilienceState {
  limiter: PeerLimiter;
  coalescer: RequestCoalescer;
  resultCache: ResultCache;
}

/** 新建一份节点级韧性状态 */
export function createResilienceState(): ResilienceState {
  return {
    limiter: new PeerLimiter(),
    coalescer: new RequestCoalescer(),
    resultCache: new ResultCache(),
  };
}
