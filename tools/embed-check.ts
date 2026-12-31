/**
 * 嵌入一致性对拍：TS 侧 ONNX 嵌入 vs 语料里 Python 产出的向量。
 *
 * 背景：语料 `corpus/yanbao-reports` 的向量是 yanbao-mcp 用
 * sentence-transformers（BAAI/bge-small-zh-v1.5，normalize_embeddings=True）
 * 产出的。本项目 TS 侧若要用 ONNX 跑同一个模型，就必须证明两条路径
 * 产出的是**同一个向量**（余弦 ≈ 1），否则：
 *   - embed_fp 名义相同、实际口径不同 → 静默返回「全是错的」结果；
 *   - 这正是设计文档 §5.1 点名的头号静默故障源。
 *
 * 本脚本做的事：
 *   1. 从真实语料快照里取若干条 chunk（含 Python 侧存下来的向量）；
 *   2. TS 侧用 transformers.js 跑同一份 ONNX 权重重新嵌入同一段文本；
 *   3. 逐条算余弦相似度，报告 min / p50 / mean。
 *
 * 顺带把 pooling 方式（mean / cls）两种都试一遍：
 * bge 系列的官方口径是 CLS pooling，但 transformers.js 的默认行为可能不同，
 * 所以这里**实测**哪一种能对上，而不是照着文档猜。
 *
 * 用法：
 *   node tools/embed-check.ts --corpus corpus/yanbao-head --limit 16
 */

import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

import { AutoModel, AutoTokenizer, env } from '@huggingface/transformers';

import type { ChunkRecord } from '../packages/core/src/types.ts';

const REPO_ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

/** 模型目录（相对仓库根） */
const MODEL_DIR = 'models/bge-small-zh-v1.5';

interface Args {
  corpus: string;
  limit: number;
  /** 只取 chunk_index >= 该值的记录（0 = 首页表格骨架，正文从 1 开始） */
  minChunkIndex: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { corpus: 'corpus/yanbao-head', limit: 16, minChunkIndex: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--corpus' && argv[i + 1]) {
      args.corpus = argv[i + 1]!;
      i += 1;
    } else if (a === '--limit' && argv[i + 1]) {
      args.limit = Number(argv[i + 1]);
      i += 1;
    } else if (a === '--min-chunk-index' && argv[i + 1]) {
      args.minChunkIndex = Number(argv[i + 1]);
      i += 1;
    }
  }
  if (!Number.isFinite(args.limit) || args.limit <= 0) {
    throw new Error(`--limit 必须是正整数，收到 ${args.limit}`);
  }
  if (!Number.isFinite(args.minChunkIndex) || args.minChunkIndex < 0) {
    throw new Error(`--min-chunk-index 必须是非负整数，收到 ${args.minChunkIndex}`);
  }
  return args;
}

/** 余弦相似度（两边都已 L2 归一化 → 点积即余弦） */
function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new Error(`维度不一致：${a.length} vs ${b.length}`);
  }
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i]! * b[i]!;
  return dot;
}

function l2Normalize(v: number[]): number[] {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s);
  if (n === 0) throw new Error('向量模长为 0');
  return v.map((x) => x / n);
}

