/**
 * 真实语料上的跨副本交叉比对演示（Phase 2 · P2-1）。
 *
 * 用 `tools/replicate-corpus.ts` 产出的**真实分片副本**（R=2）跑一遍完整链路：
 *   两个持有相同内容副本的节点 + 一个纯客户端节点 → 真实查询 → 跨副本交叉比对。
 *
 * 与单测的差别：单测用合成语料（几十个 chunk），这里用 **78,476 个 chunk 的真实分片**
 * 与**真实嵌入向量**（BAAI/bge-small-zh-v1.5，本地 ONNX），
 * 验证「复制 + 交叉比对」在真实规模上确实成立，而不是只在玩具数据上成立。
 *
 * 用法：
 *   node tools/replica-demo.ts --shard s00 --k 5
 *   node tools/replica-demo.ts --shard s00 --k 5 --tamper   # 额外注入一次「向量被改过」
 *
 * `--tamper` 会在内存里扰动 r1 副本的向量（chunk_id 与原文**不变**），
 * 用来展示：内容级校验挡不住向量篡改，只有跨副本比对能发现。
 */

import { join } from 'node:path';

import { Corpus, loadCorpus } from '../packages/core/src/index.ts';
import type { ChunkRecord } from '../packages/core/src/types.ts';
import { queryDomain } from '../packages/node/src/client.ts';
import { Embedder } from '../packages/node/src/embed.ts';
import { RagNode } from '../packages/node/src/node.ts';
import { domainHash } from '../packages/node/src/protocol.ts';

interface Args {
  shardsDir: string;
  shard: string;
  k: number;
  query: string;
  modelDir: string;
  tamper: boolean;
  topicWaitMs: number;
  timeoutMs: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    shardsDir: 'corpus/shards-r2',
    shard: 's00',
    k: 5,
    query: '公司毛利率变化与海外收入增长情况',
    modelDir: 'models/bge-small-zh-v1.5',
    tamper: false,
    topicWaitMs: 15_000,
    timeoutMs: 20_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    const next = argv[i + 1];
    if (a === '--shards-dir' && next) { args.shardsDir = next; i += 1; }
    else if (a === '--shard' && next) { args.shard = next; i += 1; }
    else if (a === '--k' && next) { args.k = Number(next); i += 1; }
    else if (a === '--query' && next) { args.query = next; i += 1; }
    else if (a === '--model-dir' && next) { args.modelDir = next; i += 1; }
    else if (a === '--topic-wait-ms' && next) { args.topicWaitMs = Number(next); i += 1; }
    else if (a === '--timeout-ms' && next) { args.timeoutMs = Number(next); i += 1; }
    else if (a === '--tamper') { args.tamper = true; }
  }
  if (!Number.isInteger(args.k) || args.k <= 0) {
    throw new Error(`--k 必须是正整数，收到 ${args.k}`);
  }
  return args;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(100);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
}

/** 在内存里扰动向量（重新归一化）；chunk_id 与原文不变 */
function tamperVectors(records: ChunkRecord[], eps: number, seed: number): void {
  let state = seed >>> 0;
  const rnd = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const dim = records[0]?.vector?.length ?? 0;
  if (dim === 0) throw new Error('语料没有向量，无法做篡改演示');
  const rawDir = Array.from({ length: dim }, () => rnd() * 2 - 1);
  const dirNorm = Math.sqrt(rawDir.reduce((a, b) => a + b * b, 0));
  const dir = rawDir.map((x) => x / dirNorm);
  for (const record of records) {
    const v = record.vector;
    if (!Array.isArray(v)) continue;
    const mixed = v.map((x, j) => x + eps * dir[j]!);
    const norm = Math.sqrt(mixed.reduce((a, b) => a + b * b, 0));
    record.vector = mixed.map((x) => Number((x / norm).toFixed(6)));
  }
}

