/**
 * Phase 2 / P2-1：复制（R≥2）+ 跨副本交叉比对 + 降级标记。
 *
 * 覆盖三件事：
 *   ① 纯函数 `analyzeReplicas`：分数一致性 / 集合一致性 / 未声明副本组时的降级口径；
 *   ② 端到端：两个副本节点持有**完全相同**的内容 → 命中被标记为「多副本确认」；
 *   ③ 端到端：一个副本失联 → 结果显式标记为 **degraded**（不是静默少报）；
 *   ④ 端到端：副本向量被改过（内容没改，chunk_id 仍然相同）→ 分数冲突**必须显式报错**。
 *
 * 为什么第 ④ 条重要：`chunk_id = H(domain ‖ text ‖ embed_fp)` **不含向量**，
 * 所以「文本被换掉」会被内容级校验挡住，但「向量被换掉」只能靠跨副本比对发现。
 * 这正是 R≥2 复制的价值所在。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Corpus } from '../../core/src/index.ts';
import type { ChunkRecord } from '../../core/src/types.ts';
import { queryDomain } from '../src/client.ts';
import { generateCorpus } from '../src/corpus_gen.ts';
import { RagNode } from '../src/node.ts';
import { domainHash } from '../src/protocol.ts';
import { analyzeReplicas, emptyReplicaAnalysis, isReplicaConfirmed } from '../src/replica.ts';
import type { PeerReplicaView } from '../src/replica.ts';

const DIM = 64;
const CHUNKS = 40;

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

/** 生成一个域的语料并就地构造 Corpus（不落盘，跑得快） */
function makeCorpus(
  domain: string,
  seed: number,
  opts: { chunks?: number } = {},
): { corpus: Corpus; topicVectors: number[][] } {
  const gen = generateCorpus(`mem://${domain}`, {
    domain,
    chunks: opts.chunks ?? CHUNKS,
    dim: DIM,
    seed,
    withVectors: true,
  });
  return { corpus: new Corpus(gen.manifest, gen.records), topicVectors: gen.topicVectors };
}

/**
 * 造一份「内容完全相同、但向量被换过」的副本。
 *
 * chunk_id 只由 (domain, text, embed_fp) 决定 → **不含向量**，
 * 所以扰动向量之后 chunk_id 与原文都不变，只有余弦分变了。
 * 这正是「副本的向量被改过」在协议层的样子：内容级校验照样通过，
 * 只有跨副本比对才能发现。
 */
function perturbedCorpus(corpus: Corpus, eps: number, seed: number): Corpus {
  let state = seed >>> 0;
  const rnd = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const dim = corpus.manifest.embed.dim;
  const rawDir = Array.from({ length: dim }, () => rnd() * 2 - 1);
  const dirNorm = Math.sqrt(rawDir.reduce((a, b) => a + b * b, 0));
  const dir = rawDir.map((x) => x / dirNorm);

  const records: ChunkRecord[] = corpus.records.map((record) => {
    const v = record.vector;
    if (!Array.isArray(v)) return { ...record };
    const mixed = v.map((x, j) => x + eps * dir[j]!);
    const norm = Math.sqrt(mixed.reduce((a, b) => a + b * b, 0));
    return { ...record, vector: mixed.map((x) => Number((x / norm).toFixed(6))) };
  });
  return new Corpus(corpus.manifest, records);
}

async function startNode(
  corpora: Corpus[],
  opts: {
    bootstrap?: string[];
    localEmbedFp?: string;
    replicaGroup?: string;
  } = {},
): Promise<RagNode> {
  const node = await RagNode.create({
    corpora,
    listen: ['/ip4/127.0.0.1/tcp/0'],
    bootstrap: opts.bootstrap ?? [],
    announceIntervalMs: 1_000,
    provideIntervalMs: 2_000,
    useDht: true,
    localEmbedFp: opts.localEmbedFp ?? corpora[0]?.manifest.embed_fp,
    replicaGroup: opts.replicaGroup,
    log: () => {},
  });
  await node.start();
  return node;
}

// ---------------------------------------------------------------------------
// ① 纯函数层
// ---------------------------------------------------------------------------

