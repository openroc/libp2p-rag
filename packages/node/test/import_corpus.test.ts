/**
 * 通用语料导入（第三方自带语料）的单元测试。
 *
 * 这里只测**纯逻辑**：chunk_id 重算、embed_fp 推导、向量维度/归一化、
 * 切块参数声明与警告语义。真实落盘 + 服务端加载路径由 CLI 的 import 命令自检。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chunkId, embedFp } from '../../core/src/contract.ts';
import { buildSnapshot, normalizeVector } from '../src/import_corpus.ts';

const ACME_EMBED = {
  model: 'acme-embed-v1',
  version: '1.0.0',
  quant: 'fp32',
  dim: 4,
  norm: 'l2' as const,
};

const BASE_OPTIONS = {
  domain: 'acme-rag-v1',
  embed: ACME_EMBED,
  chunkSize: 512,
  chunkOverlap: 64,
  chunkingApplied: true,
};

test('buildSnapshot：chunk_id 一律按 域+内容+embed_fp 重算', () => {
  const fp = embedFp(ACME_EMBED);
  const res = buildSnapshot([{ text: '第一段内容' }, { text: '第二段内容' }], BASE_OPTIONS);
  assert.equal(res.records.length, 2);
  assert.equal(res.records[0]!.chunk_id, chunkId('acme-rag-v1', '第一段内容', fp));
  assert.equal(res.records[1]!.chunk_id, chunkId('acme-rag-v1', '第二段内容', fp));
  // 同内容不同域 → 不同 id（域参与哈希）
  const other = buildSnapshot([{ text: '第一段内容' }], { ...BASE_OPTIONS, domain: 'other-domain' });
  assert.notEqual(res.records[0]!.chunk_id, other.records[0]!.chunk_id);
});

test('buildSnapshot：embed_fp 由嵌入规格推导，不接受外部给定', () => {
  const res = buildSnapshot([{ text: 'x' }], BASE_OPTIONS);
  assert.equal(res.manifest.embed_fp, embedFp(ACME_EMBED));
  assert.equal(res.records[0]!.embed_fp, res.manifest.embed_fp);
});

test('buildSnapshot：chunker_fp 由切块参数推导，且参数齐全', () => {
  const res = buildSnapshot([{ text: 'x' }], BASE_OPTIONS);
  assert.equal(res.manifest.chunk_size, 512);
  assert.equal(res.manifest.chunk_overlap, 64);
  assert.ok(res.manifest.chunker_fp);
});

test('buildSnapshot：向量维度不符 → 显式报错（含序号）', () => {
  assert.throws(
    () => buildSnapshot([{ text: 'a' }, { text: 'b', vector: [1, 0, 0] }], BASE_OPTIONS),
    /第 2 条记录的向量维度是 3/,
  );
});

test('buildSnapshot：未归一化的向量被显式归一化，并留下 warning', () => {
  const res = buildSnapshot([{ text: 'a', vector: [3, 4, 0, 0] }], BASE_OPTIONS);
  assert.equal(res.manifest.vector_count, 1);
  const norm = Math.sqrt(res.records[0]!.vector![0]! ** 2 + res.records[0]!.vector![1]! ** 2);
  assert.ok(Math.abs(norm - 1) < 1e-6);
  assert.ok(res.warnings.some((w) => w.includes('未按 L2 归一化')));
});

test('buildSnapshot：无向量 → has_vectors=false 且给出显式 warning', () => {
  const res = buildSnapshot([{ text: 'a' }], BASE_OPTIONS);
  assert.equal(res.manifest.has_vectors, false);
  assert.equal(res.manifest.vector_count, 0);
  assert.ok(res.warnings.some((w) => w.includes('no_vectors')));
});

test('buildSnapshot：records 模式（未重新切块）→ 切块参数标注为「声明值」', () => {
  const res = buildSnapshot([{ text: 'a' }], { ...BASE_OPTIONS, chunkingApplied: false });
  assert.ok(res.warnings.some((w) => w.includes('声明')));
});

test('buildSnapshot：空语料显式报错（不能产出 0 块快照）', () => {
  assert.throws(() => buildSnapshot([], BASE_OPTIONS), /没有导入任何记录/);
});

test('buildSnapshot：limit 生效', () => {
  const res = buildSnapshot(
    [{ text: 'a' }, { text: 'b' }, { text: 'c' }],
    { ...BASE_OPTIONS, limit: 2 },
  );
  assert.equal(res.records.length, 2);
  assert.equal(res.manifest.chunk_count, 2);
});

test('normalizeVector：零向量显式报错', () => {
  assert.throws(() => normalizeVector([0, 0, 0]), /模长为 0/);
});
