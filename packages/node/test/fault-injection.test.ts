/**
 * 故障注入测试（第 28 轮）。
 *
 * 第 28 轮给 `RagNode` 加了**仅供实测用**的 `faultInjection` 开关，
 * 用来复现「第一次失败、第二次成功」这类**没法自然涌现**的瞬时故障
 * （真实网络抖动不可控、不可重复 ⇒ 没有确定性注入就只能给不可复核的结论）。
 *
 * 这里锁住四条语义：
 * 1. **默认不注入**：`faultInjection` 缺省 ⇒ 行为与改造前逐位一致，`faults_injected === 0`；
 * 2. **`fail_first_per_nonce`**：同一 nonce 的第一次失败、第二次成功 ⇒
 *    客户端**开重试就能救回**（这是第 28 轮实测的核心结论，回归必须守住）；
 * 3. **`reject_all`**：显式拒答 ⇒ 客户端看到 `rejected`，**不重试**
 *    （与「重试只对 timeout/error 生效」这条口径一致）；
 * 4. **`fail_all` / `delay_all`**：每次尝试都失败 ⇒ 重试救不回来，
 *    客户端如实报 `error` / `timeout`（不许粉饰成成功）。
 *
 * 注入计数 `metrics.faults_injected` 是**服务端侧的独立取证**，
 * 与客户端侧看到的现象互相印证 —— 不能只有「客户端说失败了」这一面之词。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Corpus } from '../../core/src/index.ts';
import { queryDomain } from '../src/client.ts';
import { generateCorpus } from '../src/corpus_gen.ts';
import { createClientMetrics, summarizeMetrics } from '../src/metrics.ts';
import { RagNode } from '../src/node.ts';
import type { FaultInjection } from '../src/node.ts';
import { domainHash } from '../src/protocol.ts';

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

/** 起一个「持有者（可带故障注入）+ 纯客户端」节点对 */
async function startPair(fault?: FaultInjection): Promise<Pair> {
  const made = makeCorpus('alpha', 11);
  const holder = await RagNode.create({
    corpora: [made.corpus],
    listen: ['/ip4/127.0.0.1/tcp/0'],
    announceIntervalMs: 1_000,
    provideIntervalMs: 2_000,
    useDht: true,
    localEmbedFp: made.corpus.manifest.embed_fp,
    faultInjection: fault,
    log: () => {},
  });
  await holder.start();

  const client = await RagNode.create({
    corpora: [],
    listen: ['/ip4/127.0.0.1/tcp/0'],
    bootstrap: holder.multiaddrs,
    useDht: true,
    localEmbedFp: made.corpus.manifest.embed_fp,
    log: () => {},
  });
  await client.start();
  return { holder, client, vectors: made.topicVectors };
}

/** 等客户端拿到持有者的公告（发现完成），否则查询会因「零候选」而失败 */
async function awaitRoute(client: RagNode): Promise<void> {
  client.subscribeDomain('alpha');
  await waitFor(
    () => (client.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    20_000,
    '客户端收到持有者的公告',
  );
}

test('默认不注入故障：行为与改造前一致，且 faults_injected === 0', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair();
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  await awaitRoute(client);

  const metrics = createClientMetrics();
  const r = await queryDomain(client, 'alpha', vectors[2]!, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    metrics,
  });
  assert.equal(r.unanswered, false, `查询无人应答：${r.errors.join('；')}`);
  assert.equal(r.hits.length, 5);
  assert.equal(holder.metrics.faults_injected, 0, '未开注入 ⇒ 不该有故障计数');
});

test('fail_first_per_nonce：第一次失败后重试能救回（客户端看到成功）', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair({ mode: 'fail_first_per_nonce' });
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  await awaitRoute(client);

  const metrics = createClientMetrics();
  const r = await queryDomain(client, 'alpha', vectors[2]!, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    maxRetries: 1,
    retryBaseDelayMs: 20,
    metrics,
  });
  const s = summarizeMetrics(metrics);
  assert.equal(r.unanswered, false, `重试后仍无人应答：${r.errors.join('；')}`);
  assert.equal(r.hits.length, 5, '重试成功后应拿到完整命中');
  assert.equal(s.retries_total, 1, '应恰好重试一次');
  assert.equal(s.queries_sent, 1, '重试不重复计入 queries_sent');
  assert.equal(holder.metrics.faults_injected, 1, '服务端侧只应注入过一次故障');
  assert.equal(
    s.queries_ok + s.queries_rejected + s.queries_timeout + s.queries_error,
    s.queries_sent,
    '指标不变量：ok+rejected+timeout+error == queries_sent',
  );
});

test('reject_all：显式拒答不重试（maxRetries=2 也只问一次）', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair({ mode: 'reject_all' });
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  await awaitRoute(client);

  const metrics = createClientMetrics();
  const r = await queryDomain(client, 'alpha', vectors[2]!, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    maxRetries: 2,
    retryBaseDelayMs: 20,
    metrics,
  });
  const s = summarizeMetrics(metrics);
  assert.equal(s.queries_sent, 1, '一个候选 peer 只算一次请求');
  assert.equal(s.retries_total, 0, '显式拒答是确定答案，不该重试');
  assert.equal(s.queries_rejected, 1, '应记为 rejected');
  assert.equal(r.peers[0]!.status, 'rejected');
  assert.ok(r.errors.length >= 1, '显式拒答必须显式报错');
  assert.equal(holder.metrics.faults_injected, 1, '服务端侧只应注入过一次故障');
});

test('fail_all：每次尝试都失败，重试救不回来（必须显式报错）', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair({ mode: 'fail_all' });
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  await awaitRoute(client);

  const metrics = createClientMetrics();
  const r = await queryDomain(client, 'alpha', vectors[2]!, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
    maxRetries: 1,
    retryBaseDelayMs: 20,
    metrics,
  });
  const s = summarizeMetrics(metrics);
  assert.equal(r.unanswered, true, '全部失败必须显式标成「无人应答」');
  assert.equal(r.hits.length, 0);
  assert.ok(r.errors.length >= 1, '失败必须显式报错');
  assert.equal(s.retries_total, 1, '应重试过一次（并如实记在 retries_total）');
  assert.equal(s.queries_error, 1, '客户端侧应记为 error');
  assert.equal(holder.metrics.faults_injected, 2, '两次尝试各注入一次故障');
});

test('delay_all：服务端延迟 ⇒ 客户端超时（可重试，但不该粉饰成成功）', { timeout: 120_000 }, async (t) => {
  const { holder, client, vectors } = await startPair({ mode: 'delay_all', delayMs: 5_000 });
  t.after(async () => {
    await client.stop();
    await holder.stop();
  });
  await awaitRoute(client);

  const metrics = createClientMetrics();
  const r = await queryDomain(client, 'alpha', vectors[2]!, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 500,
    maxRetries: 0,
    metrics,
  });
  const s = summarizeMetrics(metrics);
  assert.equal(r.unanswered, true, '超时必须显式标成「无人应答」');
  assert.equal(s.queries_timeout, 1, '应记为 timeout');
  assert.equal(s.retries_total, 0, '未开重试 ⇒ 不该有重试');
  assert.ok(holder.metrics.faults_injected >= 1, '服务端侧应记录到注入的延迟故障');
});
