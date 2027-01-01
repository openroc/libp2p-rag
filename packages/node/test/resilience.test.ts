/**
 * 客户端韧性三件套测试（第 27 轮）。
 *
 * 覆盖三件事各自的失效模式，外加两条**口径纪律**：
 * - 重试只对超时/通信错误生效；**显式拒答（rejected）是确定答案，不重试**；
 * - 韧性开关的默认值（第 29 轮定案）：重试 1 次 / 每 peer 并发上限 1 /
 *   合并开 / 缓存关。默认口径由文件末尾的「默认口径回归」一组测试锁住。
 *
 * 单测（纯逻辑 + 注入时钟）覆盖限流器 / 合并器 / 缓存 / 重试；
 * 集成测试用两个真实 libp2p 节点覆盖「缓存命中不再发请求」「合并只发一轮」
 * 「限流必须等待」「显式拒答不重试」四条端到端行为。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Corpus } from '../../core/src/index.ts';
import { queryDomain } from '../src/client.ts';
import { generateCorpus } from '../src/corpus_gen.ts';
import { createClientMetrics, summarizeMetrics } from '../src/metrics.ts';
import { RagNode } from '../src/node.ts';
import { domainHash } from '../src/protocol.ts';
import {
  DEFAULT_COALESCE,
  DEFAULT_MAX_CONCURRENT_PER_PEER,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MIN_INTERVAL_PER_PEER_MS,
  DEFAULT_RESULT_CACHE_TTL_MS,
  PeerLimiter,
  RateLimitError,
  RequestCoalescer,
  ResultCache,
  isRetryableStatus,
  runWithRetry,
} from '../src/resilience.ts';

const DIM = 64;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(
  fn: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(50);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
}

function makeCorpus(domain: string, seed: number): {
  corpus: Corpus;
  topicVectors: number[][];
} {
  const gen = generateCorpus(`mem://${domain}`, {
    domain,
    chunks: 30,
    dim: DIM,
    seed,
  });
  return {
    corpus: new Corpus(gen.manifest, gen.records),
    topicVectors: gen.topicVectors,
  };
}

interface Pair {
  holder: RagNode;
  client: RagNode;
  vectors: number[][];
}

/** 起一个「持有者 + 纯客户端」节点对 */
async function startPair(clientEmbedFp?: string): Promise<Pair> {
  const made = makeCorpus('alpha', 11);
  const holder = await RagNode.create({
    corpora: [made.corpus],
    listen: ['/ip4/127.0.0.1/tcp/0'],
    announceIntervalMs: 1_000,
    provideIntervalMs: 2_000,
    useDht: true,
    localEmbedFp: made.corpus.manifest.embed_fp,
    log: () => {},
  });
  await holder.start();

  const client = await RagNode.create({
    corpora: [],
    listen: ['/ip4/127.0.0.1/tcp/0'],
    bootstrap: holder.multiaddrs,
    useDht: true,
    // 纯客户端必须显式给出查询侧的嵌入指纹，否则请求里的 embed_fp 为空
    localEmbedFp: clientEmbedFp ?? made.corpus.manifest.embed_fp,
    log: () => {},
  });
  await client.start();
  return { holder, client, vectors: made.topicVectors };
}

// ─────────────────────────── 单测：限流器 ───────────────────────────

test('每 peer 限流：并发上限为 1 时，第二个请求必须等第一个结束', async () => {
  const limiter = new PeerLimiter();
  const p1 = await limiter.acquire('peerA', {
    maxConcurrent: 1,
    minIntervalMs: 0,
    maxQueue: 8,
  });
  let granted = false;
  const p2 = limiter
    .acquire('peerA', { maxConcurrent: 1, minIntervalMs: 0, maxQueue: 8 })
    .then((p) => {
      granted = true;
      return p;
    });
  await sleep(30);
  assert.equal(granted, false, '并发上限为 1 时，第二个请求不该提前拿到许可');
  assert.equal(limiter.queuedOf('peerA'), 1, '第二个请求应进入等待队列');

  p1.release();
  const p2r = await p2;
  assert.equal(granted, true);
  assert.equal(p2r.waited, true, '排队等来的许可应标记为「等待过」');
  p2r.release();
  assert.equal(limiter.activeOf('peerA'), 0, '释放后不应还有在飞请求');
});

