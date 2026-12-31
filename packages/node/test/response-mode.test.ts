/**
 * 响应模式（full / snippet / idscore）测试。
 *
 * 覆盖设计 §5.2 的模式取舍：
 *   - 协议层：response_mode 缺失 → 维持旧行为（full）；非法值必须被显式拒绝
 *   - 摘要层：makeSnippet 的字节上限、码点边界（不得劈开代理对）
 *   - 服务端：三种模式各自的 hits 形状（原文 / 摘要 / 只有 id+score）
 *   - 客户端：内容级校验的分模式口径 —— full 做强校验，snippet/idscore 只能记 warning
 *   - 向后兼容：老客户端（不传字段）→ 服务端回原文；老服务端（忽略字段）→ 客户端仍能校验
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Corpus } from '../../core/src/index.ts';
import { queryDomain } from '../src/client.ts';
import { generateCorpus } from '../src/corpus_gen.ts';
import { RagNode } from '../src/node.ts';
import {
  DEFAULT_RESPONSE_MODE,
  RESPONSE_MODES,
  ResponseMode,
  SNIPPET_MAX_BYTES,
  domainHash,
  makeSnippet,
  validateRequest,
} from '../src/protocol.ts';
import type { SearchRequest } from '../src/protocol.ts';

const DIM = 64;
const CHUNKS = 20;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(50);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
}

/** 内存语料（不落盘） */
function makeCorpus(domain: string, seed: number): {
  corpus: Corpus;
  topicVectors: number[][];
  embedFp: string;
} {
  const gen = generateCorpus(`mem://${domain}`, {
    domain,
    chunks: CHUNKS,
    dim: DIM,
    seed,
    withVectors: true,
  });
  return {
    corpus: new Corpus(gen.manifest, gen.records),
    topicVectors: gen.topicVectors,
    embedFp: gen.manifest.embed_fp,
  };
}

async function startNode(
  domain: string | null,
  seed: number,
  opts: { bootstrap?: string[]; localEmbedFp?: string } = {},
): Promise<{
  node: RagNode;
  topicVectors: number[][];
  embedFp: string;
}> {
  const corpora: Corpus[] = [];
  let topicVectors: number[][] = [];
  let embedFp = '';
  if (domain !== null) {
    const made = makeCorpus(domain, seed);
    corpora.push(made.corpus);
    topicVectors = made.topicVectors;
    embedFp = made.embedFp;
  }
  const node = await RagNode.create({
    corpora,
    listen: ['/ip4/127.0.0.1/tcp/0'],
    bootstrap: opts.bootstrap ?? [],
    announceIntervalMs: 1_000,
    provideIntervalMs: 2_000,
    useDht: false,
    localEmbedFp: opts.localEmbedFp ?? (embedFp || undefined),
    log: () => {},
  });
  await node.start();
  return { node, topicVectors, embedFp };
}

function baseRequest(domain: string, embedFp: string, q: number[]): SearchRequest {
  return {
    v: 1,
    nonce: 'n-1',
    domain_h: domainHash(domain),
    embed_fp: embedFp,
    chunker_fp: '',
    dim: q.length,
    k: 3,
    q,
    deadline_ms: 1_000,
  };
}

test('协议层：response_mode 缺失 → 缺省 full；三档合法值都放行', () => {
  const q = [0.1, 0.2];
  const base = {
    v: 1,
    nonce: 'abc',
    domain_h: 'h',
    embed_fp: 'f',
    chunker_fp: 'c',
    dim: 2,
    k: 3,
    q,
    deadline_ms: 1000,
  };
  // 缺省（老客户端）→ 通过，服务端按 DEFAULT_RESPONSE_MODE 处理
  assert.equal(validateRequest(base), null);
  assert.equal(DEFAULT_RESPONSE_MODE, ResponseMode.Full);
  for (const mode of RESPONSE_MODES) {
    assert.equal(validateRequest({ ...base, response_mode: mode }), null, `合法模式 ${mode} 被拒`);
  }
  // 非法值 → 显式错误（不能静默回落成 full）
  for (const bad of ['FULL', 'full ', '', 'raw', 1, null]) {
    const err = validateRequest({ ...base, response_mode: bad });
    assert.match(err ?? '', /响应模式非法/, `非法模式 ${String(bad)} 未被显式拒绝`);
  }
});