test('P2-1 纯函数：没有可比对的副本时返回「空」，不是「全部通过」', () => {
  const a = analyzeReplicas([]);
  assert.deepEqual(a, emptyReplicaAnalysis());
  assert.equal(a.compared_groups, 0);
  assert.equal(a.replicated_hits, 0);
  assert.equal(a.single_source_hits, 0);
  assert.equal(a.score_conflicts.length, 0);
  assert.equal(a.set_divergence.length, 0);
});

test('P2-1 纯函数：同一副本组、两份副本集合一致 ⇒ 多副本命中且被确认', () => {
  const views: PeerReplicaView[] = [
    {
      peer: 'peer-a',
      group: 's00',
      ids: ['c1', 'c2'],
      scores: new Map([
        ['c1', 0.91],
        ['c2', 0.83],
      ]),
    },
    {
      peer: 'peer-b',
      group: 's00',
      ids: ['c1', 'c2'],
      scores: new Map([
        ['c1', 0.91],
        ['c2', 0.83],
      ]),
    },
  ];
  const a = analyzeReplicas(views);
  assert.equal(a.compared_groups, 1);
  assert.equal(a.replicated_hits, 2);
  assert.equal(a.single_source_hits, 0);
  assert.equal(a.score_conflicts.length, 0, '分数一致时不得报冲突');
  assert.equal(a.set_divergence.length, 0, '集合一致时不得报分歧');
  assert.equal(a.replication['c1'], 2);
  assert.equal(isReplicaConfirmed(a, 'c1'), true);
  assert.equal(isReplicaConfirmed(a, 'c2'), true);
  assert.equal(isReplicaConfirmed(a, 'c9'), false, '没被任何副本返回的 chunk 不算确认');
});

test('P2-1 纯函数：同组副本集合不一致 ⇒ 记少报信号（missing / extra 都要能定位）', () => {
  const views: PeerReplicaView[] = [
    { peer: 'peer-a', group: 's00', ids: ['c1', 'c2'], scores: new Map([['c1', 0.9]]) },
    { peer: 'peer-b', group: 's00', ids: ['c1', 'c3'], scores: new Map([['c1', 0.9]]) },
  ];
  const a = analyzeReplicas(views);
  assert.equal(a.compared_groups, 1);
  assert.equal(a.set_divergence.length, 2, '两个成员各自的偏离都要报出来');

  const divA = a.set_divergence.find((d) => d.peer === 'peer-a');
  const divB = a.set_divergence.find((d) => d.peer === 'peer-b');
  assert.ok(divA && divB);
  assert.deepEqual(divA.missing, ['c3']);
  assert.deepEqual(divA.extra, ['c2']);
  assert.deepEqual(divB.missing, ['c2']);
  assert.deepEqual(divB.extra, ['c3']);
  assert.equal(a.score_conflicts.length, 0, '集合不同不等于分数冲突');
});

test('P2-1 纯函数：同一 chunk 分数不一致 ⇒ 记冲突，且该 chunk 不再算「已确认」', () => {
  const views: PeerReplicaView[] = [
    { peer: 'peer-a', group: 's00', ids: ['c1'], scores: new Map([['c1', 0.91]]) },
    { peer: 'peer-b', group: 's00', ids: ['c1'], scores: new Map([['c1', 0.72]]) },
  ];
  const a = analyzeReplicas(views);
  assert.equal(a.score_conflicts.length, 1);
  assert.equal(a.score_conflicts[0]!.chunk_id, 'c1');
  assert.ok(a.score_conflicts[0]!.max_delta > 0.18);
  assert.equal(isReplicaConfirmed(a, 'c1'), false, '分数冲突 ⇒ 不能算多副本确认');
});

test('P2-1 纯函数：容差内的浮点误差不算冲突；未声明副本组的 peer 不参与集合比对', () => {
  // 容差内：不该报冲突
  const near = analyzeReplicas([
    { peer: 'a', group: 'g', ids: ['c1'], scores: new Map([['c1', 0.9]]) },
    { peer: 'b', group: 'g', ids: ['c1'], scores: new Map([['c1', 0.9 + 5e-7]]) },
  ]);
  assert.equal(near.score_conflicts.length, 0, '容差内的浮点抖动被误报成冲突');

  // 未声明副本组（group=''）⇒ 不参与集合比对（内容不同，返回不同集合是正常的），
  // 但仍然参与分数比对（同一个 chunk_id 的分数必须一致）。
  const undeclared = analyzeReplicas([
    { peer: 'a', group: '', ids: ['c1', 'c2'], scores: new Map([['c1', 0.9]]) },
    { peer: 'b', group: '', ids: ['c1', 'c3'], scores: new Map([['c1', 0.5]]) },
  ]);
  assert.equal(undeclared.compared_groups, 0, '未声明副本组 ⇒ 不做集合比对');
  assert.equal(undeclared.set_divergence.length, 0, '未声明副本组 ⇒ 不得报少报');
  assert.equal(undeclared.score_conflicts.length, 1, '未声明副本组也要做分数比对');
});