test('限流队列满时显式报错（RateLimitError），不静默丢请求', async () => {
  const limiter = new PeerLimiter();
  const p1 = await limiter.acquire('peerA', {
    maxConcurrent: 1,
    minIntervalMs: 0,
    maxQueue: 0,
  });
  await assert.rejects(
    () =>
      limiter.acquire('peerA', {
        maxConcurrent: 1,
        minIntervalMs: 0,
        maxQueue: 0,
      }),
    (err: unknown) =>
      err instanceof RateLimitError && /限流/.test((err as Error).message),
  );
  p1.release();
});

test('每 peer 最小间隔：两次请求的起点至少相隔 minIntervalMs', async () => {
  const limiter = new PeerLimiter();
  const t0 = Date.now();
  const p1 = await limiter.acquire('peerA', {
    maxConcurrent: 2,
    minIntervalMs: 120,
    maxQueue: 8,
  });
  p1.release();
  const p2 = await limiter.acquire('peerA', {
    maxConcurrent: 2,
    minIntervalMs: 120,
    maxQueue: 8,
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 100, `实际间隔 ${elapsed}ms，未达到最小间隔 120ms`);
  assert.equal(p2.waited, true, '因最小间隔而等待的请求应标记为「等待过」');
  p2.release();
});

// ─────────────────────────── 单测：合并器 ───────────────────────────

test('请求合并：同 key 的并发查询共享同一个在途 promise', async () => {
  const coalescer = new RequestCoalescer();
  let calls = 0;
  const fn = async (): Promise<string> => {
    calls += 1;
    await sleep(30);
    return 'v';
  };
  const [a, b] = await Promise.all([
    coalescer.run('k', fn),
    coalescer.run('k', fn),
  ]);
  assert.equal(calls, 1, '同 key 的并发查询只应真正执行一次');
  assert.equal(a.value, 'v');
  assert.equal(b.value, 'v');
  assert.equal(a.coalesced, false, '第一个请求是自己执行的');
  assert.equal(b.coalesced, true, '第二个请求应是搭车');
  assert.equal(coalescer.coalesced, 1);
  assert.equal(coalescer.inflightCount, 0, '结束后在途表应清空');
});

test('请求合并：请求结束后释放 key，之后的请求会重新发起', async () => {
  const coalescer = new RequestCoalescer();
  let calls = 0;
  const fn = async (): Promise<number> => {
    calls += 1;
    return calls;
  };
  const first = await coalescer.run('k', fn);
  assert.equal(first.coalesced, false);
  const second = await coalescer.run('k', fn);
  assert.equal(second.coalesced, false, '在途窗口已过，不应再合并');
  assert.equal(calls, 2);
});

// ─────────────────────────── 单测：结果缓存 ───────────────────────────

test('结果缓存：命中复用、过期即失效（注入时钟，不用真的等）', () => {
  let now = 1_000;
  const cache = new ResultCache(() => now);
  cache.set('k', { v: 1 }, 500);
  assert.deepEqual(cache.get('k'), { v: 1 });
  now += 499;
  assert.deepEqual(cache.get('k'), { v: 1 }, 'TTL 内应继续命中');
  now += 2;
  assert.equal(cache.get('k'), undefined, '过期后必须失效');
  assert.equal(cache.hits, 2);
  assert.equal(cache.misses, 1);
  assert.equal(cache.size, 0, '过期条目应被清掉');
});

test('结果缓存：TTL ≤ 0 不写入', () => {
  const cache = new ResultCache();
  cache.set('k', 1, 0);
  assert.equal(cache.size, 0);
  assert.equal(cache.get('k'), undefined);
});

// ─────────────────────────── 单测：重试 ───────────────────────────

test('重试：失败按指数退避重试，成功即停', async () => {
  const delays: number[] = [];
  let attempts = 0;
  const r = await runWithRetry(
    async () => {
      attempts += 1;
      return { value: attempts, retryable: attempts < 3 };
    },
    {
      maxRetries: 5,
      baseDelayMs: 100,
      maxDelayMs: 1_000,
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  );
  assert.equal(r.attempts, 3);
  assert.equal(r.value, 3);
  assert.deepEqual(delays, [100, 200], '退避应是 base * 2^(n-1)');
});

test('重试：不可重试的结果立即停止（显式拒答是确定答案）', async () => {
  assert.equal(isRetryableStatus('timeout'), true);
  assert.equal(isRetryableStatus('error'), true);
  assert.equal(isRetryableStatus('rejected'), false);
  assert.equal(isRetryableStatus('ok'), false);

  let attempts = 0;
  const r = await runWithRetry(
    async () => {
      attempts += 1;
      return { value: 'x', retryable: false };
    },
    { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 1 },
  );
  assert.equal(attempts, 1, '不可重试时不该再试');
  assert.equal(r.attempts, 1);
});

test('重试：maxRetries=0 只试一次（默认口径，不改变既有行为）', async () => {
  let attempts = 0;
  const r = await runWithRetry(
    async () => {
      attempts += 1;
      return { value: attempts, retryable: true };
    },
    { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
  );
  assert.equal(attempts, 1);
  assert.equal(r.attempts, 1);
});

// ─────────────────────────── 集成测试 ───────────────────────────

test('结果缓存：第二次同语义查询不再发任何请求', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair();
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  const q = vectors[2]!;
  client.subscribeDomain('alpha');
  await waitFor(
    () => (client.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    20_000,
    '客户端收到持有者的公告',
  );

  const m1 = createClientMetrics();
  const r1 = await queryDomain(client, 'alpha', q, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    resultCacheTtlMs: 60_000,
    metrics: m1,
  });
  assert.equal(r1.unanswered, false, `查询无人应答：${r1.errors.join('；')}`);
  const s1 = summarizeMetrics(m1);
  assert.ok(s1.queries_sent >= 1, '第一次查询应真的发出请求');

  const m2 = createClientMetrics();
  const r2 = await queryDomain(client, 'alpha', q, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    resultCacheTtlMs: 60_000,
    metrics: m2,
  });
  const s2 = summarizeMetrics(m2);
  assert.equal(s2.result_cache_hits, 1, '第二次查询应命中结果缓存');
  assert.equal(s2.queries_sent, 0, '命中缓存时不该发出任何请求');
  assert.equal(r2.hits.length, r1.hits.length);
  assert.equal(r2.hits[0]!.chunk_id, r1.hits[0]!.chunk_id);
});

test('结果缓存：口径不同的查询不得互相污染（k 不同 → 不同 key）', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair();
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  const q = vectors[2]!;
  client.subscribeDomain('alpha');
  await waitFor(
    () => (client.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    20_000,
    '客户端收到持有者的公告',
  );

  const m1 = createClientMetrics();
  await queryDomain(client, 'alpha', q, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    resultCacheTtlMs: 60_000,
    metrics: m1,
  });
  const m2 = createClientMetrics();
  const r2 = await queryDomain(client, 'alpha', q, 3, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    resultCacheTtlMs: 60_000,
    metrics: m2,
  });
  const s2 = summarizeMetrics(m2);
  assert.equal(s2.result_cache_hits, 0, 'k 不同 ⇒ 不该命中缓存');
  assert.ok(s2.queries_sent >= 1, 'k 不同 ⇒ 必须真的重新查询');
  assert.equal(r2.hits.length, 3, 'k=3 只应返回 3 条');
});