test('摘要层：makeSnippet 按 UTF-8 字节截断、码点边界不劈开代理对', () => {
  // 短文本原样返回（不追加省略号）
  assert.equal(makeSnippet('短文本', 300), '短文本');

  // 纯 ASCII：预算 = 300 - 3（省略号 3 字节）= 297
  const ascii = 'a'.repeat(1000);
  const snip = makeSnippet(ascii, 300);
  assert.ok(Buffer.byteLength(snip, 'utf8') <= 300, '摘要字节数超限');
  assert.ok(snip.endsWith('…'), '摘要应以省略号结尾');
  assert.equal(snip.length, 298, 'ASCII 摘要应截到 297 字符 + 省略号');

  // 代理对：emoji 不得被劈成半个
  const emoji = '😀'.repeat(200);
  const esnip = makeSnippet(emoji, 300);
  assert.ok(Buffer.byteLength(esnip, 'utf8') <= 300, 'emoji 摘要字节数超限');
  // 往返编码不变 → 没有落单的代理项（落单会被编码成 U+FFFD）
  assert.equal(Buffer.from(esnip, 'utf8').toString('utf8'), esnip, '摘要切开了代理对');
  const cps = Array.from(esnip);
  assert.equal(cps[cps.length - 1], '…', '末尾应为省略号');
  assert.equal(cps[cps.length - 2], '😀', '省略号前应是完整的 emoji 码点');

  // 混合中英文：按字节而非字符数截断
  const mixed = '研报'.repeat(200);
  const msnip = makeSnippet(mixed, 300);
  assert.ok(Buffer.byteLength(msnip, 'utf8') <= 300, '中文字节数超限');
  assert.equal(Array.from(msnip).length, 100, '中文每字 3 字节 → 297/3 = 99 字 + 省略号');

  // 非正上限 → 显式报错
  assert.throws(() => makeSnippet('x', 0), /字节上限/);
  assert.throws(() => makeSnippet('x', -1), /字节上限/);
});

test('服务端：三种模式返回三种 hits 形状，且回执摘要对所有模式都成立', async (t) => {
  const { node, topicVectors, embedFp } = await startNode('alpha', 11);
  t.after(async () => {
    await node.stop();
  });
  const q = topicVectors[0]!;

  // full：回原文
  const fullRes = await node.handleSearchRequest({
    ...baseRequest('alpha', embedFp, q),
    response_mode: ResponseMode.Full,
  });
  assert.ok(fullRes.ok);
  assert.equal(fullRes.hits.length, 3);
  for (const hit of fullRes.hits) {
    assert.equal(typeof hit.text, 'string');
    assert.ok((hit.text ?? '').length > 0, 'full 模式必须带原文');
  }

  // 缺省（老客户端不传字段）→ 与 full 完全一致
  const legacyRes = await node.handleSearchRequest(baseRequest('alpha', embedFp, q));
  assert.ok(legacyRes.ok);
  assert.deepEqual(
    legacyRes.hits.map((h) => h.text),
    fullRes.hits.map((h) => h.text),
    '缺省模式必须维持「回原文」的旧行为',
  );

  // snippet：回摘要（≤ SNIPPET_MAX_BYTES），chunk_id 不变
  const snipRes = await node.handleSearchRequest({
    ...baseRequest('alpha', embedFp, q),
    response_mode: ResponseMode.Snippet,
  });
  assert.ok(snipRes.ok);
  assert.deepEqual(
    snipRes.hits.map((h) => h.chunk_id),
    fullRes.hits.map((h) => h.chunk_id),
    '摘要模式不得改变命中集合',
  );
  for (const hit of snipRes.hits) {
    assert.ok(typeof hit.text === 'string' && hit.text.length > 0, 'snippet 模式必须带摘要');
    assert.ok(
      Buffer.byteLength(hit.text!, 'utf8') <= SNIPPET_MAX_BYTES,
      '摘要字节数超出上限',
    );
  }

  // idscore：只有 id + score，**不出现 text 字段**（原文不出域）
  const idRes = await node.handleSearchRequest({
    ...baseRequest('alpha', embedFp, q),
    response_mode: ResponseMode.Idscore,
  });
  assert.ok(idRes.ok);
  assert.deepEqual(
    idRes.hits.map((h) => h.chunk_id),
    fullRes.hits.map((h) => h.chunk_id),
    'id+score 模式不得改变命中集合',
  );
  for (const hit of idRes.hits) {
    assert.equal(hit.text, undefined, 'id+score 模式不得携带文本字段');
    assert.equal(Object.keys(hit).includes('text'), false, 'id+score 模式的 hit 不应有 text 键');
  }

  // 非法模式 → bad_request（显式拒绝，不静默按 full 处理）
  const badRes = await node.handleSearchRequest({
    ...baseRequest('alpha', embedFp, q),
    response_mode: 'raw' as never,
  });
  assert.equal(badRes.ok, false);
  assert.ok(!badRes.ok && badRes.error.code === 'bad_request');
});

