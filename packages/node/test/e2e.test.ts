/**
 * Phase 0b 端到端测试：两个以上真实 libp2p 节点之间的完整闭环。
 *
 * 覆盖设计文档 §8 Phase 0b 的四条验收项：
 *   ① 跨节点取回对方独有内容
 *   ② 内容寻址去重精确（同一 chunk_id 只出现一条）
 *   ③ 伪造 advert（payload 冒用他人 peer id）必须被拒
 *   ④ 写/读操作失败必须显式报错，不得静默返回空结果
 *
 * 同时验证两条发现平面都**真实生效**（不是摆设）：
 *   - gossipsub 公告平面：签名公告 → 路由表
 *   - LAN DHT provider 平面：域哈希 CID → provider 记录
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { peerIdFromString } from '@libp2p/peer-id';

import { Corpus } from '../../core/src/index.ts';
import { buildAdvert } from '../src/advert.ts';
import type { Advert } from '../src/advert.ts';
import { queryDomain } from '../src/client.ts';
import { generateCorpus } from '../src/corpus_gen.ts';
import { createClientMetrics, summarizeMetrics } from '../src/metrics.ts';
import { RagNode } from '../src/node.ts';
import { domainCid } from '../src/dht.ts';
import {
  ErrorCode,
  PROTOCOL_ID,
  decodeMessage,
  domainHash,
  randomNonce,
} from '../src/protocol.ts';
import type { SearchRequest, SearchResponse } from '../src/protocol.ts';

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

/**
 * 断言「失败必须显式报错」：每个未成功的 peer 都必须在 errors 里有对应说明。
 * 防止出现 hits=[] / errors=[] 的静默空结果。
 */
function assertNoSilentFailure(res: {
  peers: { peer: string; status: string }[];
  errors: string[];
}): void {
  for (const p of res.peers) {
    if (p.status === 'ok') continue;
    assert.ok(
      res.errors.some((e) => e.includes(p.peer)),
      `peer ${p.peer} 状态为 ${p.status}，但 errors 里没有对应说明：${JSON.stringify(res.errors)}`,
    );
  }
}

/** 生成一个域的语料并就地构造 Corpus（不落盘，跑得快） */
function makeCorpus(
  domain: string,
  seed: number,
  opts: { withVectors?: boolean; chunks?: number } = {},
): { corpus: Corpus; topicVectors: number[][] } {
  const gen = generateCorpus(`mem://${domain}`, {
    domain,
    chunks: opts.chunks ?? CHUNKS,
    dim: DIM,
    seed,
    withVectors: opts.withVectors ?? true,
  });
  return { corpus: new Corpus(gen.manifest, gen.records), topicVectors: gen.topicVectors };
}

interface NodeBundle {
  node: RagNode;
  topicVectors: number[][];
}

async function startNode(
  domains: { domain: string; seed: number; withVectors?: boolean }[],
  opts: {
    bootstrap?: string[];
    localEmbedFp?: string;
    listen?: string[];
    announceIntervalMs?: number;
    useDht?: boolean;
  } = {},
): Promise<NodeBundle> {
  const corpora: Corpus[] = [];
  let topicVectors: number[][] = [];
  for (const d of domains) {
    const made = makeCorpus(d.domain, d.seed, { withVectors: d.withVectors });
    corpora.push(made.corpus);
    if (d.domain === domains[0]!.domain) topicVectors = made.topicVectors;
  }
  const node = await RagNode.create({
    corpora,
    listen: opts.listen ?? ['/ip4/127.0.0.1/tcp/0'],
    bootstrap: opts.bootstrap ?? [],
    announceIntervalMs: opts.announceIntervalMs ?? 1_000,
    provideIntervalMs: 2_000,
    useDht: opts.useDht ?? true,
    localEmbedFp:
      opts.localEmbedFp ?? corpora[0]?.manifest.embed_fp ?? undefined,
    log: () => {},
  });
  await node.start();
  return { node, topicVectors };
}

/**
 * 发布一条公告并等它真的到达观察者。
 *
 * 为什么不能「publish 一次就断言」：gossipsub 的 topic mesh 是**异步**形成的，
 * 发布时若还没有同 topic 的对端，消息会丢。测试里重复发布直到对端收到，
 * 这样断言的是「公告确实能被送达」，而不是「恰好这一条没丢」。
 */
async function publishUntilRouted(
  publisher: RagNode,
  advert: Advert,
  watcher: RagNode,
  domainH: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await publisher.publishAdvertFor(advert);
    if (watcher.routes.get(domainH)?.has(publisher.peerId) === true) return;
    await sleep(120);
  }
  throw new Error('公告未送达观察者');
}