test('请求合并：同 key 的并发查询只发一轮请求', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair();
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  const q = vectors[2]!;
  client.subscribeDomain('alpha');
  await waitFor(
    () => (client.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    20_000,
    '客户端收到持有者的公告',
  );

  const m1 = createClientMetrics();
  const m2 = createClientMetrics();
  const opts = { topicWaitMs: 2_000, timeoutMs: 10_000, coalesce: true };
  const [a, b] = await Promise.all([
    queryDomain(client, 'alpha', q, 5, { ...opts, metrics: m1 }),
    queryDomain(client, 'alpha', q, 5, { ...opts, metrics: m2 }),
  ]);
  assert.equal(a.unanswered, false, `查询无人应答：${a.errors.join('；')}`);
  assert.equal(b.unanswered, false, `查询无人应答：${b.errors.join('；')}`);
  assert.equal(a.hits.length, b.hits.length);
  const s1 = summarizeMetrics(m1);
  const s2 = summarizeMetrics(m2);
  assert.equal(
    s1.queries_sent + s2.queries_sent,
    1,
    '合并后只应发一轮请求',
  );
  assert.equal(
    s1.requests_coalesced + s2.requests_coalesced,
    1,
    '应恰好有一次搭车',
  );
});

test('每 peer 限流：许可被占住时，查询必须等到许可释放', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair();
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  const q = vectors[2]!;
  client.subscribeDomain('alpha');
  await waitFor(
    () => (client.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    20_000,
    '客户端收到持有者的公告',
  );

  // 先占住该 peer 的唯一许可（并发上限 1）
  const permit = await client.resilience.limiter.acquire(holder.peerId, {
    maxConcurrent: 1,
    minIntervalMs: 0,
    maxQueue: 8,
  });
  const metrics = createClientMetrics();
  const pending = queryDomain(client, 'alpha', q, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    maxConcurrentPerPeer: 1,
    metrics,
  });
  // 等查询真的排进限流队列，再放行 —— 不靠 sleep 猜时间
  await waitFor(
    () => client.resilience.limiter.queuedOf(holder.peerId) >= 1,
    20_000,
    '查询进入限流队列',
  );
  permit.release();
  const r = await pending;
  assert.equal(r.unanswered, false, `查询无人应答：${r.errors.join('；')}`);
  const s = summarizeMetrics(metrics);
  assert.ok(s.rate_limit_waits >= 1, '因限流而等待的请求应被计数');
  assert.equal(
    s.queries_ok + s.queries_rejected + s.queries_timeout + s.queries_error,
    s.queries_sent,
    '指标不变量：ok+rejected+timeout+error == queries_sent',
  );
});

