/**
 * 评测集生成器（Phase 1）。
 *
 * 产出两样东西：
 *   1. **查询集**：≥500 条真实中文查询（研报标题 + 正文片段）；
 *   2. **ground truth**：每条查询在**中心化全量检索**下的 top-k 命中集。
 *
 * 口径要点（设计 §7.3）：
 * - ground truth 必须是「同一份语料、同一份查询向量、同一套 topK 实现」下的
 *   中心化结果，否则 P2P 与基线的差值里就混进了别的口径差异。
 * - 查询向量由 **TS 侧定案嵌入实现**产出（packages/node/src/embed.ts），
 *   与语料快照向量同口径（cls pooling + L2 + 小写化，见设计 §5.1）。
 * - 文档向量取**语料快照里的向量**（Python 侧产出的那批），
 *   不重算 59 万次前向；TS 侧只负责查询向量。
 * - chunk_id 按**分片后的域**计算（分片器产出的语料与服务端一致）。
 *
 * 用法：
 *   node tools/gen-evalset.ts --corpus corpus/yanbao-reports --out evalset/evalset.json \
 *     --queries 520 --shards 8 --k 10 --model-dir models/bge-small-zh-v1.5
 */

import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';

import { chunkId } from '../packages/core/src/contract.ts';
import { shardDomain, shardIndexOf } from '../packages/core/src/shard.ts';
import type { CorpusManifest } from '../packages/core/src/types.ts';
import { Embedder } from '../packages/node/src/embed.ts';

interface Args {
  corpus: string;
  out: string;
  queries: number;
  shards: number;
  k: number;
  modelDir: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    corpus: 'corpus/yanbao-reports',
    out: 'evalset/evalset.json',
    queries: 520,
    shards: 8,
    k: 10,
    modelDir: 'models/bge-small-zh-v1.5',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--corpus' && argv[i + 1]) {
      args.corpus = argv[i + 1]!;
      i += 1;
    } else if (a === '--out' && argv[i + 1]) {
      args.out = argv[i + 1]!;
      i += 1;
    } else if (a === '--queries' && argv[i + 1]) {
      args.queries = Number(argv[i + 1]);
      i += 1;
    } else if (a === '--shards' && argv[i + 1]) {
      args.shards = Number(argv[i + 1]);
      i += 1;
    } else if (a === '--k' && argv[i + 1]) {
      args.k = Number(argv[i + 1]);
      i += 1;
    } else if (a === '--model-dir' && argv[i + 1]) {
      args.modelDir = argv[i + 1]!;
      i += 1;
    }
  }
  if (!Number.isInteger(args.queries) || args.queries <= 0) {
    throw new Error(`--queries 必须是正整数，收到 ${args.queries}`);
  }
  if (!Number.isInteger(args.shards) || args.shards <= 0) {
    throw new Error(`--shards 必须是正整数，收到 ${args.shards}`);
  }
  if (!Number.isInteger(args.k) || args.k <= 0) {
    throw new Error(`--k 必须是正整数，收到 ${args.k}`);
  }
  return args;
}

/** 可增长的行主序向量矩阵（n × dim 的 Float32Array） */
class VectorMatrix {
  private data: Float32Array;
  private rows = 0;
  private readonly dim: number;

  constructor(dim: number, capacityRows = 8192) {
    this.dim = dim;
    this.data = new Float32Array(capacityRows * dim);
  }

  get length(): number {
    return this.rows;
  }

  push(row: Float32Array): void {
    if (this.rows * this.dim + this.dim > this.data.length) {
      const grown = new Float32Array(this.data.length * 2);
      grown.set(this.data);
      this.data = grown;
    }
    this.data.set(row, this.rows * this.dim);
    this.rows += 1;
  }

  row(index: number): Float32Array {
    return this.data.subarray(index * this.dim, (index + 1) * this.dim);
  }

  /** 与 query 的点积（向量已 L2 归一化 → 点积即余弦） */
  dot(index: number, query: Float32Array): number {
    const base = index * this.dim;
    const d = this.data;
    let sum = 0;
    for (let j = 0; j < this.dim; j += 1) sum += d[base + j]! * query[j]!;
    return sum;
  }
}

interface BodyCandidate {
  text: string;
  infoCode: string;
  index: number;
}