/** 读取语料快照的前 limit 条带向量的记录（可按 chunk_index 下限过滤） */
async function loadHead(corpusDir: string, limit: number, minChunkIndex: number): Promise<ChunkRecord[]> {
  const out: ChunkRecord[] = [];
  const lines = createInterface({
    input: createReadStream(`${corpusDir}/chunks.jsonl`, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line) as ChunkRecord;
    if (!Array.isArray(rec.vector)) continue;
    const idx = (rec.source as { chunk_index?: number } | undefined)?.chunk_index ?? 0;
    if (idx < minChunkIndex) continue;
    out.push(rec);
    if (out.length >= limit) break;
  }
  lines.close();
  if (out.length === 0) {
    throw new Error(
      `语料目录 ${corpusDir} 里没有 chunk_index >= ${minChunkIndex} 且带向量的记录，无法对拍`,
    );
  }
  return out;
}

type Pooling = 'mean' | 'cls';

function pool(lastHidden: number[][], seqLen: number, mode: Pooling): number[] {
  // lastHidden: [seqLen][hidden]
  if (mode === 'cls') {
    return lastHidden[0]!;
  }
  const hidden = lastHidden[0]!.length;
  const acc = new Array<number>(hidden).fill(0);
  for (let t = 0; t < seqLen; t += 1) {
    const row = lastHidden[t]!;
    for (let h = 0; h < hidden; h += 1) acc[h]! += row[h]! / seqLen;
  }
  return acc;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));

  // 本地模型，禁止联网下载
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  const modelPath = `${REPO_ROOT}${MODEL_DIR}`;

  const manifestRaw = await readFile(`${args.corpus}/manifest.json`, 'utf8');
  const manifest = JSON.parse(manifestRaw) as { embed: { model: string; dim: number; norm: string } };
  console.log(`[corpus] ${args.corpus}  embed=${manifest.embed.model} dim=${manifest.embed.dim} norm=${manifest.embed.norm}`);

  const records = await loadHead(args.corpus, args.limit, args.minChunkIndex);
  console.log(
    `[corpus] 取到 ${records.length} 条带向量的记录用于对拍（chunk_index >= ${args.minChunkIndex}）`,
  );

  const tokenizer = await AutoTokenizer.from_pretrained(modelPath, {
    local_files_only: true,
  });
  const model = await AutoModel.from_pretrained(modelPath, {
    dtype: 'fp32',
    local_files_only: true,
  });
  console.log('[model] ONNX 权重加载完成（fp32，本地文件）');

  const texts = records.map((r) => r.text);
  const inputs = tokenizer(texts, { padding: true, truncation: true, max_length: 512 });
  const output = await model(inputs);
  // 逐条做 pooling（每条 seq 长度不同，需单独取）
  // 输出可能是 Tensor（有 .dims/.data），也可能是嵌套数组 —— 统一成嵌套数组
  const raw = output.last_hidden_state as unknown;
  let hidden: number[][][];
  if (Array.isArray(raw)) {
    hidden = raw as number[][][];
  } else {
    const t = raw as { dims?: number[]; data?: ArrayLike<number> };
    const dims = t.dims ?? [];
    const data = t.data;
    if (!dims.length || !data) {
      throw new Error(
        `无法解析模型输出：dims=${JSON.stringify(dims)} ` +
          `hasData=${data ? 'yes' : 'no'}`,
      );
    }
    console.log(`[model] 输出张量 dims=${dims.join('x')}`);
    const [b, s, h] = dims as [number, number, number];
    hidden = [];
    for (let bi = 0; bi < b; bi += 1) {
      const rows: number[][] = [];
      for (let si = 0; si < s; si += 1) {
        const row: number[] = new Array<number>(h);
        for (let hi = 0; hi < h; hi += 1) {
          row[hi] = data[(bi * s + si) * h + hi]!;
        }
        rows.push(row);
      }
      hidden.push(rows);
    }
  }
  const seqLens = hidden.map((d) => d.length);
  const hiddenSize = hidden[0]?.[0]?.length ?? 0;
  console.log(`[model] 输出张量形状：batch=${hidden.length} seq=${seqLens.join(',')} hidden=${hiddenSize}`);

  // 逐条做 pooling（每条 seq 长度不同，需单独取）
  const results: Record<Pooling, number[]> = { mean: [], cls: [] };
  const clsVecs: number[][] = [];
  const perRecord: { index: number; chars: number; tokens: number; mean: number; cls: number }[] = [];
  for (let b = 0; b < records.length; b += 1) {
    const rec = records[b]!;
    const pyVec = rec.vector!;
    const seqLen = seqLens[b]!;
    const lastHidden = hidden[b]!;
    const tokenIds = (inputs as unknown as { input_ids?: unknown[] }).input_ids?.[b] as
      | number[]
      | undefined;
    const row = { index: b, chars: rec.text.length, tokens: tokenIds?.length ?? seqLen, mean: 0, cls: 0 };
    for (const mode of ['mean', 'cls'] as Pooling[]) {
      const pooled = pool(lastHidden, seqLen, mode);
      const normed = l2Normalize(pooled);
      const c = cosine(normed, pyVec);
      results[mode].push(c);
      if (mode === 'cls') {
        row.cls = c;
        clsVecs.push(normed);
      } else row.mean = c;
    }
    perRecord.push(row);
  }

  // 交叉匹配：TS 侧算出的向量最像**哪一条**已存向量？
  //   - 最像自己且余弦高 → TS 实现与 Python 一致
  //   - 余弦不高但更像别人 → 语料侧的向量与 chunk 文本错配（数据问题，不是口径问题）
  const pyVecs = records.map((r) => r.vector!);
  const crossMatch: { index: number; best: number; bestCos: number }[] = [];
  for (let b = 0; b < clsVecs.length; b += 1) {
    let best = -1;
    let bestCos = -2;
    for (let j = 0; j < pyVecs.length; j += 1) {
      const c = cosine(clsVecs[b]!, pyVecs[j]!);
      if (c > bestCos) {
        bestCos = c;
        best = j;
      }
    }
    crossMatch.push({ index: b, best, bestCos });
  }

  console.log('');
  console.log('[detail] 逐条对拍（cls 为定案口径；best=TS 向量最像的已存向量下标）');
  for (const r of perRecord) {
    const flag = r.cls > 0.999 ? '✓' : '✗';
    const cm = crossMatch[r.index]!;
    const same = cm.best === r.index ? 'self' : `other(#${cm.best})`;
    console.log(
      `  #${String(r.index).padStart(2)} ${flag} chars=${String(r.chars).padStart(5)} ` +
        `tokens=${String(r.tokens).padStart(4)} cls=${r.cls.toFixed(6)} mean=${r.mean.toFixed(6)} ` +
        `best=${same} bestCos=${cm.bestCos.toFixed(6)}`,
    );
  }

  console.log('');
  for (const mode of ['mean', 'cls'] as Pooling[]) {
    const vals = [...results[mode]].sort((a, b) => a - b);
    const min = vals[0]!;
    const p50 = vals[Math.floor(vals.length / 2)]!;
    const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
    const ok = min > 0.999 ? '✓ 对得上' : '✗ 对不上';
    console.log(`[${mode}] 余弦 min=${min.toFixed(6)} p50=${p50.toFixed(6)} mean=${mean.toFixed(6)}  ${ok}`);
  }

  // 判定：只有一种 pooling 能对上，就以它为准
  const meanOk = Math.min(...results.mean) > 0.999;
  const clsOk = Math.min(...results.cls) > 0.999;
  if (meanOk && clsOk) {
    console.log('\n[判定] 两种 pooling 都对得上 —— TS 侧嵌入口径与 Python 一致，可安全替换');
    return 0;
  }
  if (meanOk) {
    console.log('\n[判定] mean pooling 与 Python 一致 → TS 侧嵌入口径已确认');
    return 0;
  }
  if (clsOk) {
    console.log('\n[判定] CLS pooling 与 Python 一致 → TS 侧嵌入口径已确认');
    return 0;
  }
  console.log('\n[判定] 两种 pooling 都对不上：TS 侧 ONNX 嵌入与 Python 口径不一致，' +
    '**不能**用它替换 Python 侧产出（否则 embed_fp 名义相同、实际口径不同）');
  return 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    console.error(`[error] ${(err as Error).message}`);
    process.exitCode = 1;
  });