test('显式拒答不重试：embed_fp 不匹配时只问一次', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair('deadbeefdeadbeef');
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  const q = vectors[2]!;
  client.subscribeDomain('alpha');
  await waitFor(
    () => (client.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    20_000,
    '客户端收到持有者的公告',
  );

  const metrics = createClientMetrics();
  const r = await queryDomain(client, 'alpha', q, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    maxRetries: 3,
    metrics,
  });
  const s = summarizeMetrics(metrics);
  assert.equal(s.queries_sent, 1, '一个候选 peer 只算一次请求');
  assert.equal(s.retries_total, 0, '显式拒答是确定答案，不该重试');
  assert.equal(s.queries_rejected, 1, '应记为 rejected');
  assert.equal(r.peers[0]!.status, 'rejected');
  assert.equal(r.unanswered, false, '显式拒答也算「有回应」');
  assert.ok(r.errors.length >= 1, '显式拒答必须显式报错');
  assert.equal(
    s.queries_ok + s.queries_rejected + s.queries_timeout + s.queries_error,
    s.queries_sent,
    '指标不变量：ok+rejected+timeout+error == queries_sent',
  );
});

// ───────────────────── 默认口径回归（第 29 轮定案） ─────────────────────
//
// 这组测试锁的是**默认值本身** —— 不是某个开关打开后的行为，
// 而是「不传任何韧性开关时，客户端到底怎么表现」。
// 目的：默认值被改动时（尤其是有人想改回「全关」），这里必须立刻变红。