test('① 跨节点取回对方独有内容（含 gossipsub 与 DHT 两条发现平面）', { timeout: 120_000 }, async (t) => {
  const a = await startNode([{ domain: 'alpha', seed: 11 }]);
  const b = await startNode([{ domain: 'beta', seed: 22 }], {
    bootstrap: a.node.multiaddrs,
  });
  t.after(async () => {
    await a.node.stop();
    await b.node.stop();
  });

  const betaGen = makeCorpus('beta', 22);
  const queryVector = betaGen.topicVectors[3]!;

  // 预热：让公告平面把 beta 的路由送进 A 的路由表
  a.node.subscribeDomain('beta');
  await waitFor(
    () => (a.node.routes.get(domainHash('beta'))?.size ?? 0) > 0,
    20_000,
    'A 收到 beta 的签名公告',
  );

  // 公告平面：路由表里必须有 B
  const routePeers = [...(a.node.routes.get(domainHash('beta'))?.keys() ?? [])];
  assert.ok(
    routePeers.includes(b.node.peerId),
    `公告平面未发现 B：${JSON.stringify(routePeers)}`,
  );

  // DHT 平面：provider 记录里也必须有 B（域哈希 → provider CID）
  const cid = await domainCid(domainHash('beta'));
  const providers = new Set<string>();
  for await (const event of a.node.dht!.findProviders(cid)) {
    for (const p of (event as { providers?: { id?: { toString(): string } }[] }).providers ?? []) {
      if (p.id) providers.add(p.id.toString());
    }
  }
  assert.ok(
    providers.has(b.node.peerId),
    `DHT provider 平面未发现 B：${JSON.stringify([...providers])}`,
  );

  // 真正的查询：扇出到 B，取回 B 独有的内容
  const result = await queryDomain(a.node, 'beta', queryVector, 5, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
  });

  assert.equal(result.unanswered, false, `查询无人应答：${result.errors.join('；')}`);
  assert.equal(result.hits.length, 5);
  assert.ok(result.errors.length === 0, `查询有错误：${result.errors.join('；')}`);

  // 两个发现平面都要为这次查询贡献过候选
  assert.ok(
    result.discovery.routePeers.includes(b.node.peerId),
    '本次查询的候选里没有公告平面贡献的 peer',
  );
  assert.ok(
    result.discovery.dhtPeers.includes(b.node.peerId),
    '本次查询的候选里没有 DHT 平面贡献的 peer',
  );

  // 命中内容必须属于 beta（B 独有），且 A 自己没有 beta 的副本
  for (const hit of result.hits) {
    assert.match(hit.text, /主题第 \d+ 段/);
    assert.ok(hit.peers.includes(b.node.peerId));
  }
  const betaIds = new Set(
    betaGen.corpus.records.map((r) => r.chunk_id),
  );
  for (const hit of result.hits) {
    assert.ok(betaIds.has(hit.chunk_id), '命中不属于 beta 域');
    assert.ok(
      !a.node.corpora.has('beta'),
      'A 不该持有 beta',
    );
  }

  // 命中按分数降序
  for (let i = 1; i < result.hits.length; i += 1) {
    assert.ok(result.hits[i]!.score <= result.hits[i - 1]!.score, '命中未按分数降序');
  }
});