interface QuerySpec {
  q_id: string;
  kind: 'title' | 'body';
  text: string;
  info_code: string;
  /** body 类查询的「标准答案」chunk_id（自检索应命中它） */
  expect_chunk_id: string | null;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const manifest = JSON.parse(
    await readFile(join(args.corpus, 'manifest.json'), 'utf8'),
  ) as CorpusManifest;
  const dim = manifest.embed.dim;
  console.log(
    `[evalset] 源语料 ${args.corpus}：${manifest.chunk_count} 段，dim=${dim}，embed_fp=${manifest.embed_fp}`,
  );

  // ---------- 先加载嵌入模型 ----------
  // 刻意放在读语料之前：读 4GB 语料要十几分钟，
  // 模型路径写错这种事应该**秒级失败**，而不是读完语料再报错。
  const embedder = await Embedder.load({ modelDir: args.modelDir, dim });
  console.log(`[evalset] 嵌入模型已加载：${args.modelDir}`);

  // ---------- 第一遍：装载向量与元数据 ----------
  const matrix = new VectorMatrix(dim);
  const ids: string[] = [];
  const titles: string[] = [];
  const infoCodes: string[] = [];
  const bodyCandidates: BodyCandidate[] = [];
  const MAX_BODY_CANDIDATES = 4000;