test('默认口径：五个韧性开关的默认值就是第 29 轮定案的值', () => {
  assert.equal(DEFAULT_MAX_RETRIES, 1, '默认重试 1 次（第 28 轮实测 0/5 → 5/5 救回）');
  assert.equal(DEFAULT_MAX_CONCURRENT_PER_PEER, 1, '默认每 peer 并发上限 1（不限流 0/8 ⇒ 限流 8/8）');
  assert.equal(DEFAULT_MIN_INTERVAL_PER_PEER_MS, 0, '默认不限间隔（并发上限=1 已串行化；该项未实测）');
  assert.equal(DEFAULT_RESULT_CACHE_TTL_MS, 0, '默认缓存关（陈旧命中会掩盖上游故障）');
  assert.equal(DEFAULT_COALESCE, true, '默认合并开（只作用在途请求，无陈旧代价）');
});

test('默认口径：不传开关时，并发同语义查询仍被合并（默认合并开）', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair();
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  const q = vectors[2]!;
  client.subscribeDomain('alpha');
  await waitFor(
    () => (client.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    20_000,
    '客户端收到持有者的公告',
  );

  // 刻意**不传** coalesce —— 默认值本身就是开
  const m1 = createClientMetrics();
  const m2 = createClientMetrics();
  const opts = { topicWaitMs: 2_000, timeoutMs: 10_000 };
  const [a, b] = await Promise.all([
    queryDomain(client, 'alpha', q, 5, { ...opts, metrics: m1 }),
    queryDomain(client, 'alpha', q, 5, { ...opts, metrics: m2 }),
  ]);
  assert.equal(a.unanswered, false, `查询无人应答：${a.errors.join('；')}`);
  assert.equal(b.unanswered, false, `查询无人应答：${b.errors.join('；')}`);
  const s1 = summarizeMetrics(m1);
  const s2 = summarizeMetrics(m2);
  assert.equal(
    s1.queries_sent + s2.queries_sent,
    1,
    '默认合并开 ⇒ 两个并发同语义查询只应发一轮请求',
  );
  assert.equal(
    s1.requests_coalesced + s2.requests_coalesced,
    1,
    '应恰好有一次搭车',
  );
});

test('默认口径：不传开关时，结果缓存不生效（默认缓存关）', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair();
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  const q = vectors[2]!;
  client.subscribeDomain('alpha');
  await waitFor(
    () => (client.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    20_000,
    '客户端收到持有者的公告',
  );

  const m1 = createClientMetrics();
  await queryDomain(client, 'alpha', q, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    metrics: m1,
  });
  const m2 = createClientMetrics();
  await queryDomain(client, 'alpha', q, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    metrics: m2,
  });
  const s2 = summarizeMetrics(m2);
  assert.equal(s2.result_cache_hits, 0, '默认缓存关 ⇒ 第二次查询不该命中缓存');
  assert.ok(s2.queries_sent >= 1, '默认缓存关 ⇒ 第二次查询必须真的重新发请求');
});

test('默认口径：不传开关时，每 peer 并发上限仍为 1（默认限流开）', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair();
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  const q = vectors[2]!;
  client.subscribeDomain('alpha');
  await waitFor(
    () => (client.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    20_000,
    '客户端收到持有者的公告',
  );

  // 先占住该 peer 的唯一许可（并发上限 1）——
  // 若默认不是 1，查询就不会排队，测试会超时失败。
  const permit = await client.resilience.limiter.acquire(holder.peerId, {
    maxConcurrent: 1,
    minIntervalMs: 0,
    maxQueue: 8,
  });
  const metrics = createClientMetrics();
  const pending = queryDomain(client, 'alpha', q, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    // 刻意**不传** maxConcurrentPerPeer —— 默认值本身就是 1
    metrics,
  });
  await waitFor(
    () => client.resilience.limiter.queuedOf(holder.peerId) >= 1,
    20_000,
    '查询进入限流队列（默认并发上限=1）',
  );
  permit.release();
  const r = await pending;
  assert.equal(r.unanswered, false, `查询无人应答：${r.errors.join('；')}`);
  const s = summarizeMetrics(metrics);
  assert.ok(s.rate_limit_waits >= 1, '默认限流开 ⇒ 因并发上限而等待的请求应被计数');
});