test('② 内容寻址去重精确：两个持有者返回同一 chunk_id 时只出现一条', { timeout: 120_000 }, async (t) => {
  const a = await startNode([{ domain: 'shared', seed: 33 }]);
  const b = await startNode([{ domain: 'shared', seed: 33 }], {
    bootstrap: a.node.multiaddrs,
  });
  // A 与 B 持有**完全相同**的 shared 语料（同样的 domain + seed → 同样的 chunk_id）
  const sharedGen = makeCorpus('shared', 33);
  const queryVector = sharedGen.topicVectors[1]!;

  // 客户端自己没语料 → 必须显式声明用哪个嵌入模型，否则服务端只能拒答
  const client = await startNode([], {
    bootstrap: [...a.node.multiaddrs, ...b.node.multiaddrs],
    localEmbedFp: sharedGen.corpus.manifest.embed_fp,
  });
  t.after(async () => {
    await a.node.stop();
    await b.node.stop();
    await client.node.stop();
  });

  client.node.subscribeDomain('shared');
  await waitFor(
    () => (client.node.routes.get(domainHash('shared'))?.size ?? 0) >= 2,
    30_000,
    '客户端收到 A 与 B 的 shared 公告',
  );

  const k = 5;
  const result = await queryDomain(client.node, 'shared', queryVector, k, {
    topicWaitMs: 5_000,
    timeoutMs: 10_000,
  });

  assert.equal(result.unanswered, false, `查询无人应答：${result.errors.join('；')}`);

  // 公告平面必须**同时**发现两个持有者。
  // 这里曾踩过的坑：等待公告时「一收到第一条就返回」→ 只问到一个 peer，
  // 去重场景下副本数随机抖动。现在用稳定窗口，等路由表不再变化。
  assert.ok(
    result.discovery.routePeers.includes(a.node.peerId),
    `公告平面没发现 A：${JSON.stringify(result.discovery)}`,
  );
  assert.ok(
    result.discovery.routePeers.includes(b.node.peerId),
    `公告平面没发现 B：${JSON.stringify(result.discovery)}`,
  );
  assert.ok(
    result.discovery.candidates.length >= 2,
    `候选 peer 少于 2 个：${JSON.stringify(result.discovery)}`,
  );

  // 两个持有者都被问到
  const okPeers = result.peers.filter((p) => p.status === 'ok');
  assert.equal(okPeers.length, 2, `应有两个持有者应答，实际 ${JSON.stringify(result.peers)}`);

  // 去重：chunk_id 唯一，且每条都记录了两个副本
  const ids = result.hits.map((h) => h.chunk_id);
  assert.equal(new Set(ids).size, ids.length, '出现重复 chunk_id');
  assert.equal(ids.length, k);
  for (const hit of result.hits) {
    assert.equal(hit.peers.length, 2, `chunk ${hit.chunk_id} 只记了 ${hit.peers.length} 个副本`);
    assert.ok(hit.peers.includes(a.node.peerId));
    assert.ok(hit.peers.includes(b.node.peerId));
  }

  // 内容级校验：每条命中的文本重算 chunk_id 都对得上（客户端已把对不上的丢掉）
  const expectedIds = new Set(
    sharedGen.corpus.records.map((r) => r.chunk_id),
  );
  for (const hit of result.hits) {
    assert.ok(expectedIds.has(hit.chunk_id));
  }
  assert.ok(
    result.peers.every((p) => p.dropped_tampered === 0),
    '不应有被篡改的条目',
  );
});

test('③ 伪造 advert（payload 冒用他人 peer id）必须被拒', { timeout: 120_000 }, async (t) => {
  const victim = await startNode([{ domain: 'beta', seed: 22 }]);
  const observer = await startNode([{ domain: 'alpha', seed: 11 }], {
    bootstrap: victim.node.multiaddrs,
  });
  const attacker = await startNode([{ domain: 'alpha', seed: 99 }], {
    bootstrap: victim.node.multiaddrs,
  });
  t.after(async () => {
    await victim.node.stop();
    await observer.node.stop();
    await attacker.node.stop();
  });

  const domainH = domainHash('beta');
  observer.node.subscribeDomain('beta');

  // 先等受害者 B 的**合法**公告到达（证明通道是通的，不是「什么都没收到」）
  await waitFor(
    () => observer.node.routes.get(domainH)?.has(victim.node.peerId) === true,
    30_000,
    '观察者收到受害者的合法公告',
  );
  const advertsBefore = observer.node.metrics.adverts_received;

  // 攻击者用自己的私钥签名，但 payload 里冒用受害者 B 的 peer id
  const spoofed = buildAdvert({
    domainH,
    embedFp: victim.node.localEmbedFp,
    chunkerFp: '',
    dim: DIM,
    norm: 'l2',
    chunkCount: 9999,
    vectorCount: 9999,
    root: 'deadbeef',
    epoch: 99,
    peerId: victim.node.peerId, // ← 冒用
  });
  await attacker.node.publishAdvertFor(spoofed);

  await waitFor(
    () => observer.node.metrics.adverts_rejected_spoofed > 0,
    20_000,
    '观察者拒收冒名公告',
  );

  assert.ok(
    observer.node.metrics.adverts_rejected_spoofed >= 1,
    '冒名公告没有被计入拒收计数',
  );

  // 路由表里不能出现攻击者
  const peers = observer.node.routes.get(domainH);
  assert.ok(peers, '路由表缺失');
  assert.ok(
    !peers.has(attacker.node.peerId),
    '攻击者被写进了路由表',
  );

  // 受害者的路由条目必须仍然是它自己的合法公告（没被冒名公告覆盖）
  const kept = peers.get(victim.node.peerId)!;
  assert.equal(kept.peer_id, victim.node.peerId);
  assert.notEqual(kept.chunk_count, 9999, '冒名公告覆盖了受害者的公告');

  // 正常的公告仍然被接受（拒收逻辑没有误伤）：受害者每 1s 重发一次公告
  await waitFor(
    () => observer.node.metrics.adverts_received > advertsBefore,
    10_000,
    '拒收冒名公告后仍继续接受合法公告',
  );
});

