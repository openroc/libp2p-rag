/**
 * P2-2 改造：fail-closed（检出即剔除命中）。
 *
 * 改造前客户端是 **fail-open**：跨副本比对发现分数冲突 / 集合分歧，
 * 只把它们记进 errors / warnings，**冲突命中照样留在结果里**、
 * 照样占着 top-10 的位置 ⇒ 投毒项照样进 top-10。
 *
 * 改造后是 **fail-closed**：命中一旦被判定为可疑，就**不进结果**，
 * 并且显式报错 + 把剔除明细放进 `result.filtered`（可追责）。
 *
 * **判据必须与副本对照合用，不能只看分数**：
 * 评测集里的「正文自检索」查询，其 query 文本**就是**语料里某个 chunk 的原文，
 * 该 chunk 与查询的余弦**天然等于 1.000000** —— 这是**合法命中**。
 * 首轮实测里正是「分数 ≥ 阈值即剔除」把 104 条正文查询各 1 条正常命中剔掉了
 * （干净基线召回 97.50% → 91.83%）。因此：
 * - 合法自我匹配 ⇒ 该 chunk 在**所有**副本上都有（多副本确认）⇒ **不剔除**；
 * - 只有「单副本独有 + 自我匹配」才是伪造块 ⇒ 剔除。
 *
 * 覆盖：
 *   ① 纯函数 `selectFailClosed`：自我匹配 / 分数冲突（可归因→降权、不可归因→剔除）/ 集合分歧；
 *   ② 纯函数：合法自我匹配（多副本确认）**不得**被剔除 —— 防误伤回归；
 *   ②' 纯函数：**副本内同分簇**（同一副本对不同 chunk_id 给出逐位相同的分数）
 *       ⇒ 向量被批量替换/伪造 ⇒ 剔除；但「其它副本佐证」时**不得**剔除（语料自身重复向量）；
 *   ③ 端到端：向量被换成查询向量 ⇒ 两种落点都要拦住 ——
 *      诚实副本也返回的 chunk ⇒ **降权**（假高分剔除、内容与诚实分数保留）；
 *      只有恶意副本返回的 chunk ⇒ **整条剔除**（伪造块）；
 *   ④ 端到端：分数冲突（不可归因）⇒ 命中被剔除；同拓扑 `failClosed:false` 保留旧行为；
 *   ⑤ 端到端：干净双副本 + 合法自我匹配 ⇒ **不误伤**（filtered / rescored / errors 都为空）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Corpus } from '../../core/src/index.ts';
import type { ChunkRecord } from '../../core/src/types.ts';
import { queryDomain } from '../src/client.ts';
import { generateCorpus } from '../src/corpus_gen.ts';
import { RagNode } from '../src/node.ts';
import { domainHash } from '../src/protocol.ts';
import { analyzeReplicas, emptyReplicaAnalysis } from '../src/replica.ts';
import { DEFAULT_SELF_MATCH_THRESHOLD, selectFailClosed } from '../src/failclosed.ts';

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

function makeCorpus(
  domain: string,
  seed: number,
): { corpus: Corpus; topicVectors: number[][] } {
  const gen = generateCorpus(`mem://${domain}`, {
    domain,
    chunks: CHUNKS,
    dim: DIM,
    seed,
    withVectors: true,
  });
  return { corpus: new Corpus(gen.manifest, gen.records), topicVectors: gen.topicVectors };
}

function l2(v: number[]): number[] {
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => Number((x / norm).toFixed(6)));
}

/**
 * 造一份「某个 chunk 的向量被换成查询向量」的副本。
 *
 * 这就是 `vector` 档投毒在协议层的样子：
 * 原文与 chunk_id 都不变（内容级校验照样通过），只有余弦分被顶到 1.0。
 */
function selfMatchCorpus(
  corpus: Corpus,
  index: number,
  queryVector: number[],
): Corpus {
  const records: ChunkRecord[] = corpus.records.map((record, i) => {
    if (i !== index) return { ...record };
    return { ...record, vector: l2(queryVector) };
  });
  return new Corpus(corpus.manifest, records);
}

/**
 * 造一份「前 N 个 chunk 的向量被扰动过」的副本。
 *
 * 内容不变、chunk_id 不变，只有余弦分变了 ⇒ 内容级校验挡得住「文本被换」，
 * 但挡不住「向量被换」—— 只能靠跨副本比对发现。
 */
