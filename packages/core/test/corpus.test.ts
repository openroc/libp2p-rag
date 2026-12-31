import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chunkId, chunkerFp, embedFp } from '../src/contract.ts';
import { loadCorpus } from '../src/index.ts';

const EMBED = {
  model: 'test/model',
  version: '1',
  quant: 'fp32',
  dim: 4,
  norm: 'l2',
};
const FP = embedFp(EMBED);
const CHUNK_SIZE = 512;
const CHUNK_OVERLAP = 64;
const DOMAIN = 'test-domain';

interface Options {
  /** 被篡改 chunk_id 的下标 */
  tamperIndex?: number;
  /** 没有向量的 chunk 下标（部分向量化场景） */
  missingVectorIndexes?: number[];
  /** 注入未归一化向量的 chunk 下标 */
  unnormalizedVectorIndexes?: number[];
  /** 覆盖 manifest 里的声明值 */
  manifestOverride?: Record<string, unknown>;
}

const TEXTS = ['第一段：产能扩张', '第二段：订单充足', '第三段：价格稳定'];
// 语料向量必须是单位向量（embed.norm=l2）
const VECTORS = [
  [1, 0, 0, 0],
  [0.9939, 0.1104, 0, 0],
  [0, 1, 0, 0],
];

async function writeCorpus(dir: string, opts: Options = {}): Promise<void> {
  const missing = new Set(opts.missingVectorIndexes ?? []);
  const unnormalized = new Set(opts.unnormalizedVectorIndexes ?? []);
  // 显式标注 vector 可选：否则 map 出来的联合类型会让 `r.vector` 取不到
  const records: Array<{
    chunk_id: string;
    domain: string;
    embed_fp: string;
    text: string;
    source: { info_code: string };
    vector?: number[];
  }> = TEXTS.map((text, i) => {
    const base = {
      chunk_id:
        opts.tamperIndex === i ? 'c' + '0'.repeat(32) : chunkId(DOMAIN, text, FP),
      domain: DOMAIN,
      embed_fp: FP,
      text,
      source: { info_code: `r${i}` },
    };
    if (missing.has(i)) return base;
    const vector = unnormalized.has(i)
      ? VECTORS[i]!.map((v) => v * 3)
      : VECTORS[i];
    return { ...base, vector };
  });

  const vectorCount = records.filter((r) => Array.isArray(r.vector)).length;

  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify(
      {
        format: 'p2p-rag-corpus',
        format_version: 1,
        domain: DOMAIN,
        embed_fp: FP,
        embed: EMBED,
        chunk_count: records.length,
        vector_count: vectorCount,
        has_vectors: vectorCount > 0,
        chunker_fp: chunkerFp(CHUNK_SIZE, CHUNK_OVERLAP),
        chunk_size: CHUNK_SIZE,
        chunk_overlap: CHUNK_OVERLAP,
        source: { kind: 'test' },
        warnings: [],
        ...(opts.manifestOverride ?? {}),
      },
      null,
      2,
    ),
    'utf8',
  );
  await writeFile(
    join(dir, 'chunks.jsonl'),
    records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );
}