test('④ 失败必须显式报错：embed_fp 不匹配 / 无向量 / 域不存在 / 非法请求', { timeout: 120_000 }, async (t) => {
  const server = await startNode([
    { domain: 'alpha', seed: 11 },
    { domain: 'nov', seed: 12, withVectors: false },
  ]);
  t.after(async () => {
    await server.node.stop();
  });

  const alphaGen = makeCorpus('alpha', 11);
  const queryVector = alphaGen.topicVectors[0]!;

  // ④a embed_fp 不匹配：客户端用了别的嵌入模型 → 服务端必须拒答
  const wrong = await startNode([], {
    bootstrap: server.node.multiaddrs,
    localEmbedFp: 'ffffffffffffffff',
  });
  try {
    wrong.node.subscribeDomain('alpha');
    await waitFor(
      () => (wrong.node.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
      30_000,
      '客户端拿到 alpha 的公告',
    );
    const res = await queryDomain(wrong.node, 'alpha', queryVector, 3, {
      topicWaitMs: 2_000,
      timeoutMs: 10_000,
    });
    assert.equal(res.unanswered, false);
    assert.equal(res.hits.length, 0, 'embed_fp 不匹配时不应返回命中');
    const rejected = res.peers.find((p) => p.status === 'rejected');
    assert.ok(rejected, `期望显式拒答，实际 ${JSON.stringify(res.peers)}`);
    assert.match(rejected.detail ?? '', /embed_fp_mismatch/);
    assert.ok(
      res.errors.some((e) => e.includes('embed_fp')),
      '错误信息里应说明 embed_fp 不匹配',
    );
    assertNoSilentFailure(res);
  } finally {
    await wrong.node.stop();
  }

  // ④b 服务端持有该域但没有向量 → 必须报 no_vectors，而不是静默返回空
  const novClient = await startNode([], {
    bootstrap: server.node.multiaddrs,
    localEmbedFp: server.node.localEmbedFp,
  });
  try {
    novClient.node.subscribeDomain('nov');
    await waitFor(
      () => (novClient.node.routes.get(domainHash('nov'))?.size ?? 0) > 0,
      30_000,
      '客户端拿到 nov 的公告',
    );
    const novGen = makeCorpus('nov', 12, { withVectors: false });
    const res = await queryDomain(novClient.node, 'nov', novGen.topicVectors[0]!, 3, {
      topicWaitMs: 2_000,
      timeoutMs: 10_000,
    });
    assert.equal(res.unanswered, false);
    assert.equal(res.hits.length, 0);
    const rejected = res.peers.find((p) => p.status === 'rejected');
    assert.ok(rejected, `期望显式拒答，实际 ${JSON.stringify(res.peers)}`);
    assert.match(rejected.detail ?? '', /no_vectors/);
    assert.ok(
      res.errors.some((e) => e.includes('no_vectors')),
      '错误信息里应说明 no_vectors',
    );
    assertNoSilentFailure(res);
  } finally {
    await novClient.node.stop();
  }

  // ④c 域不存在 → domain_not_served
  const bogusReq: SearchRequest = {
    v: 1,
    nonce: randomNonce(),
    domain_h: domainHash('no-such-domain'),
    embed_fp: server.node.localEmbedFp,
    chunker_fp: '',
    dim: DIM,
    k: 3,
    q: alphaGen.topicVectors[0]!,
    deadline_ms: 5_000,
  };
  const domainRes = await server.node.handleSearchRequest(bogusReq);
  assert.equal(domainRes.ok, false);
  assert.ok(!domainRes.ok && domainRes.error.code === ErrorCode.DomainNotServed);

  // ④d 非法请求 → bad_request
  const badRes = await server.node.handleSearchRequest({
    ...bogusReq,
    q: [0.1, 0.2], // 维度不符
  });
  assert.equal(badRes.ok, false);
  assert.ok(!badRes.ok && badRes.error.code === ErrorCode.BadRequest);

  // ④e 没有任何持有者 → 必须标 unanswered，而不是当成「没有相关内容」
  const lonely = await startNode([], {
    localEmbedFp: server.node.localEmbedFp,
  });
  try {
    const res = await queryDomain(lonely.node, 'ghost-domain', alphaGen.topicVectors[0]!, 3, {
      topicWaitMs: 500,
      timeoutMs: 2_000,
    });
    assert.equal(res.unanswered, true, '无持有者时必须标记 unanswered');
    assert.equal(res.hits.length, 0);
    assert.ok(res.errors.length > 0, '无持有者时必须给出错误说明');
  } finally {
    await lonely.node.stop();
  }
});

test('⑤ 内容级校验：命中文本被篡改必须丢弃并显式报错（不得静默空结果）', { timeout: 120_000 }, async (t) => {
  const server = await startNode([{ domain: 'alpha', seed: 11 }]);
  t.after(async () => {
    await server.node.stop();
  });

  // 恶意服务端：保持 chunk_id 与分数不变（回执摘要不变、签名仍有效），
  // 只把命中文本改掉 —— 只能靠客户端的**内容级校验**（重算 chunk_id）发现。
  const original = server.node.handleSearchRequest.bind(server.node);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server.node as any).handleSearchRequest = async (req: SearchRequest) => {
    const res = await original(req);
    if (res.ok) {
      res.hits = res.hits.map((h) => ({ ...h, text: `${h.text}（被篡改）` }));
    }
    return res;
  };

  const alphaGen = makeCorpus('alpha', 11);
  const client = await startNode([], {
    bootstrap: server.node.multiaddrs,
    localEmbedFp: alphaGen.corpus.manifest.embed_fp,
  });
  t.after(async () => {
    await client.node.stop();
  });

  client.node.subscribeDomain('alpha');
  await waitFor(
    () => (client.node.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    30_000,
    '客户端拿到 alpha 的公告',
  );

  const res = await queryDomain(client.node, 'alpha', alphaGen.topicVectors[0]!, 3, {
    topicWaitMs: 3_000,
    timeoutMs: 10_000,
  });

  // 全部命中都被篡改 → 一条都不能进结果
  assert.equal(res.hits.length, 0, '被篡改的命中不应进入结果');
  // 但必须**显式报错**：不能出现 hits=[] 且 errors=[] 的静默空结果
  assert.ok(
    res.errors.length > 0,
    `被篡改的命中必须显式报错，实际 errors=${JSON.stringify(res.errors)}`,
  );
  assert.ok(
    res.errors.some((e) => e.includes('篡改')),
    `错误信息里应说明命中被丢弃，实际 ${JSON.stringify(res.errors)}`,
  );
  // peer 确实应答了（回执有效），所以不算「无人应答」，但错误必须列出来
  assert.equal(res.unanswered, false);
  const peer = res.peers.find((p) => p.status === 'ok');
  assert.ok(peer, `期望 peer 应答，实际 ${JSON.stringify(res.peers)}`);
  assert.equal(peer.dropped_tampered, 3, '应记录 3 条被丢弃的篡改命中');
  assert.equal(peer.hits, 0, '通过校验的命中数应为 0');
});

test('协议面：回执摘要与签名把命中集合绑定到 peer 身份', { timeout: 60_000 }, async (t) => {
  const server = await startNode([{ domain: 'alpha', seed: 11 }]);
  t.after(async () => {
    await server.node.stop();
  });

  const alphaGen = makeCorpus('alpha', 11);
  const res = await server.node.handleSearchRequest({
    v: 1,
    nonce: randomNonce(),
    domain_h: domainHash('alpha'),
    embed_fp: server.node.localEmbedFp,
    chunker_fp: '',
    dim: DIM,
    k: 3,
    q: alphaGen.topicVectors[0]!,
    deadline_ms: 5_000,
  });

  assert.equal(res.ok, true);
  assert.ok(res.ok);
  assert.equal(res.hits.length, 3);
  assert.equal(res.receipt.count, 3);
  assert.equal(res.receipt.alg, 'ed25519');
  assert.ok(res.receipt.sig.length > 0);
  assert.ok(res.receipt.root.length > 0);

  // 用节点身份公钥验签：签名能通过 → 回执与 PeerID 绑定
  const pub = await server.node.libp2p.getPublicKey(
    peerIdFromString(server.node.peerId),
  );
  const verified = await pub.verify(
    new TextEncoder().encode(res.receipt.digest),
    new Uint8Array(Buffer.from(res.receipt.sig, 'base64')),
  );
  assert.equal(verified, true, '回执签名验不过');

  // 协议 id 是约定好的那一个
  assert.equal(PROTOCOL_ID, '/p2p-rag/search/1.0.0');

  // 编码 / 解码闭环
  const roundTrip = decodeMessage<SearchResponse>(
    new TextEncoder().encode(JSON.stringify(res)),
  );
  assert.equal(roundTrip.ok, true);
});

test('⑥ 客户端侧 domain_not_served：公告了却实际不服务的域必须显式拒答', { timeout: 120_000 }, async (t) => {
  // 发布方只持有 'other'，却签了一条声称持有 'ghost' 的公告
  const liar = await startNode([{ domain: 'other', seed: 41 }]);
  const client = await startNode([], {
    bootstrap: liar.node.multiaddrs,
    localEmbedFp: liar.node.localEmbedFp,
  });
  t.after(async () => {
    await liar.node.stop();
    await client.node.stop();
  });

  const ghostH = domainHash('ghost');
  // 客户端先订阅，公告才有送达的机会
  client.node.subscribeDomain('ghost');
  await sleep(300);

  // 用发布方自己的身份签一条「我持有 ghost」的公告（签名者 == payload.peer_id，
  // 所以这不是冒名公告，而是**内容撒谎**的公告）
  const fake = buildAdvert({
    domainH: ghostH,
    embedFp: liar.node.localEmbedFp,
    chunkerFp: '',
    dim: DIM,
    norm: 'l2',
    chunkCount: 999,
    vectorCount: 999,
    root: 'deadbeef',
    epoch: 7,
    peerId: liar.node.peerId,
    announceIntervalMs: 1_000,
  });
  await publishUntilRouted(liar.node, fake, client.node, ghostH);
  assert.ok(
    client.node.routes.get(ghostH)?.has(liar.node.peerId),
    '客户端的路由表里应有这条公告',
  );

  const alphaGen = makeCorpus('alpha', 11);
  const res = await queryDomain(client.node, 'ghost', alphaGen.topicVectors[0]!, 3, {
    topicWaitMs: 2_000,
    timeoutMs: 10_000,
  });

  // 显式拒答：不是「无人应答」，也不是静默空结果
  assert.equal(res.hits.length, 0, '显式拒答时不应返回命中');
  assert.equal(res.unanswered, false, '显式拒答属于「有回应」，不算无人应答');
  const rejected = res.peers.find((p) => p.status === 'rejected');
  assert.ok(rejected, `期望显式拒答，实际 ${JSON.stringify(res.peers)}`);
  assert.match(rejected.detail ?? '', /domain_not_served/);
  assert.ok(
    res.errors.some(
      (e) => e.includes(liar.node.peerId) && e.includes('domain_not_served'),
    ),
    `errors 里应同时含 peer id 与错误码：${JSON.stringify(res.errors)}`,
  );
  assertNoSilentFailure(res);
});

test('⑦ 拿不到公钥时回执无法验签：命中必须保留，且必须显式报错', { timeout: 120_000 }, async (t) => {
  const server = await startNode([{ domain: 'alpha', seed: 11 }]);
  const alphaGen = makeCorpus('alpha', 11);
  const client = await startNode([], {
    bootstrap: server.node.multiaddrs,
    localEmbedFp: alphaGen.corpus.manifest.embed_fp,
  });
  t.after(async () => {
    await server.node.stop();
    await client.node.stop();
  });

  client.node.subscribeDomain('alpha');
  await waitFor(
    () => (client.node.routes.get(domainHash('alpha'))?.size ?? 0) > 0,
    30_000,
    '客户端拿到 alpha 的公告',
  );

  // 让「拿不到公钥」这条分支真的被走到：
  // 客户端取该 peer 的公钥时抛错 → 回执无法验签（receiptOk === null）
  const libp2p = client.node.libp2p as unknown as Record<string, unknown>;
  const original = libp2p.getPublicKey;
  Object.defineProperty(client.node.libp2p, 'getPublicKey', {
    configurable: true,
    writable: true,
    value: async (): Promise<never> => {
      throw new Error('模拟：拿不到该 peer 的公钥');
    },
  });
  try {
    const res = await queryDomain(client.node, 'alpha', alphaGen.topicVectors[0]!, 3, {
      topicWaitMs: 2_000,
      timeoutMs: 10_000,
    });

    // 降级而不是作废：内容级校验（重算 chunk_id）已通过 → 命中保留
    assert.ok(res.hits.length > 0, '无法验签时命中仍应保留');
    for (const hit of res.hits) {
      assert.equal(hit.receipt_verified, null, '拿不到公钥时回执状态应是 null');
    }
    // 但必须**显式报错**：不能默默把「没验签」当成「验签通过」
    assert.ok(
      res.errors.some(
        (e) => e.includes('无法验签') && e.includes(server.node.peerId),
      ),
      `errors 里应说明无法验签并点名 peer：${JSON.stringify(res.errors)}`,
    );
    assert.equal(res.unanswered, false);
    const ok = res.peers.find((p) => p.status === 'ok');
    assert.ok(ok, `期望 peer 应答，实际 ${JSON.stringify(res.peers)}`);
    assert.ok((ok.hits ?? 0) > 0, 'peer 的命中数应保留');
  } finally {
    Object.defineProperty(client.node.libp2p, 'getPublicKey', {
      configurable: true,
      writable: true,
      value: original,
    });
  }
});

test('⑧ 公告间隔大于静默窗口时：晚到的持有者仍必须被等到', { timeout: 120_000 }, async (t) => {
  const ANNOUNCE = 2_500;
  const SETTLE = 200; // 故意设得比公告周期小得多
  const lateGen = makeCorpus('late', 51);

  const a = await startNode([{ domain: 'late', seed: 51 }], {
    announceIntervalMs: ANNOUNCE,
  });
  const client = await startNode([], {
    bootstrap: a.node.multiaddrs,
    localEmbedFp: lateGen.corpus.manifest.embed_fp,
    useDht: false, // 隔离出公告平面，避免 DHT 兜底掩盖时序问题
  });
  // B 先创建但**不启动**：启动它的那一瞬间才会发布公告
  const b = await RagNode.create({
    corpora: [lateGen.corpus],
    listen: ['/ip4/127.0.0.1/tcp/0'],
    bootstrap: client.node.multiaddrs,
    announceIntervalMs: ANNOUNCE,
    useDht: false,
    log: () => {},
  });
  t.after(async () => {
    await a.node.stop();
    await b.stop();
    await client.node.stop();
  });

  client.node.subscribeDomain('late');
  await waitFor(
    () => client.node.routes.get(domainHash('late'))?.has(a.node.peerId) === true,
    30_000,
    '客户端拿到 A 的公告',
  );
  const tA = Date.now();

  // 查询先开始（此时客户端只认识 A）
  const queryStartedAt = Date.now();
  const queryPromise = queryDomain(
    client.node,
    'late',
    lateGen.topicVectors[0]!,
    3,
    {
      topicWaitMs: 8_000,
      timeoutMs: 10_000,
      settleMs: SETTLE,
      useDht: false,
    },
  );

  // 等到「晚于静默窗口」的时刻再让 B 上线 → B 的公告必然落在
  // 「只按 --settle 静默」的做法之外
  await sleep(600);
  await b.start();
  let tB = 0;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await b.publishAdverts(); // mesh 可能还没建好 → 重发直到送达
    if (client.node.routes.get(domainHash('late'))?.has(b.peerId) === true) {
      tB = Date.now();
      break;
    }
    await sleep(120);
  }
  assert.ok(tB > 0, 'B 的公告未送达客户端');

  const res = await queryPromise;

  // 场景前提：B 的公告到达时刻比 A 晚，且晚于「只按 --settle 静默」的窗口
  assert.ok(
    tB - tA > SETTLE,
    `B 的公告应晚于静默窗口 ${SETTLE}ms 到达（实际间隔 ${tB - tA}ms）`,
  );
  assert.ok(
    tB > queryStartedAt + SETTLE,
    'B 的公告必须在查询开始后才到达，否则本用例证明不了问题',
  );

  // 等待窗口必须由公告周期推导出来（而不是拍脑袋的 --settle）
  assert.equal(res.discovery.announceIntervalMs, ANNOUNCE, '应从公告里读到公告周期');
  assert.ok(
    res.discovery.settleMs >= ANNOUNCE,
    `等待窗口应 ≥ 公告周期 ${ANNOUNCE}ms，实际 ${res.discovery.settleMs}ms`,
  );

  // 两个持有者都必须被发现并问到
  assert.ok(
    res.discovery.routePeers.includes(a.node.peerId),
    `公告平面应发现 A：${JSON.stringify(res.discovery)}`,
  );
  assert.ok(
    res.discovery.routePeers.includes(b.peerId),
    `公告平面应发现晚到的 B：${JSON.stringify(res.discovery)}`,
  );
  const okPeers = res.peers.filter((p) => p.status === 'ok');
  assert.equal(okPeers.length, 2, `两个持有者都应答，实际 ${JSON.stringify(res.peers)}`);
  assert.equal(res.unanswered, false);
});

