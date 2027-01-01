/**
 * 协议与公告层单元测试（Phase 0b）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadCorpus } from '../../core/src/index.ts';
import { buildAdvert, checkAdvert, parseAdvert } from '../src/advert.ts';
import { writeCorpus } from '../src/corpus_gen.ts';
import { merkleRoot } from '../src/merkle.ts';
import {
  createClientMetrics,
  formatMetrics,
  maxOf,
  percentile,
  summarizeMetrics,
} from '../src/metrics.ts';
import {
  ErrorCode,
  advertTopic,
  domainHash,
  encodeMessage,
  hitsDigest,
  validateRequest,
} from '../src/protocol.ts';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('域哈希是 sha256(domain) 的前 32 位十六进制，且 topic 带前缀', () => {
  const h = domainHash('legal-cn');
  assert.equal(h.length, 32);
  assert.match(h, /^[0-9a-f]{32}$/);
  assert.equal(advertTopic(h), `/rag/d/${h}`);
  assert.notEqual(domainHash('legal-cn'), domainHash('legal-cx'));
});

test('请求校验：维度不符 / 非法分数 / 缺字段都要被拒', () => {
  const base = {
    v: 1,
    nonce: 'abc',
    domain_h: 'h',
    embed_fp: 'f',
    chunker_fp: 'c',
    dim: 2,
    k: 3,
    q: [0.1, 0.2],
    deadline_ms: 1000,
  };
  assert.equal(validateRequest(base), null);
  assert.match(validateRequest({ ...base, q: [0.1] }) ?? '', /维度不匹配/);
  assert.match(validateRequest({ ...base, k: 0 }) ?? '', /k 非法/);
  assert.match(validateRequest({ ...base, v: 2 }) ?? '', /协议版本/);
  assert.match(validateRequest({ ...base, q: [0.1, Number.NaN] }) ?? '', /非法/);
  assert.match(validateRequest({ ...base, nonce: '' }) ?? '', /nonce/);
});

test('命中摘要与顺序无关，但与内容有关', () => {
  const a = { chunk_id: 'c1', score: 0.5, text: 'x' };
  const b = { chunk_id: 'c2', score: 0.4, text: 'y' };
  assert.equal(hitsDigest([a, b]), hitsDigest([b, a]));
  assert.notEqual(hitsDigest([a, b]), hitsDigest([a, { ...b, score: 0.41 }]));
  assert.notEqual(hitsDigest([a, b]), hitsDigest([a]));
});

test('公告：格式非法要报错；payload 冒用他人 peer id 必须被拒', () => {
  const advert = buildAdvert({
    domainH: domainHash('legal-cn'),
    embedFp: 'fp123',
    chunkerFp: 'cfp123',
    dim: 512,
    norm: 'l2',
    chunkCount: 10,
    vectorCount: 10,
    root: 'r',
    epoch: 1,
    peerId: 'peer-real',
  });

  const parsed = parseAdvert(encodeMessage(advert));
  assert.equal(parsed.domain_h, domainHash('legal-cn'));

  // 签名者与自报一致 → 通过
  assert.equal(checkAdvert(parsed, 'peer-real').accepted, true);

  // 冒名：payload 自报 peer-real，实际签名者是别人 → 拒收
  const spoof = checkAdvert(parsed, 'peer-other');
  assert.equal(spoof.accepted, false);
  assert.match(spoof.reason ?? '', /spoofed_peer_id/);

  // 格式非法 → 抛错（不得静默忽略）
  assert.throws(() => parseAdvert(encodeMessage({ v: 1, domain_h: '' })));
  assert.throws(() => parseAdvert(encodeMessage({ v: 9, domain_h: 'x', peer_id: 'p' })));
});

test('Merkle 根：与集合内容有关、与顺序无关', () => {
  const ids = ['c1', 'c2', 'c3'];
  assert.equal(merkleRoot(ids), merkleRoot([...ids].reverse()));
  assert.notEqual(merkleRoot(ids), merkleRoot(['c1', 'c2', 'c4']));
});

test('生成的合成语料能被 core 载入并通过自检', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-rag-unit-'));
  const gen = await writeCorpus(join(dir, 'alpha'), {
    domain: 'alpha',
    chunks: 20,
    dim: 64,
    seed: 5,
  });
  const corpus = await loadCorpus(join(dir, 'alpha'));
  assert.equal(corpus.size, 20);
  assert.equal(corpus.hasVectors, true);
  const report = corpus.verify();
  assert.deepEqual(report.mismatches, []);
  assert.deepEqual(report.manifestMismatches, []);
  // 生成器的 chunk_id 与 core 的实现一致
  assert.equal(gen.records[0]!.chunk_id, corpus.records[0]!.chunk_id);
});

test('无向量语料：has_vectors=false，且能被显式识别', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-rag-unit-'));
  await writeCorpus(join(dir, 'nov'), {
    domain: 'nov',
    chunks: 5,
    dim: 16,
    seed: 6,
    withVectors: false,
  });
  const corpus = await loadCorpus(join(dir, 'nov'));
  assert.equal(corpus.hasVectors, false);
  assert.equal(corpus.vectorCount, 0);
  assert.throws(() => corpus.topK(new Array(16).fill(0.1), 3), /不含向量/);
});

test('错误码常量稳定', () => {
  assert.equal(ErrorCode.EmbedFpMismatch, 'embed_fp_mismatch');
  assert.equal(ErrorCode.NoVectors, 'no_vectors');
});

test('公告周期：写进公告、能被解析；缺失或非法时回落到默认值', () => {
  const base = {
    domainH: domainHash('legal-cn'),
    embedFp: 'fp123',
    chunkerFp: 'cfp123',
    dim: 512,
    norm: 'l2',
    chunkCount: 10,
    vectorCount: 10,
    root: 'r',
    epoch: 1,
    peerId: 'peer-real',
  };

  // 显式给出周期 → 原样带进公告，客户端据此推导等待窗口
  const advert = buildAdvert({ ...base, announceIntervalMs: 2_500 });
  assert.equal(advert.announce_interval_ms, 2_500);
  assert.equal(parseAdvert(encodeMessage(advert)).announce_interval_ms, 2_500);

  // 没给 → 回落**节点自身默认** 1s（第 26.5 轮由 30s 下调；不能是 undefined，
  // 否则窗口会算成 NaN）
  assert.equal(buildAdvert(base).announce_interval_ms, 1_000);
  // 老公告（缺字段）→ 回落**协议兜底值** 30s：兜底值决定客户端等待窗口，
  // 对老/异常公告必须保守取大 ⇒ 刻意不跟随节点默认 1s
  const legacy = parseAdvert(
    encodeMessage({ ...advert, announce_interval_ms: undefined }),
  );
  assert.equal(legacy.announce_interval_ms, 30_000);

  // 非法值（0 / 负数 / 非整数）→ 同样回落默认，不让脏值污染等待窗口
  for (const bad of [0, -5, 1.5, '2000']) {
    const parsed = parseAdvert(
      encodeMessage({ ...advert, announce_interval_ms: bad }),
    );
    assert.equal(parsed.announce_interval_ms, 30_000, `非法值 ${String(bad)} 未回落`);
  }
});

test('副本组：老公告没有该字段 ⇒ 回落为空（不报错）；字段类型非法 ⇒ 显式拒收', () => {
  const base = {
    domainH: domainHash('legal-cn'),
    embedFp: 'fp123',
    chunkerFp: 'cfp123',
    dim: 512,
    norm: 'l2',
    chunkCount: 10,
    vectorCount: 10,
    root: 'r',
    epoch: 1,
    peerId: 'peer-real',
  };

  // 显式声明副本组 → 原样写进公告并能被解析回来
  const advert = buildAdvert({ ...base, replicaGroup: 's00@r0' });
  assert.equal(advert.replica_group, 's00@r0');
  assert.equal(parseAdvert(encodeMessage(advert)).replica_group, 's00@r0');

  // 没声明 ⇒ 空串（= 未知 ⇒ 不参与集合一致性比对，但不报错）
  assert.equal(buildAdvert(base).replica_group, '');
  // 老公告（无该字段）⇒ 回落为空串，必须能正常解析（向后兼容）
  const legacy = parseAdvert(
    encodeMessage({ ...advert, replica_group: undefined }),
  );
  assert.equal(legacy.replica_group, '');

  // 字段存在但类型不对 / 超长 ⇒ 显式拒收（不能默默当成「未声明」）
  assert.throws(() =>
    parseAdvert(encodeMessage({ ...advert, replica_group: 42 })),
  );
  assert.throws(() =>
    parseAdvert(encodeMessage({ ...advert, replica_group: 'x'.repeat(129) })),
  );
});

test('写操作失败必须显式报错（不得静默产出半截快照）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-rag-write-'));
  // 用一个**文件**占住父路径 → 在它下面建目录必然失败
  const blocker = join(dir, 'blocker');
  await writeFile(blocker, 'not-a-directory', 'utf8');

  await assert.rejects(
    () => writeCorpus(join(blocker, 'snap'), { domain: 'alpha', chunks: 3, dim: 8 }),
    /写语料快照失败/,
  );

  // 读取失败也要带上下文（裸 ENOENT 看不出是哪个目录）
  await assert.rejects(
    () => loadCorpus(join(dir, 'no-such-snapshot')),
    /读取语料快照失败/,
  );
});

test('百分位：最近秩法，空样本返回 null（不返回 0）', () => {
  const xs = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  // n=10：p50 → rank=ceil(5)=5 → 第 5 个 = 50
  assert.equal(percentile(xs, 50), 50);
  // p95 → rank=ceil(9.5)=10 → 第 10 个 = 100
  assert.equal(percentile(xs, 95), 100);
  // p10 → rank=1 → 最小值
  assert.equal(percentile(xs, 10), 10);
  // 无样本：null ≠ 0（0 会被误读成「延迟 0 毫秒」）
  assert.equal(percentile([], 95), null);
  assert.equal(maxOf([]), null);
  // 非法 p 必须显式报错，不能静默返回 0
  assert.throws(() => percentile(xs, 0), /百分位/);
  assert.throws(() => percentile(xs, 101), /百分位/);
  // 顺序无关
  assert.equal(percentile([100, 10, 50], 50), 50);
});

test('指标汇总：计数、p50/p95 与无样本口径', () => {
  const m = createClientMetrics();
  m.queries_sent = 3;
  m.queries_ok = 2;
  m.queries_rejected = 1;
  m.bytes_down = 1234;
  m.bytes_up = 56;
  m.peer_latencies_ms = [10, 20, 30];
  m.query_latencies_ms = [100];
  m.discovery_latencies_ms = [5, 15];

  const s = summarizeMetrics(m);
  assert.equal(s.queries_sent, 3);
  assert.equal(s.queries_ok, 2);
  assert.equal(s.queries_rejected, 1);
  assert.equal(s.bytes_down, 1234);
  assert.equal(s.peer_latency_p50, 20);
  assert.equal(s.peer_latency_p95, 30);
  assert.equal(s.peer_latency_max, 30);
  assert.equal(s.discovery_latency_p95, 15);
  assert.equal(s.query_latency_p95, 100);

  const line = formatMetrics(s);
  assert.match(line, /queries_sent=3/);
  assert.match(line, /bytes_down=1234/);
  // 没有样本的维度必须显示 n/a，不能显示 0
  const empty = summarizeMetrics(createClientMetrics());
  assert.match(formatMetrics(empty), /peer_p95=n\/a/);
});
