import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { chunkText } from '../src/chunking.ts';

const fixturesDir = new URL('../../../fixtures/', import.meta.url);

const parity = JSON.parse(
  readFileSync(new URL('chunk-parity.json', fixturesDir), 'utf8'),
) as {
  chunk_size: number;
  chunk_overlap: number;
  samples: { name: string; text: string; expected_chunks: { text: string; length: number }[] }[];
};

const fuzz = JSON.parse(
  readFileSync(new URL('chunk-fuzz.json', fixturesDir), 'utf8'),
) as {
  chunk_size: number;
  chunk_overlap: number;
  seed: number;
  cases: { name: string; text: string; expected_chunks: { text: string; length: number }[] }[];
};

function assertParity(
  sample: { name: string; text: string; expected_chunks: { text: string; length: number }[] },
  size: number,
  overlap: number,
): void {
  const actual = chunkText(sample.text, size, overlap);
  assert.equal(
    actual.length,
    sample.expected_chunks.length,
    `chunk 数量不一致：${sample.name}（实际 ${actual.length}，期望 ${sample.expected_chunks.length}）`,
  );
  for (let i = 0; i < actual.length; i += 1) {
    assert.equal(
      actual[i]!.text,
      sample.expected_chunks[i]!.text,
      `chunk ${i} 文本不一致：${sample.name}`,
    );
    assert.equal(
      actual[i]!.length,
      sample.expected_chunks[i]!.length,
      `chunk ${i} 长度不一致：${sample.name}`,
    );
  }
}

test('切块结果与 yanbao-mcp 真实切块器逐块一致（契约 I4）', () => {
  for (const sample of parity.samples) {
    assertParity(sample, parity.chunk_size, parity.chunk_overlap);
  }
});

test('随机化差分：100 组随机语料与 yanbao 真实切块器逐块一致', () => {
  assert.ok(fuzz.cases.length > 0, 'fuzz fixture 不应为空');
  for (const sample of fuzz.cases) {
    assertParity(sample, fuzz.chunk_size, fuzz.chunk_overlap);
  }
});

test('每个 chunk 的码点数不超过上限（契约 I5）', () => {
  for (const sample of parity.samples) {
    for (const chunk of chunkText(sample.text, parity.chunk_size, parity.chunk_overlap)) {
      assert.ok(
        chunk.length <= parity.chunk_size,
        `chunk 超出长度上限：${sample.name} (${chunk.length})`,
      );
    }
  }
  for (const sample of fuzz.cases) {
    for (const chunk of chunkText(sample.text, fuzz.chunk_size, fuzz.chunk_overlap)) {
      assert.ok(
        chunk.length <= fuzz.chunk_size,
        `chunk 超出长度上限：${sample.name} (${chunk.length})`,
      );
    }
  }
});

test('切块参数以 fixture 为准（两侧都必须用 fixture 里的值，而不是各自的默认值）', () => {
  // 不与 DEFAULT_CHUNK_SIZE 硬比较：yanbao 的 .env 可以改 CHUNK_SIZE，
  // 那种情况下 fixture 里的值才是正确的，断言默认值反而会误报失败。
  assert.ok(parity.chunk_size > 0 && parity.chunk_overlap > 0);
  assert.equal(parity.chunk_size, fuzz.chunk_size);
  assert.equal(parity.chunk_overlap, fuzz.chunk_overlap);
});

test('码点语义：emoji 记作 1 个码点而不是 2 个 UTF-16 码元', () => {
  const chunks = chunkText('📈📈📈');
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]!.length, 3);
});