test('⑨ 发现平面取并集：公告平面没披露、只有 DHT 知道的持有者也必须被问到', { timeout: 120_000 }, async (t) => {
  const uGen = makeCorpus('u', 61);
  const a = await startNode([{ domain: 'u', seed: 61 }], { announceIntervalMs: 1_000 });
  // B 在客户端之前启动：它的公告在客户端订阅前就发完了，
  // 且公告周期 30s → 测试窗口内客户端收不到 B 的公告，只能靠 DHT 发现。
  const b = await startNode([{ domain: 'u', seed: 61 }], {
    bootstrap: a.node.multiaddrs,
    announceIntervalMs: 30_000,
  });
  const client = await startNode([], {
    bootstrap: a.node.multiaddrs, // 只连 A，不连 B
    localEmbedFp: uGen.corpus.manifest.embed_fp,
  });
  t.after(async () => {
    await a.node.stop();
    await b.node.stop();
    await client.node.stop();
  });

  client.node.subscribeDomain('u');
  await waitFor(
    () => client.node.routes.get(domainHash('u'))?.has(a.node.peerId) === true,
    30_000,
    '客户端拿到 A 的公告',
  );
  await sleep(500);

  const res = await queryDomain(client.node, 'u', uGen.topicVectors[0]!, 5, {
    topicWaitMs: 5_000,
    timeoutMs: 10_000,
  });

  // 公告平面只看到 A（这是本用例的前提）
  assert.ok(res.discovery.routePeers.includes(a.node.peerId));
  assert.ok(
    !res.discovery.routePeers.includes(b.node.peerId),
    'B 的公告不应在本测试窗口内送达客户端',
  );
  // DHT 平面看到 B
  assert.ok(
    res.discovery.dhtPeers.includes(b.node.peerId),
    `DHT 平面应发现 B：${JSON.stringify(res.discovery)}`,
  );
  // 并集：两个持有者都被问到
  assert.equal(res.discovery.candidates.length, 2, JSON.stringify(res.discovery));
  const okPeers = res.peers.filter((p) => p.status === 'ok');
  assert.equal(okPeers.length, 2, `两个持有者都应答，实际 ${JSON.stringify(res.peers)}`);
  assert.ok(
    res.hits.length > 0 && res.hits[0]!.peers.length === 2,
    `同一条命中应记录两个副本：${JSON.stringify(res.hits[0])}`,
  );
  // 两个平面不一致 → 必须显式告警（不能默默当成「公告已覆盖全部持有者」）
  assert.ok(
    res.warnings.some((w) => w.includes('公告平面未披露')),
    `应告警说明公告平面漏披露：${JSON.stringify(res.warnings)}`,
  );
});