  const lines = createInterface({
    input: createReadStream(join(args.corpus, 'chunks.jsonl'), { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  let index = 0;
  let skippedNoVector = 0;
  for await (const line of lines) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line) as {
      text: string;
      vector?: number[];
      source?: { info_code?: string; title?: string; chunk_index?: number };
    };
    const infoCode = rec.source?.info_code ?? '';
    if (!Array.isArray(rec.vector)) {
      skippedNoVector += 1;
      continue;
    }
    const vec = new Float32Array(rec.vector);
    matrix.push(vec);
    ids.push(chunkId(shardDomain(manifest.domain, shardIndexOf(infoCode, args.shards), args.shards), rec.text, manifest.embed_fp));
    titles.push(rec.source?.title ?? '');
    infoCodes.push(infoCode);

    const chunkIndex = rec.source?.chunk_index ?? 0;
    const len = rec.text.length;
    if (
      bodyCandidates.length < MAX_BODY_CANDIDATES &&
      chunkIndex >= 1 &&
      len >= 120 &&
      len <= 512 &&
      /[一-鿿]/.test(rec.text)
    ) {
      bodyCandidates.push({ text: rec.text, infoCode, index });
    }
    index += 1;
    if (index % 100_000 === 0) console.log(`[evalset] 已读入 ${index} 段…`);
  }
  lines.close();

  if (skippedNoVector > 0) {
    console.warn(`[evalset] 警告：${skippedNoVector} 段没有向量，已跳过（不参与基线）`);
  }
  console.log(
    `[evalset] 读入 ${matrix.length} 段向量，正文候选 ${bodyCandidates.length} 条，研报 ${new Set(infoCodes).size} 篇`,
  );

  // ---------- 选查询 ----------
  const bodyCount = Math.floor(args.queries * 0.2);
  const titleCount = args.queries - bodyCount;

  // 标题类：按 info_code 去重、均匀取样（避免只取到同一批研报）
  const byInfoCode = new Map<string, number>();
  for (let i = 0; i < infoCodes.length; i += 1) {
    const code = infoCodes[i]!;
    if (!byInfoCode.has(code)) byInfoCode.set(code, i);
  }
  const reportIndexes = [...byInfoCode.values()];
  const titleQueries: QuerySpec[] = [];
  const step = Math.max(1, Math.floor(reportIndexes.length / Math.max(1, titleCount)));
  for (let i = 0; i < reportIndexes.length && titleQueries.length < titleCount; i += step) {
    const idx = reportIndexes[i]!;
    const text = titles[idx]!.trim();
    if (!text) continue;
    titleQueries.push({
      q_id: `t${String(titleQueries.length + 1).padStart(4, '0')}`,
      kind: 'title',
      text,
      info_code: infoCodes[idx]!,
      expect_chunk_id: null,
    });
  }

  // 正文类：均匀取样正文片段（自检索题：正确答案就是它自己）
  const bodyQueries: QuerySpec[] = [];
  const bodyStep = Math.max(1, Math.floor(bodyCandidates.length / Math.max(1, bodyCount)));
  for (let i = 0; i < bodyCandidates.length && bodyQueries.length < bodyCount; i += bodyStep) {
    const cand = bodyCandidates[i]!;
    bodyQueries.push({
      q_id: `b${String(bodyQueries.length + 1).padStart(4, '0')}`,
      kind: 'body',
      text: cand.text,
      info_code: cand.infoCode,
      expect_chunk_id: ids[cand.index]!,
    });
  }

  const queries: QuerySpec[] = [...titleQueries, ...bodyQueries];
  if (queries.length < 500) {
    throw new Error(
      `只生成了 ${queries.length} 条查询（要求 ≥500）：` +
        `研报标题只有 ${reportIndexes.length} 篇、正文候选只有 ${bodyCandidates.length} 条`,
    );
  }
  console.log(
    `[evalset] 查询集：${queries.length} 条（标题 ${titleQueries.length} / 正文 ${bodyQueries.length}）`,
  );

  // ---------- 嵌入查询（TS 侧定案实现） ----------
  console.log('[evalset] 嵌入查询中（TS 侧定案口径：cls + L2 + 小写化）…');
  const queryVectors = await embedder.embed(queries.map((q) => q.text));
  console.log('[evalset] 查询向量完成');

  // ---------- 中心化全量基线 → ground truth ----------
  const groundTruth: Record<string, { chunk_id: string; score: number }[]> = {};
  const top = new Array<{ index: number; score: number }>(args.k);
  const started = Date.now();

  for (let q = 0; q < queries.length; q += 1) {
    const query = queries[q]!;
    const qv = new Float32Array(queryVectors[q]!);
    top.fill({ index: -1, score: -Infinity });
    let worst = -Infinity;
    for (let i = 0; i < matrix.length; i += 1) {
      const score = matrix.dot(i, qv);
      if (score > worst) {
        // 插入有序数组（k 只有 10，线性插入足够）
        let j = args.k - 1;
        while (j > 0 && top[j - 1]!.score < score) {
          top[j] = top[j - 1]!;
          j -= 1;
        }
        top[j] = { index: i, score };
        worst = top[args.k - 1]!.score;
      }
    }
    groundTruth[query.q_id] = top
      .filter((t) => t.index >= 0)
      .map((t) => ({ chunk_id: ids[t.index]!, score: Number(t.score.toFixed(6)) }));
    if ((q + 1) % 50 === 0) {
      const per = (Date.now() - started) / (q + 1);
      console.log(
        `[evalset] 基线 ${q + 1}/${queries.length}（约 ${per.toFixed(0)}ms/条）`,
      );
    }
  }

  // ---------- 自检：正文类查询的标准答案是否就在 top-1 ----------
  let selfHit1 = 0;
  let selfInTopK = 0;
  let selfTotal = 0;
  for (const query of queries) {
    if (!query.expect_chunk_id) continue;
    selfTotal += 1;
    const gt = groundTruth[query.q_id] ?? [];
    if (gt[0]?.chunk_id === query.expect_chunk_id) selfHit1 += 1;
    if (gt.some((g) => g.chunk_id === query.expect_chunk_id)) selfInTopK += 1;
  }
  console.log(
    `[evalset] 自检：正文类查询 ${selfTotal} 条，标准答案在 top-1 ${selfHit1} 条（${((selfHit1 / Math.max(1, selfTotal)) * 100).toFixed(1)}%）、在 top-${args.k} 内 ${selfInTopK} 条（${((selfInTopK / Math.max(1, selfTotal)) * 100).toFixed(1)}%）`,
  );

  // ---------- 落盘 ----------
  const payload = {
    format: 'p2p-rag-evalset',
    format_version: 1,
    generated_at: new Date().toISOString(),
    corpus: {
      source: args.corpus,
      chunk_count: matrix.length,
      shards: args.shards,
      base_domain: manifest.domain,
      embed_fp: manifest.embed_fp,
    },
    embed: manifest.embed,
    k: args.k,
    query_count: queries.length,
    queries: queries.map((q) => ({
      q_id: q.q_id,
      kind: q.kind,
      text: q.text,
      info_code: q.info_code,
      expect_chunk_id: q.expect_chunk_id,
    })),
    ground_truth: groundTruth,
  };
  await mkdir(dirname(args.out), { recursive: true });
  await writeFile(args.out, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`[evalset] 评测集已写入 ${args.out}（${queries.length} 条查询）`);
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