// ---------------------------------------------------------------------------
// ②③④ 端到端
// ---------------------------------------------------------------------------

test('P2-1 端到端：两个副本节点持有相同内容 ⇒ 命中被标记为多副本确认', { timeout: 120_000 }, async (t) => {
  const shared = makeCorpus('shared', 33);
  const a = await startNode([shared.corpus], { replicaGroup: 'shared' });
  const b = await startNode([shared.corpus], {
    bootstrap: a.multiaddrs,
    replicaGroup: 'shared',
  });
  const client = await startNode([], {
    bootstrap: [...a.multiaddrs, ...b.multiaddrs],
    localEmbedFp: shared.corpus.manifest.embed_fp,
  });
  t.after(async () => {
    await a.stop();
    await b.stop();
    await client.stop();
  });

  client.subscribeDomain('shared');
  await waitFor(
    () => (client.routes.get(domainHash('shared'))?.size ?? 0) >= 2,
    30_000,
    '客户端收到两个副本的公告',
  );

  const result = await queryDomain(client, 'shared', shared.topicVectors[1]!, 5, {
    topicWaitMs: 3_000,
    timeoutMs: 10_000,
  });

  assert.equal(result.unanswered, false, `查询无人应答：${result.errors.join('；')}`);
  assert.equal(result.errors.length, 0, `查询有错误：${result.errors.join('；')}`);
  assert.equal(result.hits.length, 5);

  // 每条命中都被两个副本返回 ⇒ replicas=2 且被确认
  for (const hit of result.hits) {
    assert.equal(hit.replicas, 2, `命中 ${hit.chunk_id} 的副本数为 ${hit.replicas}`);
    assert.equal(hit.replica_confirmed, true, `命中 ${hit.chunk_id} 未被多副本确认`);
    assert.equal(hit.peers.length, 2);
  }

  // 跨副本比对：同组两份副本集合与分数都一致 ⇒ 没有冲突、没有分歧
  assert.equal(result.replica.compared_groups, 1);
  assert.equal(result.replica.score_conflicts.length, 0);
  assert.equal(result.replica.set_divergence.length, 0);
  assert.equal(result.replica.replicated_hits, 5);
  assert.equal(result.replica.single_source_hits, 0);

  // 两个持有者都应答 ⇒ 不算降级
  assert.equal(result.degraded, false, `不应降级：${result.warnings.join('；')}`);
});

test('P2-1 端到端：一个副本失联 ⇒ 结果显式降级（不是静默少报）', { timeout: 120_000 }, async (t) => {
  const shared = makeCorpus('shared', 44);
  const a = await startNode([shared.corpus], { replicaGroup: 'shared' });
  const b = await startNode([shared.corpus], {
    bootstrap: a.multiaddrs,
    replicaGroup: 'shared',
  });
  const client = await startNode([], {
    bootstrap: [...a.multiaddrs, ...b.multiaddrs],
    localEmbedFp: shared.corpus.manifest.embed_fp,
  });
  t.after(async () => {
    await a.stop();
    await client.stop();
    try {
      await b.stop();
    } catch {
      /* 已经停过 */
    }
  });

  client.subscribeDomain('shared');
  await waitFor(
    () => (client.routes.get(domainHash('shared'))?.size ?? 0) >= 2,
    30_000,
    '客户端收到两个副本的公告',
  );

  // 杀掉一个副本：客户端的路由表里仍有它 ⇒ 查询时它不应答 ⇒ 必须显式降级
  await b.stop();

  const result = await queryDomain(client, 'shared', shared.topicVectors[1]!, 5, {
    topicWaitMs: 3_000,
    timeoutMs: 6_000,
  });

  assert.equal(result.degraded, true, '有一个副本失联时必须标记 degraded');
  assert.ok(
    result.warnings.some((w) => w.includes('降级')),
    `warnings 里没有降级说明：${JSON.stringify(result.warnings)}`,
  );
  // 失联的 peer 必须有显式失败原因（errors 里点名它）
  assert.ok(
    result.errors.some((e) => e.includes(b.peerId)),
    `errors 里没有点名失联的 peer：${JSON.stringify(result.errors)}`,
  );
  // 仍然有可用命中（另一个副本还在）
  assert.ok(result.hits.length > 0, '一个副本失联不应把结果清空');
  // 只有一个副本应答 ⇒ 这些命中只能是单副本命中，不能算「多副本确认」
  for (const hit of result.hits) {
    assert.equal(hit.replicas, 1);
    assert.equal(hit.replica_confirmed, false);
  }
  assert.equal(result.replica.replicated_hits, 0);
});