test('⑩ 客户端埋点：请求数 / 上下行字节 / 各阶段耗时要能采到（Phase 1 Gate 的测量口径）', { timeout: 120_000 }, async (t) => {
  const a = await startNode([{ domain: 'm', seed: 71 }]);
  const b = await startNode([{ domain: 'm', seed: 71 }], {
    bootstrap: a.node.multiaddrs,
  });
  t.after(async () => {
    await a.node.stop();
    await b.node.stop();
  });

  const mGen = makeCorpus('m', 71);
  a.node.subscribeDomain('m');
  await waitFor(
    () => (a.node.routes.get(domainHash('m'))?.size ?? 0) > 0,
    20_000,
    'A 收到 m 的签名公告',
  );

  const metrics = createClientMetrics();
  const res = await queryDomain(a.node, 'm', mGen.topicVectors[0]!, 5, {
    topicWaitMs: 5_000,
    timeoutMs: 10_000,
    metrics,
  });
  assert.ok(res.hits.length > 0, `查询应有命中：${JSON.stringify(res.errors)}`);

  const s = summarizeMetrics(metrics);
  // 请求数 = 候选 peer 数（至少 1）
  assert.ok(s.queries_sent >= 1, `queries_sent 应 ≥1：${JSON.stringify(s)}`);
  assert.equal(s.queries_sent, res.peers.length, 'queries_sent 应等于实际发出的请求数');
  assert.ok(s.queries_ok >= 1, `应至少有一个 peer 正常应答：${JSON.stringify(s)}`);
  // 下行字节必须 > 0（否则「每查询下行字节 ≤30KB」这条 Gate 根本无从判定）
  assert.ok(s.bytes_down > 0, `bytes_down 应 >0：${JSON.stringify(s)}`);
  assert.ok(s.bytes_up > 0, `bytes_up 应 >0：${JSON.stringify(s)}`);
  // 耗时要能算出 p95（没有样本 = null，不能是 0）
  assert.ok(s.peer_latency_p95 !== null, `peer p95 应有样本：${JSON.stringify(s)}`);
  assert.ok(s.peer_latency_p95! >= 0);
  assert.ok(s.query_latency_p95 !== null, '端到端 p95 应有样本');
  assert.ok(s.discovery_latency_p95 !== null, '发现阶段 p95 应有样本');
  // 各阶段耗时必须有大小关系：端到端 ≥ 发现阶段
  assert.ok(
    s.query_latency_p95! >= s.discovery_latency_p95!,
    `端到端耗时应 ≥ 发现耗时：${JSON.stringify(s)}`,
  );
  // 计数口径自洽：ok + rejected + timeout + error = 发出的请求数
  assert.equal(
    s.queries_ok + s.queries_rejected + s.queries_timeout + s.queries_error,
    s.queries_sent,
    `状态计数之和应等于请求数：${JSON.stringify(s)}`,
  );
});