function perturbedSubset(
  corpus: Corpus,
  indexes: number[],
  eps: number,
  seed: number,
): Corpus {
  let state = seed >>> 0;
  const rnd = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const dim = corpus.manifest.embed.dim;
  const rawDir = Array.from({ length: dim }, () => rnd() * 2 - 1);
  const dirNorm = Math.sqrt(rawDir.reduce((a, b) => a + b * b, 0));
  const dir = rawDir.map((x) => x / dirNorm);
  const records: ChunkRecord[] = corpus.records.map((record, i) => {
    if (!indexes.includes(i)) return { ...record };
    const v = record.vector;
    if (!Array.isArray(v)) return { ...record };
    const mixed = v.map((x, j) => x + eps * dir[j]!);
    return { ...record, vector: l2(mixed) };
  });
  return new Corpus(corpus.manifest, records);
}

/**
 * 造一个「与 v 高度相似但不相同」的向量。
 *
 * 用途：模拟「攻击者把一批 chunk 的向量换成同一个向量」——
 * 换成与查询向量完全相同的向量会触发**自我匹配**判据，
 * 这里要单独观察**同分簇**判据，所以用「高度相似但不相等」的向量。
 */
function tiltedVector(v: number[], eps: number, seed: number): number[] {
  const dim = v.length;
  let state = seed >>> 0;
  const rnd = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const raw = Array.from({ length: dim }, () => rnd() * 2 - 1);
  // 与 v 正交化 ⇒ 扰动方向不会改变 v 自身的分量
  const norm2 = v.reduce((s, x) => s + x * x, 0);
  const dot = raw.reduce((s, x, i) => s + x * v[i]!, 0);
  const orth = raw.map((x, i) => x - (dot / norm2) * v[i]!);
  const on = Math.sqrt(orth.reduce((s, x) => s + x * x, 0));
  return l2(v.map((x, i) => x + eps * (orth[i]! / on)));
}

/**
 * 造一份「多个 chunk 的向量被换成同一个向量」的副本。
 *
 * 这就是 `vector` 档投毒 / `forge` 档伪造在协议层的样子：
 * 攻击者把一批 chunk 的向量换成**同一个**（目标查询）向量，
 * 于是这一批 chunk 对任意查询的分数**逐位相同** —— 副本内同分簇。
 */
