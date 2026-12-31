/**
 * 嵌入定案口径与分片口径的单元测试（Phase 1）。
 *
 * 这里只测**纯函数**（不需要加载 95MB 的 ONNX 权重，跑得快）；
 * 模型级别的口径一致性由 tools/embed-check.ts 对拍真实语料负责。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { shardChunkId, shardDomain, shardIndexOf } from '../../core/src/shard.ts';
import { chunkId } from '../../core/src/contract.ts';
import { cosine, l2Normalize, normalizeForEmbedding } from '../src/embed.ts';

test('normalizeForEmbedding：先小写化再去变音符号（顺序不能反）', () => {
  // 官方 tokenizer.json 的 BertNormalizer 是 lowercase:false，
  // 但 ST 侧读 sentence_bert_config.json 的 do_lower_case:true → 必须自己小写化
  assert.equal(normalizeForEmbedding('ABC'), 'abc');
  assert.equal(normalizeForEmbedding('公司ABC'), '公司abc');
  // 组合记号被去掉
  assert.equal(normalizeForEmbedding('é'), 'e');
  assert.equal(normalizeForEmbedding('É'), 'e');
  // 中文不受影响
  assert.equal(normalizeForEmbedding('研报摘要'), '研报摘要');
  // 空串
  assert.equal(normalizeForEmbedding(''), '');
});

test('normalizeForEmbedding：去变音符号必须发生在小写化之后', () => {
  // 顺序敏感性证明：
  //   正确（HF 的 lower() → NFD → 去 Mn）：'É' → 'é' → 'e' + U+0301 → 'e'
  //   若顺序反了（NFD → 去 Mn → lower）：'É' → 'E' + U+0301 → 'E' → 'e'（结果碰巧一样）
  //   但对 'Ǆ' 这类只有大写形式有组合分解的字符两者才真正分叉，
  //   与 Python `str.lower()` + NFD + 去 Mn 的结果必须逐字符一致。
  assert.equal(normalizeForEmbedding('É'), 'e');
  assert.equal(normalizeForEmbedding('Ǆ'), 'ǆ');
  assert.equal(normalizeForEmbedding('ǅ'), 'ǆ');
});

test('l2Normalize：归一化后模长为 1；零向量显式报错', () => {
  const v = l2Normalize([3, 4]);
  assert.equal(v.length, 2);
  assert.ok(Math.abs(Math.hypot(v[0]!, v[1]!) - 1) < 1e-12);
  // 零向量不能静默返回零向量（会得到「所有分数都是 0」的假结果）
  assert.throws(() => l2Normalize([0, 0, 0]), /模长为 0/);
});

test('cosine：维度不一致显式报错；已归一化向量点积即余弦', () => {
  const a = l2Normalize([1, 0]);
  const b = l2Normalize([0, 1]);
  assert.ok(Math.abs(cosine(a, b) - 0) < 1e-12);
  assert.ok(Math.abs(cosine(a, a) - 1) < 1e-12);
  assert.throws(() => cosine([1, 0], [1, 0, 0]), /维度不一致/);
});

test('shardDomain：分片域名带零填充序号，越界显式报错', () => {
  assert.equal(shardDomain('yanbao-reports', 0, 8), 'yanbao-reports/s00');
  assert.equal(shardDomain('yanbao-reports', 7, 8), 'yanbao-reports/s07');
  assert.throws(() => shardDomain('yanbao-reports', 8, 8), /越界/);
  assert.throws(() => shardDomain('yanbao-reports', -1, 8), /越界/);
});

test('shardIndexOf：确定性、范围正确、缺 info_code 显式报错', () => {
  const codes = ['000001', '600519', '000002', '300750'];
  const first = codes.map((c) => shardIndexOf(c, 8));
  // 同一 info_code 永远落同一片（否则同一篇研报被拆到多个节点）
  for (const c of codes) {
    assert.equal(shardIndexOf(c, 8), first[codes.indexOf(c)]!);
  }
  for (const i of first) {
    assert.ok(Number.isInteger(i) && i >= 0 && i < 8);
  }
  assert.throws(() => shardIndexOf('', 8), /缺少 info_code/);
  assert.throws(() => shardIndexOf('000001', 0), /正整数/);
});

test('shardChunkId：域参与哈希 → 换域就换 id（分片数是快照的一部分）', () => {
  const text = '一段研报正文';
  const fp = '7185f2b7763eacd3';
  const id0 = shardChunkId('yanbao-reports', 0, 8, text, fp);
  const id1 = shardChunkId('yanbao-reports', 1, 8, text, fp);
  assert.notEqual(id0, id1);
  // 与直接用分片域名算出来的一致
  assert.equal(id0, chunkId('yanbao-reports/s00', text, fp));
});