test('客户端：idscore 模式保留命中但只记 warning，不得报「篡改」', { timeout: 120_000 }, async (t) => {
  const server = await startNode('alpha', 11);
  const client = await startNode(null, 0, {
    bootstrap: server.node.multiaddrs,
    localEmbedFp: server.embedFp,
  });
  t.after(async () => {
    await client.node.stop();
    await server.node.stop();
  });

  client.node.subscribeDomain('alpha');
  await waitFor(
    () => (client.node.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    30_000,
    '客户端拿到 alpha 的公告',
  );

  const res = await queryDomain(client.node, 'alpha', server.topicVectors[0]!, 3, {
    topicWaitMs: 3_000,
    timeoutMs: 10_000,
    responseMode: ResponseMode.Idscore,
  });

  assert.equal(res.unanswered, false);
  assert.equal(res.hits.length, 3, 'id+score 模式仍应拿到命中');
  // 命中内容**未**做内容级校验 → 必须显式记 warning
  assert.ok(
    res.warnings.some((w) => w.includes('未做') && w.includes('内容级校验')),
    `id+score 模式必须记 warning，实际 warnings=${JSON.stringify(res.warnings)}`,
  );
  // 不能出现「篡改」错误：原文都没出域，无从判断篡改
  assert.equal(
    res.errors.some((e) => e.includes('篡改')),
    false,
    `id+score 模式不应报篡改，实际 errors=${JSON.stringify(res.errors)}`,
  );
  for (const hit of res.hits) {
    assert.equal(hit.content_verified, false, 'id+score 模式的命中不得声称已做内容级校验');
    assert.equal(hit.text, '', 'id+score 模式客户端不应拿到原文');
  }
});

test('客户端：snippet 模式同样只记 warning；full 模式才做内容级校验', { timeout: 120_000 }, async (t) => {
  const server = await startNode('alpha', 11);
  const client = await startNode(null, 0, {
    bootstrap: server.node.multiaddrs,
    localEmbedFp: server.embedFp,
  });
  t.after(async () => {
    await client.node.stop();
    await server.node.stop();
  });

  client.node.subscribeDomain('alpha');
  await waitFor(
    () => (client.node.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    30_000,
    '客户端拿到 alpha 的公告',
  );

  const snip = await queryDomain(client.node, 'alpha', server.topicVectors[0]!, 3, {
    topicWaitMs: 3_000,
    timeoutMs: 10_000,
    responseMode: ResponseMode.Snippet,
  });
  assert.equal(snip.unanswered, false);
  assert.equal(snip.hits.length, 3);
  assert.ok(
    snip.warnings.some((w) => w.includes('未做') && w.includes('内容级校验')),
    'snippet 模式必须记 warning',
  );
  for (const hit of snip.hits) {
    assert.equal(hit.content_verified, false);
    assert.ok(hit.text.length > 0, 'snippet 模式客户端应拿到摘要');
  }

  const full = await queryDomain(client.node, 'alpha', server.topicVectors[0]!, 3, {
    topicWaitMs: 3_000,
    timeoutMs: 10_000,
    responseMode: ResponseMode.Full,
  });
  assert.equal(full.unanswered, false);
  assert.equal(full.hits.length, 3);
  assert.equal(
    full.warnings.some((w) => w.includes('未做') && w.includes('内容级校验')),
    false,
    'full 模式做了内容级校验，不该出该 warning',
  );
  for (const hit of full.hits) {
    assert.equal(hit.content_verified, true, 'full 模式命中必须标记为已做内容级校验');
  }
});