async function startNode(
  corpora: Corpus[],
  opts: { bootstrap?: string[]; localEmbedFp?: string; replicaGroup?: string },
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

function report(title: string, result: Awaited<ReturnType<typeof queryDomain>>): void {
  console.log(`\n===== ${title} =====`);
  console.log(`[汇总] 命中=${result.hits.length} 降级=${result.degraded} 无人应答=${result.unanswered}`);
  console.log(
    `[副本] 可比对组数=${result.replica.compared_groups} 多副本命中=${result.replica.replicated_hits} ` +
      `单副本命中=${result.replica.single_source_hits} 分数冲突=${result.replica.score_conflicts.length} ` +
      `集合分歧=${result.replica.set_divergence.length}`,
  );
  const confirmed = result.hits.filter((h) => h.replica_confirmed).length;
  console.log(`[副本] 本次返回的命中里被多副本确认的=${confirmed}/${result.hits.length}`);
  for (const w of result.warnings) console.log(`[warning] ${w}`);
  for (const e of result.errors) console.log(`[error] ${e}`);
  for (const [i, h] of result.hits.entries()) {
    console.log(
      `#${i + 1} score=${h.score.toFixed(4)} replicas=${h.replicas} replica_confirmed=${String(h.replica_confirmed)} ` +
        `content_verified=${String(h.content_verified)} ${h.chunk_id.slice(0, 16)}…`,
    );
  }
  if (result.replica.score_conflicts.length > 0) {
    console.log('[分数冲突明细]');
    for (const c of result.replica.score_conflicts.slice(0, 3)) {
      console.log(
        `  ${c.chunk_id.slice(0, 16)}… 最大差值=${c.max_delta.toExponential(3)} ` +
          c.peers.map((p) => `${p.peer.slice(0, 12)}…=${p.score.toFixed(6)}`).join(' | '),
      );
    }
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const dirA = join(args.shardsDir, 'r0', args.shard);
  const dirB = join(args.shardsDir, 'r1', args.shard);

  console.log(`[demo] 载入副本语料…（${dirA} / ${dirB}）`);
  const corpusA = await loadCorpus(dirA);
  const corpusB = await loadCorpus(dirB);
  console.log(
    `[demo] 域=${corpusA.manifest.domain} chunk=${corpusA.size} embed_fp=${corpusA.manifest.embed_fp}`,
  );
  if (corpusA.manifest.embed_fp !== corpusB.manifest.embed_fp) {
    throw new Error('两份副本的 embed_fp 不一致 → 不是同一内容，不能做跨副本比对');
  }
  const domain = corpusA.manifest.domain;

  // 真实查询向量（本地 ONNX 模型；必须绝对路径）
  const embedder = await Embedder.load({
    modelDir: join(process.cwd(), args.modelDir),
    dim: corpusA.manifest.embed.dim,
  });
  const vector = await embedder.embedOne(args.query);
  console.log(`[demo] 查询向量已生成（dim=${vector.length}）`);

  // 两个副本节点 + 一个纯客户端节点
  const nodeA = await startNode([corpusA], { replicaGroup: args.shard });
  const nodeB = await startNode([corpusB], {
    bootstrap: nodeA.multiaddrs,
    replicaGroup: args.shard,
  });
  const client = await startNode([], {
    bootstrap: [...nodeA.multiaddrs, ...nodeB.multiaddrs],
    localEmbedFp: corpusA.manifest.embed_fp,
  });

  try {
    client.subscribeDomain(domain);
    await waitFor(
      () => (client.routes.get(domainHash(domain))?.size ?? 0) >= 2,
      30_000,
      '客户端收到两个副本的公告',
    );

    const clean = await queryDomain(client, domain, vector, args.k, {
      topicWaitMs: args.topicWaitMs,
      timeoutMs: args.timeoutMs,
    });
    report('干净副本（R=2，内容完全相同）', clean);

    if (args.tamper) {
      // 篡改演示：把 r1 副本的向量改掉（chunk_id / 原文不变）
      console.log('\n[demo] 注入向量篡改（原文与 chunk_id 保持不变）…');
      const tamperedRecords: ChunkRecord[] = corpusB.records.map((r) => ({
        ...r,
        vector: Array.isArray(r.vector) ? [...r.vector] : undefined,
      }));
      tamperVectors(tamperedRecords, 0.15, 4242);
      const nodeC = await startNode([new Corpus(corpusB.manifest, tamperedRecords)], {
        bootstrap: nodeA.multiaddrs,
        replicaGroup: args.shard,
      });
      try {
        const client2 = await startNode([], {
          bootstrap: [...nodeA.multiaddrs, ...nodeC.multiaddrs],
          localEmbedFp: corpusA.manifest.embed_fp,
        });
        try {
          client2.subscribeDomain(domain);
          await waitFor(
            () => (client2.routes.get(domainHash(domain))?.size ?? 0) >= 2,
            30_000,
            '客户端收到篡改副本的公告',
          );
          const dirty = await queryDomain(client2, domain, vector, args.k, {
            topicWaitMs: args.topicWaitMs,
            timeoutMs: args.timeoutMs,
          });
          report('向量被改过的副本（内容级校验挡不住，靠跨副本比对抓出来）', dirty);
        } finally {
          await client2.stop();
        }
      } finally {
        await nodeC.stop();
      }
    }
  } finally {
    await client.stop();
    await nodeB.stop();
    await nodeA.stop();
  }
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
