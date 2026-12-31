import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { chunkId, chunkerFp, embedFp, normalizeText } from '../src/contract.ts';

const vectorsPath = fileURLToPath(new URL('../../../fixtures/test-vectors.json', import.meta.url));
const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8')) as {
  cases: any[];
};

test('embed_fp 与 Python 侧一致（契约 I2）', () => {
  const cases = vectors.cases.filter((c) => c.kind === 'embed_fp');
  assert.ok(cases.length > 0, 'fixture 里应有 embed_fp 用例');
  for (const c of cases) {
    assert.equal(
      embedFp(c.input),
      c.expected_embed_fp,
      `embed_fp 不一致：${c.name}`,
    );
  }
});

test('chunker_fp 与 Python 侧一致', () => {
  const cases = vectors.cases.filter((c) => c.kind === 'chunker_fp');
  assert.ok(cases.length > 0, 'fixture 里应有 chunker_fp 用例');
  for (const c of cases) {
    assert.equal(
      chunkerFp(c.input.chunk_size, c.input.chunk_overlap),
      c.expected_chunker_fp,
      `chunker_fp 不一致：${c.name}`,
    );
  }
});

test('normalize_text 与 Python 侧逐字符一致（契约 I3）', () => {
  const cases = vectors.cases.filter((c) => c.kind === 'chunk_id');
  assert.ok(cases.length > 0, 'fixture 里应有 chunk_id 用例');
  for (const c of cases) {
    assert.equal(normalizeText(c.input.text), c.expected_normalized, `归一化不一致：${c.name}`);
  }
});

test('chunk_id 与 Python 侧一致（契约 I1）', () => {
  const cases = vectors.cases.filter((c) => c.kind === 'chunk_id');
  for (const c of cases) {
    assert.equal(
      chunkId(c.input.domain, c.input.text, c.input.embed_fp),
      c.expected_chunk_id,
      `chunk_id 不一致：${c.name}`,
    );
  }
});

test('仅空白/全半角差异的文本得到同一个 chunk_id', () => {
  for (const c of vectors.cases.filter((x) => x.kind === 'chunk_id')) {
    for (const variant of c.equivalent_variants ?? []) {
      assert.equal(
        chunkId(c.input.domain, variant.text, c.input.embed_fp),
        c.expected_chunk_id,
        `归一化后应等价：${c.name} / ${JSON.stringify(variant.text)}`,
      );
    }
  }
});

test('内部空白/大小写等差异 → 不同 chunk_id', () => {
  for (const c of vectors.cases.filter((x) => x.kind === 'chunk_id')) {
    for (const variant of c.different_variants ?? []) {
      assert.notEqual(
        chunkId(c.input.domain, variant.text, c.input.embed_fp),
        c.expected_chunk_id,
        `归一化后应不等价：${c.name} / ${JSON.stringify(variant.text)}`,
      );
    }
  }
});

test('embed_fp 不同 → chunk_id 不同（换模型不混淆）', () => {
  const fpA = embedFp({ model: 'a', version: '1', quant: 'fp32', dim: 512, norm: 'l2' });
  const fpB = embedFp({ model: 'b', version: '1', quant: 'fp32', dim: 512, norm: 'l2' });
  assert.notEqual(fpA, fpB);
  assert.notEqual(chunkId('d', '文本', fpA), chunkId('d', '文本', fpB));
});

test('domain 不同 → chunk_id 不同（跨域不串）', () => {
  const fp = embedFp({ model: 'a', version: '1', quant: 'fp32', dim: 512, norm: 'l2' });
  assert.notEqual(chunkId('domain-a', '文本', fp), chunkId('domain-b', '文本', fp));
});