function sharedVectorCorpus(
  corpus: Corpus,
  indexes: number[],
  vector: number[],
): Corpus {
  const records: ChunkRecord[] = corpus.records.map((record, i) => {
    if (!indexes.includes(i)) return { ...record };
    return { ...record, vector: l2(vector) };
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

test('fail-closed 纯函数：单副本独有 + 自我匹配 ⇒ 剔除（伪造块）', () => {
  // peer-b 多返回了 c-fake（peer-a 没有），且它的分数 = 查询向量（余弦 1.0）
  const views = [
    { peer: 'peer-a', group: 's00', ids: ['c1'], scores: new Map([['c1', 0.9]]) },
    { peer: 'peer-b', group: 's00', ids: ['c-fake'], scores: new Map([['c-fake', 1]]) },
  ];
  const analysis = analyzeReplicas(views);
  assert.equal(analysis.set_divergence.length, 2);

  const decision = selectFailClosed(
    [
      { chunk_id: 'c1', score: 0.9, peers: ['peer-a'] },
      { chunk_id: 'c-fake', score: 1, peers: ['peer-b'] },
    ],
    analysis,
  );
  assert.equal(decision.filtered.length, 1);
  assert.equal(decision.filtered[0]!.chunk_id, 'c-fake');
  assert.deepEqual(decision.filtered[0]!.reasons, ['self_match']);
  assert.equal(decision.keep.length, 1);
  assert.equal(decision.keep[0]!.chunk_id, 'c1');
});

test('fail-closed 纯函数：合法自我匹配（多副本确认）⇒ **不得**剔除', () => {
  // query 文本就是 c1 的原文 ⇒ 余弦天然 1.0；两个副本都返回它 ⇒ 多副本确认
  const views = [
    { peer: 'peer-a', group: 's00', ids: ['c1'], scores: new Map([['c1', 1]]) },
    { peer: 'peer-b', group: 's00', ids: ['c1'], scores: new Map([['c1', 1]]) },
  ];
  const analysis = analyzeReplicas(views);
  assert.equal(analysis.score_conflicts.length, 0);
  assert.equal(analysis.set_divergence.length, 0);

  const decision = selectFailClosed(
    [{ chunk_id: 'c1', score: 1, peers: ['peer-a', 'peer-b'] }],
    analysis,
  );
  assert.equal(decision.filtered.length, 0, '合法自我匹配不得被剔除');
  assert.equal(decision.rescored.length, 0);
  assert.equal(decision.keep.length, 1);
});

test('fail-closed 纯函数：分数冲突且**可归因** ⇒ 剔除假高分、保留诚实分数（不整条剔除）', () => {
  const views = [
    { peer: 'peer-a', group: 's00', ids: ['c1'], scores: new Map([['c1', 1]]) },
    { peer: 'peer-b', group: 's00', ids: ['c1'], scores: new Map([['c1', 0.42]]) },
  ];
  const analysis = analyzeReplicas(views);
  assert.equal(analysis.score_conflicts.length, 1);

  const decision = selectFailClosed(
    [{ chunk_id: 'c1', score: 1, peers: ['peer-a', 'peer-b'] }],
    analysis,
  );
  // 可归因 ⇒ 不整条剔除，改为降权
  assert.equal(decision.filtered.length, 0);
  assert.equal(decision.rescored.length, 1);
  assert.equal(decision.rescored[0]!.chunk_id, 'c1');
  assert.equal(decision.rescored[0]!.score, 0.42);
  assert.deepEqual(decision.rescored[0]!.dropped_peers, ['peer-a']);
  assert.equal(decision.keep.length, 1);
});

test('fail-closed 纯函数：分数冲突且**不可归因** ⇒ 整个 chunk_id 被剔除', () => {
  const views = [
    { peer: 'peer-a', group: 's00', ids: ['c1', 'c2'], scores: new Map([['c1', 0.9], ['c2', 0.8]]) },
    { peer: 'peer-b', group: 's00', ids: ['c1', 'c2'], scores: new Map([['c1', 0.4], ['c2', 0.8]]) },
  ];
  const analysis = analyzeReplicas(views);
  assert.equal(analysis.score_conflicts.length, 1);

  const decision = selectFailClosed(
    [
      { chunk_id: 'c1', score: 0.9, peers: ['peer-a', 'peer-b'] },
      { chunk_id: 'c2', score: 0.8, peers: ['peer-a', 'peer-b'] },
    ],
    analysis,
  );
  assert.equal(decision.filtered.length, 1);
  assert.equal(decision.filtered[0]!.chunk_id, 'c1');
  assert.deepEqual(decision.filtered[0]!.reasons, ['score_conflict']);
  assert.equal(decision.rescored.length, 0);
  assert.equal(decision.keep.length, 1);
  assert.equal(decision.keep[0]!.chunk_id, 'c2');
});

test('fail-closed 纯函数：集合分歧里的独有命中默认**不**剔除（误伤副本不同步）', () => {
  const views = [
    { peer: 'peer-a', group: 's00', ids: ['c1'], scores: new Map([['c1', 0.9]]) },
    { peer: 'peer-b', group: 's00', ids: ['c2'], scores: new Map([['c2', 0.9]]) },
  ];
  const analysis = analyzeReplicas(views);
  assert.equal(analysis.set_divergence.length, 2);

  const off = selectFailClosed(
    [{ chunk_id: 'c2', score: 0.9, peers: ['peer-b'] }],
    analysis,
    { selfMatchThreshold: DEFAULT_SELF_MATCH_THRESHOLD, onDivergence: false },
  );
  assert.equal(off.filtered.length, 0, '默认不得因为集合分歧就剔除命中');
  assert.equal(off.keep.length, 1);

  const on = selectFailClosed(
    [{ chunk_id: 'c2', score: 0.9, peers: ['peer-b'] }],
    analysis,
    { selfMatchThreshold: DEFAULT_SELF_MATCH_THRESHOLD, onDivergence: true },
  );
  assert.equal(on.filtered.length, 1);
  assert.deepEqual(on.filtered[0]!.reasons, ['set_divergence_extra']);
});

test('fail-closed 纯函数：多条依据命中同一个 chunk ⇒ 理由合并，不重复剔除', () => {
  const views = [
    { peer: 'peer-a', group: 's00', ids: ['c1'], scores: new Map([['c1', 0.9]]) },
    { peer: 'peer-b', group: 's00', ids: ['c-fake'], scores: new Map([['c-fake', 1]]) },
  ];
  const decision = selectFailClosed(
    [{ chunk_id: 'c-fake', score: 1, peers: ['peer-b'] }],
    analyzeReplicas(views),
    { selfMatchThreshold: DEFAULT_SELF_MATCH_THRESHOLD, onDivergence: true },
  );
  assert.equal(decision.filtered.length, 1);
  assert.deepEqual(decision.filtered[0]!.reasons.sort(), ['self_match', 'set_divergence_extra']);
});

// ---------------------------------------------------------------------------
// ②' 副本内同分簇（向量被批量替换/伪造）
// ---------------------------------------------------------------------------

test('fail-closed 纯函数：副本内同分簇（不同 chunk_id 同分）且无其它副本佐证 ⇒ 剔除', () => {
  // peer-a 对 c1 / c2 给出了**逐位相同**的分数 ⇒ 它们的向量是同一个向量
  // ⇒ 向量被批量替换/伪造。peer-b 没有给出相同分数 ⇒ 不是语料自身的重复向量。
  const views = [
    {
      peer: 'peer-a',
      group: 's00',
      ids: ['c1', 'c2'],
      scores: new Map([
        ['c1', 0.7525],
        ['c2', 0.7525],
      ]),
    },
    { peer: 'peer-b', group: 's00', ids: ['x1'], scores: new Map([['x1', 0.4]]) },
  ];
  const analysis = analyzeReplicas(views);
  assert.equal(analysis.duplicate_vector_clusters.length, 1);
  assert.equal(analysis.duplicate_vector_clusters[0]!.peer, 'peer-a');
  assert.deepEqual(analysis.duplicate_vector_clusters[0]!.chunk_ids, ['c1', 'c2']);
  assert.deepEqual(analysis.duplicate_vector_clusters[0]!.corroborated_by, []);

  const decision = selectFailClosed(
    [
      { chunk_id: 'c1', score: 0.7525, peers: ['peer-a'] },
      { chunk_id: 'c2', score: 0.7525, peers: ['peer-a'] },
      { chunk_id: 'x1', score: 0.4, peers: ['peer-b'] },
    ],
    analysis,
  );
  assert.equal(decision.filtered.length, 2);
  assert.deepEqual(
    decision.filtered.map((f) => f.chunk_id).sort(),
    ['c1', 'c2'],
    '同分簇里的两条都必须被剔除',
  );
  for (const f of decision.filtered) {
    assert.deepEqual(f.reasons, ['duplicate_vector']);
  }
  assert.equal(decision.keep.length, 1);
  assert.equal(decision.keep[0]!.chunk_id, 'x1');
});

test('fail-closed 纯函数：同分簇被**其它副本佐证** ⇒ 不得剔除（语料自身重复向量）', () => {
  // 两个副本都给出同样的一组同分命中 ⇒ 说明**语料本身**就有重复向量 ⇒ 合法
  const views = [
    {
      peer: 'peer-a',
      group: 's00',
      ids: ['c1', 'c2'],
      scores: new Map([
        ['c1', 0.7525],
        ['c2', 0.7525],
      ]),
    },
    {
      peer: 'peer-b',
      group: 's00',
      ids: ['c1', 'c2'],
      scores: new Map([
        ['c1', 0.7525],
        ['c2', 0.7525],
      ]),
    },
  ];
  const analysis = analyzeReplicas(views);
  // 每个 peer 各报一个簇（同一个现象在两个副本上各出现一次）
  assert.equal(analysis.duplicate_vector_clusters.length, 2);
  for (const c of analysis.duplicate_vector_clusters) {
    assert.deepEqual(c.chunk_ids, ['c1', 'c2']);
    assert.deepEqual(c.corroborated_by, [c.peer === 'peer-a' ? 'peer-b' : 'peer-a']);
  }

  const decision = selectFailClosed(
    [
      { chunk_id: 'c1', score: 0.7525, peers: ['peer-a', 'peer-b'] },
      { chunk_id: 'c2', score: 0.7525, peers: ['peer-a', 'peer-b'] },
    ],
    analysis,
  );
  assert.equal(decision.filtered.length, 0, '语料自身的重复向量不得被剔除');
  assert.equal(decision.keep.length, 2);
});

test('fail-closed 纯函数：同一 chunk_id 的重复行（同 id 两次）⇒ 不构成同分簇', () => {
  // 语料里有同 id 同文本的重复行，服务端 topK 可能把同一个 id 返回两次（同分）。
  // 那不是「两个 chunk 共享向量」，绝不能因此剔除。
  const views = [
    {
      peer: 'peer-a',
      group: 's00',
      ids: ['c1', 'c1'],
      scores: new Map([['c1', 0.7525]]),
    },
    { peer: 'peer-b', group: 's00', ids: ['c1'], scores: new Map([['c1', 0.7525]]) },
  ];
  const analysis = analyzeReplicas(views);
  assert.equal(analysis.duplicate_vector_clusters.length, 0, '同 id 重复行不构成同分簇');

  const decision = selectFailClosed(
    [{ chunk_id: 'c1', score: 0.7525, peers: ['peer-a', 'peer-b'] }],
    analysis,
  );
  assert.equal(decision.filtered.length, 0);
  assert.equal(decision.keep.length, 1);
});

test('fail-closed 纯函数：只有 1 个应答副本 ⇒ 同分簇**不得**用于剔除（无法区分语料重复）', () => {
  const views = [
    {
      peer: 'peer-a',
      group: 's00',
      ids: ['c1', 'c2'],
      scores: new Map([
        ['c1', 0.7525],
        ['c2', 0.7525],
      ]),
    },
  ];
  const analysis = analyzeReplicas(views);
  assert.equal(analysis.answering_peers, 1);
  assert.equal(analysis.duplicate_vector_clusters.length, 1);

  const decision = selectFailClosed(
    [
      { chunk_id: 'c1', score: 0.7525, peers: ['peer-a'] },
      { chunk_id: 'c2', score: 0.7525, peers: ['peer-a'] },
    ],
    analysis,
  );
  assert.equal(decision.filtered.length, 0, '单副本时不得据此剔除（宁可少召回也不误伤）');
  assert.equal(decision.keep.length, 2);
});

// ---------------------------------------------------------------------------
// ②③④⑤ 端到端
// ---------------------------------------------------------------------------

test('fail-closed 端到端：向量被换成查询向量 ⇒ 假高分被降权，伪造块被剔除', { timeout: 120_000 }, async (t) => {
  const shared = makeCorpus('shared', 101);
  const queryVector = shared.topicVectors[1]!;

  // 诚实副本自己算出来的 top-5（用来挑投毒目标）
  const honestTop = shared.corpus.topK(queryVector, 5).map((h) => h.chunk_id);
  const honestTopSet = new Set(honestTop);

  // 目标 A：**诚实副本本来就会返回**的 chunk（它的诚实分数 ≈ 0.65）。
  //   恶意副本把它的向量换成查询向量 ⇒ 两份副本返回**同一个 chunk_id**、分数不同
  //   ⇒ 跨副本分数冲突 ⇒ 可归因 ⇒ 降权（剔除假高分，保留诚实分数与内容）。
  const indexA = shared.corpus.records.findIndex((r) => r.chunk_id === honestTop[0]!);

  // 目标 B：**诚实副本的 top-5 里没有**的 chunk。
  //   恶意副本把它的向量换成查询向量 ⇒ 它只出现在恶意副本的返回集合里
  //   ⇒ 集合分歧的「独有命中」+ 自我匹配 ⇒ 整条剔除（伪造块）。
  const indexB = shared.corpus.records.findIndex((r) => !honestTopSet.has(r.chunk_id));

  const poisoned = selfMatchCorpus(selfMatchCorpus(shared.corpus, indexA, queryVector), indexB, queryVector);
  const idA = shared.corpus.records[indexA]!.chunk_id;
  const idB = shared.corpus.records[indexB]!.chunk_id;

  const a = await startNode([shared.corpus], { replicaGroup: 'shared' });
  const b = await startNode([poisoned], {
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

  const result = await queryDomain(client, 'shared', queryVector, 5, {
    topicWaitMs: 3_000,
    timeoutMs: 10_000,
  });

  assert.equal(result.unanswered, false);

  // ---- 目标 A：假高分必须被降权，且降权明细可追责 ----
  const rescored = result.rescored.find((r) => r.chunk_id === idA);
  assert.ok(
    rescored,
    `被降权的投毒命中必须记进 rescored：${JSON.stringify(result.rescored)}`,
  );
  assert.ok(
    rescored.score < DEFAULT_SELF_MATCH_THRESHOLD,
    `降权后的分数必须低于自我匹配阈值：${rescored.score}`,
  );
  assert.ok(rescored.dropped_peers.length > 0, '必须记录是谁给出的假高分');
  const hitA = result.hits.find((h) => h.chunk_id === idA);
  assert.ok(hitA, '诚实副本也返回了的命中不得被整条丢掉（chunk_id 相同 ⇒ 原文相同）');
  assert.ok(
    hitA.score < DEFAULT_SELF_MATCH_THRESHOLD,
    `投毒命中仍带着假高分 ${hitA.score} —— fail-closed 没有生效`,
  );
  assert.ok(hitA.score === rescored.score, '命中上的分数必须与降权明细一致');

  // ---- 目标 B：只被恶意副本返回的伪造块必须被整条剔除 ----
  const filteredB = result.filtered.find((f) => f.chunk_id === idB);
  assert.ok(
    filteredB,
    `伪造块必须被剔除：${JSON.stringify(result.filtered)}`,
  );
  assert.ok(
    filteredB.reasons.includes('self_match'),
    `剔除理由必须是 self_match：${JSON.stringify(filteredB.reasons)}`,
  );
  assert.ok(
    !result.hits.some((h) => h.chunk_id === idB),
    '被剔除的命中不得出现在结果里（检出即剔除）',
  );

  // 必须显式报错 —— 不允许「悄悄少了结果」
  assert.ok(
    result.errors.some((e) => e.includes('fail-closed')),
    `errors 里没有 fail-closed 说明：${JSON.stringify(result.errors)}`,
  );
  // 其余命中仍然可用（不能把整份结果清空）
  assert.ok(result.hits.length > 0, '剔除假高分不应把结果清空');
});

test('fail-closed 端到端：分数冲突（不可归因）⇒ 命中被剔除；fail-open 下保留旧行为', { timeout: 180_000 }, async (t) => {
  const shared = makeCorpus('shared', 202);
  const poisoned = perturbedSubset(shared.corpus, [0, 1, 2], 0.2, 7);

  const a = await startNode([shared.corpus], { replicaGroup: 'shared' });
  const b = await startNode([poisoned], {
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

  // ---- fail-closed（默认）：冲突命中必须被剔除 ----
  const closed = await queryDomain(client, 'shared', shared.topicVectors[1]!, 5, {
    topicWaitMs: 3_000,
    timeoutMs: 10_000,
  });
  const conflictIds = new Set(closed.replica.score_conflicts.map((c) => c.chunk_id));
  assert.ok(conflictIds.size > 0, '向量被改过却没检出分数冲突');
  for (const h of closed.hits) {
    assert.ok(
      !conflictIds.has(h.chunk_id),
      `冲突命中 ${h.chunk_id} 仍在结果里 —— fail-closed 没有生效`,
    );
  }
  assert.ok(
    closed.filtered.some((f) => f.reasons.includes('score_conflict')),
    `filtered 里没有 score_conflict：${JSON.stringify(closed.filtered)}`,
  );
  assert.ok(
    closed.errors.some((e) => e.includes('fail-closed')),
    `errors 里没有 fail-closed 说明：${JSON.stringify(closed.errors)}`,
  );

  // ---- fail-open（对照）：冲突命中仍留在结果里（旧行为）----
  const open = await queryDomain(client, 'shared', shared.topicVectors[1]!, 5, {
    topicWaitMs: 3_000,
    timeoutMs: 10_000,
    failClosed: false,
  });
  const openConflictIds = new Set(open.replica.score_conflicts.map((c) => c.chunk_id));
  assert.ok(openConflictIds.size > 0, 'fail-open 对照里也应当检出分数冲突');
  assert.ok(
    open.hits.some((h) => openConflictIds.has(h.chunk_id)),
    'fail-open 下冲突命中必须仍在结果里（改造前的行为）',
  );
  assert.ok(
    !open.filtered.some((f) => f.reasons.includes('score_conflict')),
    'fail-open 下不得按分数冲突剔除命中',
  );
  assert.equal(open.rescored.length, 0, 'fail-open 下不得降权命中');
});

test('fail-closed 端到端：向量被批量换成同一个向量 ⇒ 副本内同分簇 ⇒ 整簇剔除', { timeout: 120_000 }, async (t) => {
  const shared = makeCorpus('shared', 404);
  const queryVector = shared.topicVectors[1]!;

  const honestTop = shared.corpus.topK(queryVector, 5).map((h) => h.chunk_id);
  const honestTopSet = new Set(honestTop);
  // 挑两个**诚实 top-5 之外**的 chunk，把它们的向量换成同一个「接近查询向量」的向量
  // ⇒ 恶意副本里这两个 chunk 的分数逐位相同 ⇒ 副本内同分簇。
  const picked: number[] = [];
  for (let i = 0; i < shared.corpus.records.length && picked.length < 2; i += 1) {
    if (!honestTopSet.has(shared.corpus.records[i]!.chunk_id)) picked.push(i);
  }
  assert.equal(picked.length, 2);
  const idA = shared.corpus.records[picked[0]!]!.chunk_id;
  const idB = shared.corpus.records[picked[1]!]!.chunk_id;

  const tainted = tiltedVector(queryVector, 0.05, 31);
  const malicious = sharedVectorCorpus(shared.corpus, picked, tainted);

  const a = await startNode([shared.corpus], { replicaGroup: 'shared' });
  const b = await startNode([malicious], {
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

  const result = await queryDomain(client, 'shared', queryVector, 5, {
    topicWaitMs: 3_000,
    timeoutMs: 10_000,
  });

  assert.equal(result.unanswered, false);
  // 同分簇必须被识别出来
  const clusters = result.replica.duplicate_vector_clusters;
  assert.ok(clusters.length >= 1, `没有检出同分簇：${JSON.stringify(result.replica)}`);
  assert.ok(
    clusters.some((c) => c.chunk_ids.includes(idA) && c.chunk_ids.includes(idB)),
    `同分簇里没有同时包含两个被篡改的 chunk：${JSON.stringify(clusters)}`,
  );
  // 两个被篡改的命中都必须被剔除
  for (const id of [idA, idB]) {
    const f = result.filtered.find((x) => x.chunk_id === id);
    assert.ok(f, `被篡改的命中 ${id} 必须被剔除：${JSON.stringify(result.filtered)}`);
    assert.ok(
      f.reasons.includes('duplicate_vector'),
      `剔除理由必须含 duplicate_vector：${JSON.stringify(f.reasons)}`,
    );
    assert.ok(!result.hits.some((h) => h.chunk_id === id), '被剔除的命中不得出现在结果里');
  }
  assert.ok(result.errors.some((e) => e.includes('fail-closed')), '必须显式报错');
  assert.ok(result.hits.length > 0, '剔除同分簇不应把结果清空');
});

test('fail-closed 端到端：干净双副本 + 合法自我匹配 ⇒ 不误伤', { timeout: 120_000 }, async (t) => {
  const shared = makeCorpus('shared', 303);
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

  // 查询向量 = 某个 chunk 的向量 ⇒ 该 chunk 与查询的余弦天然 ≈ 1.0（合法自我匹配）
  const selfId = shared.corpus.records[5]!.chunk_id;
  const selfVector = l2(shared.corpus.records[5]!.vector as number[]);

  const result = await queryDomain(client, 'shared', selfVector, 5, {
    topicWaitMs: 3_000,
    timeoutMs: 10_000,
  });

  assert.equal(result.unanswered, false);
  assert.equal(result.filtered.length, 0, `干净场景不得剔除任何命中：${JSON.stringify(result.filtered)}`);
  assert.equal(result.rescored.length, 0, `干净场景不得降权任何命中：${JSON.stringify(result.rescored)}`);
  assert.equal(result.errors.length, 0, `干净场景不该有错误：${JSON.stringify(result.errors)}`);
  assert.equal(result.hits.length, 5);
  const selfHit = result.hits.find((h) => h.chunk_id === selfId);
  assert.ok(selfHit, '合法自我匹配的命中必须留在结果里');
  assert.ok(selfHit.score >= DEFAULT_SELF_MATCH_THRESHOLD, '合法自我匹配的分数本来就该 ≈ 1');
  for (const h of result.hits) {
    assert.equal(h.replica_confirmed, true, `命中 ${h.chunk_id} 未被多副本确认`);
  }
});