async function withCorpus(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-rag-corpus-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('快照自洽性：chunk_id 全部可重算（verify 通过）', async () => {
  await withCorpus(async (dir) => {
    await writeCorpus(dir);
    const corpus = await loadCorpus(dir);
    const report = corpus.verify();
    assert.equal(report.checked, 3);
    assert.equal(report.mismatches.length, 0);
    assert.equal(report.embedFpMismatch, 0);
    assert.equal(report.manifestMismatches.length, 0);
  });
});

test('chunk_id 被篡改时必须被检出（不得静默通过）', async () => {
  await withCorpus(async (dir) => {
    await writeCorpus(dir, { tamperIndex: 1 });
    const corpus = await loadCorpus(dir);
    const report = corpus.verify();
    assert.equal(report.mismatches.length, 1);
    assert.equal(report.mismatches[0]!.actual, 'c' + '0'.repeat(32));
  });
});

test('manifest 声明值与实际内容不一致时必须被检出', async () => {
  await withCorpus(async (dir) => {
    await writeCorpus(dir, { manifestOverride: { chunk_count: 99, vector_count: 42 } });
    const corpus = await loadCorpus(dir);
    const report = corpus.verify();
    assert.equal(report.manifestMismatches.length, 2);
    assert.match(report.manifestMismatches.join('\n'), /chunk_count/);
    assert.match(report.manifestMismatches.join('\n'), /vector_count/);
  });
});

test('top-k 按余弦相似度排序', async () => {
  await withCorpus(async (dir) => {
    await writeCorpus(dir);
    const corpus = await loadCorpus(dir);
    const hits = corpus.topK([1, 0, 0, 0], 2);
    assert.equal(hits.length, 2);
    assert.equal(hits[0]!.text, '第一段：产能扩张');
    assert.ok(hits[0]!.score >= hits[1]!.score);
  });
});

test('部分向量：只返回有向量的 chunk，且 id/文本不错位', async () => {
  await withCorpus(async (dir) => {
    // 第 0 条和第 2 条没有向量
    await writeCorpus(dir, { missingVectorIndexes: [0, 2] });
    const corpus = await loadCorpus(dir);
    assert.equal(corpus.size, 3);
    assert.equal(corpus.vectorCount, 1);
    assert.equal(corpus.hasVectors, true);

    const hits = corpus.topK([1, 0, 0, 0], 5);
    assert.equal(hits.length, 1, '只应有 1 条命中');
    assert.equal(hits[0]!.text, '第二段：订单充足');
    assert.equal(
      hits[0]!.chunk_id,
      chunkId(DOMAIN, '第二段：订单充足', FP),
      'chunk_id 必须来自正确的记录',
    );
  });
});

test('完全没有向量时显式报错，不返回空结果（契约 I6）', async () => {
  await withCorpus(async (dir) => {
    await writeCorpus(dir, { missingVectorIndexes: [0, 1, 2] });
    const corpus = await loadCorpus(dir);
    assert.equal(corpus.hasVectors, false);
    assert.throws(() => corpus.topK([1, 0, 0, 0], 3), /不含向量/);
  });
});

test('manifest 缺少切块参数时必须显式报出（不得当成通过）', async () => {
  await withCorpus(async (dir) => {
    await writeCorpus(dir, {
      manifestOverride: { chunker_fp: null, chunk_size: null, chunk_overlap: null },
    });
    const corpus = await loadCorpus(dir);
    const report = corpus.verify();
    assert.equal(report.manifestMismatches.length, 1);
    assert.match(report.manifestMismatches.join('\n'), /chunker_fp/);
  });
});

test('语料向量未按 L2 归一化时必须在加载阶段报错', async () => {
  await withCorpus(async (dir) => {
    await writeCorpus(dir, { unnormalizedVectorIndexes: [1] });
    await assert.rejects(() => loadCorpus(dir), /未按 L2 归一化/);
  });
});

test('查询向量未归一化时按余弦归一化（排序不变、分数为真正的余弦）', async () => {
  await withCorpus(async (dir) => {
    await writeCorpus(dir);
    const corpus = await loadCorpus(dir);
    const hits = corpus.topK([10, 0, 0, 0], 3);
    assert.equal(hits[0]!.text, '第一段：产能扩张');
    assert.ok(
      Math.abs(hits[0]!.score - 1) < 1e-6,
      `单位向量对自身的余弦应为 1，实际 ${hits[0]!.score}`,
    );
    for (const hit of hits) {
      assert.ok(hit.score <= 1 + 1e-6, `余弦不应大于 1：${hit.score}`);
    }
  });
});

test('零向量 / 非有限数查询必须显式报错', async () => {
  await withCorpus(async (dir) => {
    await writeCorpus(dir);
    const corpus = await loadCorpus(dir);
    assert.throws(() => corpus.topK([0, 0, 0, 0], 1), /模长为 0/);
    assert.throws(() => corpus.topK([1, 0, NaN, 0], 1), /不是有限数/);
  });
});

test('查询向量维度不匹配时显式报错，不返回空结果（契约 I6）', async () => {
  await withCorpus(async (dir) => {
    await writeCorpus(dir);
    const corpus = await loadCorpus(dir);
    assert.throws(() => corpus.topK([1, 0], 1), /维度不匹配/);
  });
});

test('快照缺文件时读失败必须带上下文地报出来（不得当成空语料）', async () => {
  await withCorpus(async (dir) => {
    // manifest 存在但 chunks.jsonl 缺失 → 必须显式报错
    await writeCorpus(dir);
    await rm(join(dir, 'chunks.jsonl'), { force: true });
    await assert.rejects(() => loadCorpus(dir), /读取语料快照失败/);

    // manifest 缺失 → 同样带上下文
    await writeCorpus(dir);
    await rm(join(dir, 'manifest.json'), { force: true });
    await assert.rejects(() => loadCorpus(dir), /读取语料快照失败/);
  });
});

test('快照内容被截断/损坏时读失败必须显式报错（不得返回少了几条的语料）', async () => {
  await withCorpus(async (dir) => {
    await writeCorpus(dir);
    // 第 2 行不是合法 JSON → 必须指出行号
    const lines = (await readFile(join(dir, 'chunks.jsonl'), 'utf8')).split('\n');
    lines[1] = '{ 这不是合法 JSON';
    await writeFile(join(dir, 'chunks.jsonl'), lines.join('\n'), 'utf8');
    await assert.rejects(() => loadCorpus(dir), /第 2 行不是合法 JSON/);
  });
});