test('P2-1 端到端：副本向量被改过 ⇒ 跨副本比对必须显式报错（内容级校验挡不住）', { timeout: 120_000 }, async (t) => {
  const shared = makeCorpus('shared', 55);
  // B 持有「同文本、异向量」的副本：chunk_id 与原文都不变，只有余弦分变了。
  const tampered = perturbedCorpus(shared.corpus, 0.15, 99);

  const a = await startNode([shared.corpus], { replicaGroup: 'shared' });
  const b = await startNode([tampered], {
    bootstrap: a.multiaddrs,
    replicaGroup: 'shared',
  });
  const client = await startNode([], {
    bootstrap: [...a.multiaddrs, ...b.multiaddrs],
    localEmbedFp: shared.corpus.manifest.embed_fp,
  });
  t.after(async () => {
    await a.stop();
    await b.stop();
    await client.stop();
  });

  client.subscribeDomain('shared');
  await waitFor(
    () => (client.routes.get(domainHash('shared'))?.size ?? 0) >= 2,
    30_000,
    '客户端收到两个副本的公告',
  );

  const result = await queryDomain(client, 'shared', shared.topicVectors[1]!, 5, {
    topicWaitMs: 3_000,
    timeoutMs: 10_000,
  });

  assert.equal(result.unanswered, false);

  // 跨副本比对必须把它抓出来，且是 **error**（显式失败，不是警告）
  assert.ok(
    result.replica.score_conflicts.length > 0,
    '向量被改过却没检出分数冲突',
  );
  assert.ok(
    result.errors.some((e) => e.includes('跨副本交叉比对失败')),
    `errors 里没有跨副本失败说明：${JSON.stringify(result.errors)}`,
  );

  // ---- fail-closed（改造后的默认口径）：检出即剔除 ----
  //
  // 本用例把**所有** chunk 的向量都扰动过 ⇒ 所有命中都是分数冲突 ⇒
  // 全部被剔除是正确行为（宁可少召回、不可错召回）。
  // 改造前（fail-open）这里断言的是「应当仍有命中」—— 那正是投毒项
  // 还能占着 top-10 的原因，已被 fail-closed 取代。
  const conflictIds = new Set(result.replica.score_conflicts.map((c) => c.chunk_id));
  for (const hit of result.hits) {
    assert.equal(hit.content_verified, true, '文本没改，内容级校验应当通过');
    assert.ok(
      !conflictIds.has(hit.chunk_id),
      `冲突命中 ${hit.chunk_id} 仍留在结果里 —— fail-closed 没有生效`,
    );
  }
  assert.ok(result.filtered.length > 0, '冲突命中必须被剔除并记进 filtered');
  assert.ok(
    result.filtered.some((f) => f.reasons.includes('score_conflict')),
    `filtered 里没有 score_conflict：${JSON.stringify(result.filtered)}`,
  );
  assert.ok(
    result.errors.some((e) => e.includes('fail-closed')),
    `errors 里没有 fail-closed 说明：${JSON.stringify(result.errors)}`,
  );
  // 结果被剔空时**绝不允许**静默：必须留下显式错误
  if (result.hits.length === 0) {
    assert.ok(
      result.errors.length > 0,
      '命中被全部剔除时必须显式报错，不能是 hits=[] 且 errors=[] 的静默空结果',
    );
  }
});
