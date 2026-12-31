/**
 * 探针：批量嵌入 vs 单条嵌入。
 *
 * 用途：定位「TS 侧 ONNX 嵌入与语料快照里 Python 产出的向量不一致」的根因。
 *
 * 假设 A：批量推理时的 padding + attention_mask 处理有问题
 *         （短文本被 pad 到 512，掩码没被正确应用 → CLS 表示被 padding 位污染）。
 * 检验：同一条文本分别用 batch=1（无 padding）与 batch=N（有 padding）嵌入，
 *       比较两者与快照向量的余弦。若单条 ≈ 1.000000 而批量明显偏低 → 假设 A 成立。
 *
 * 假设 B：长文本的截断口径与 Python 不一致。
 * 检验：打印每条文本的**实际 token 数**（未截断）与余弦，
 *       看偏差是否只出现在 token 数 > 512 的条目上。
 *
 * 用法：node tools/probe-embed-batch.ts --corpus corpus/yanbao-head --limit 12
 */

import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

import { AutoModel, AutoTokenizer, env } from '@huggingface/transformers';

import type { ChunkRecord } from '../packages/core/src/types.ts';

const REPO_ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const MODEL_DIR = 'models/bge-small-zh-v1.5';

function parseArgs(argv: string[]): { corpus: string; limit: number } {
  const args = { corpus: 'corpus/yanbao-head', limit: 12 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--corpus' && argv[i + 1]) {
      args.corpus = argv[i + 1]!;
      i += 1;
    } else if (argv[i] === '--limit' && argv[i + 1]) {
      args.limit = Number(argv[i + 1]);
      i += 1;
    }
  }
  return args;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i]! * b[i]!;
  return dot;
}

function l2Normalize(v: number[]): number[] {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s);
  return v.map((x) => x / n);
}

/** 从 Tensor / 嵌套数组里取出 [batch][seq][hidden] */
function toHidden(raw: unknown): number[][][] {
  if (Array.isArray(raw)) return raw as number[][][];
  const t = raw as { dims?: number[]; data?: ArrayLike<number> };
  const dims = t.dims ?? [];
  const data = t.data;
  if (!dims.length || !data) throw new Error('无法解析模型输出');
  const [b, s, h] = dims as [number, number, number];
  const out: number[][][] = [];
  for (let bi = 0; bi < b; bi += 1) {
    const rows: number[][] = [];
    for (let si = 0; si < s; si += 1) {
      const row: number[] = new Array<number>(h);
      for (let hi = 0; hi < h; hi += 1) row[hi] = data[(bi * s + si) * h + hi]!;
      rows.push(row);
    }
    out.push(rows);
  }
  return out;
}

async function loadHead(corpusDir: string, limit: number): Promise<ChunkRecord[]> {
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
    if (idx < 1) continue;
    out.push(rec);
    if (out.length >= limit) break;
  }
  lines.close();
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  const modelPath = `${REPO_ROOT}${MODEL_DIR}`;
  const manifest = JSON.parse(await readFile(`${args.corpus}/manifest.json`, 'utf8')) as {
    embed: { model: string; dim: number };
  };

  const records = await loadHead(args.corpus, args.limit);
  const tokenizer = await AutoTokenizer.from_pretrained(modelPath, { local_files_only: true });
  const model = await AutoModel.from_pretrained(modelPath, {
    dtype: 'fp32',
    local_files_only: true,
  });

  const texts = records.map((r) => r.text);

  // ① 批量（padding=true）
  const batched = tokenizer(texts, { padding: true, truncation: true, max_length: 512 });
  const batchedOut = toHidden((await model(batched)).last_hidden_state);
  const batchedVecs = batchedOut.map((rows) => l2Normalize(rows[0]!));

  // ② 单条（batch=1，无 padding）
  const singleVecs: number[][] = [];
  const tokenCounts: number[] = [];
  for (const text of texts) {
    const one = tokenizer([text], { padding: false, truncation: false });
    const ids = (one as unknown as { input_ids?: number[][] }).input_ids?.[0] ?? [];
    tokenCounts.push(ids.length);
    const truncated = tokenizer([text], { padding: false, truncation: true, max_length: 512 });
    const out = toHidden((await model(truncated)).last_hidden_state);
    singleVecs.push(l2Normalize(out[0]![0]!));
  }

  console.log(`[probe] ${records.length} 条正文 chunk；模型 ${manifest.embed.model} dim=${manifest.embed.dim}`);
  console.log('');
  console.log('  #  chars  tokens(raw)  batchedCos  singleCos  lowerCos  lowerStripCos');
  let sumB = 0;
  let sumS = 0;
  let sumL = 0;
  let sumT = 0;
  for (let i = 0; i < records.length; i += 1) {
    const py = records[i]!.vector!;
    const cb = cosine(batchedVecs[i]!, py);
    const cs = cosine(singleVecs[i]!, py);
    const cbv = cosine(singleVecs[i]!, batchedVecs[i]!);
    sumB += cb;
    sumS += cs;
    // ③ 小写化变体：ST 侧 sentence_bert_config.json 写着 do_lower_case=true，
    //    而官方 tokenizer_config.json 是 false —— 若 Python 侧实际做了小写化，
    //    小写化后再嵌入应与快照向量几乎一致。
    const lowerInput = tokenizer([texts[i]!.toLowerCase()], {
      padding: false,
      truncation: true,
      max_length: 512,
    });
    const lowerOut = toHidden((await model(lowerInput)).last_hidden_state);
    const cl = cosine(l2Normalize(lowerOut[0]![0]!), py);
    sumL += cl;
    // ④ 小写化 + 去变音符号：HF BertTokenizer 在 do_lower_case=true 时
    //    strip_accents 默认跟随 → NFD 分解后去掉组合记号。
    const stripped = texts[i]!
      .toLowerCase()
      .normalize('NFD')
      .replace(/\p{Mn}/gu, '');
    const stripInput = tokenizer([stripped], {
      padding: false,
      truncation: true,
      max_length: 512,
    });
    const stripOut = toHidden((await model(stripInput)).last_hidden_state);
    const cst = cosine(l2Normalize(stripOut[0]![0]!), py);
    sumT += cst;
    console.log(
      `  #${String(i).padStart(2)} ${String(records[i]!.text.length).padStart(6)} ` +
        `${String(tokenCounts[i]).padStart(8)}  ${cb.toFixed(6)}  ${cs.toFixed(6)}  ${cl.toFixed(6)}  ${cst.toFixed(6)}`,
    );
  }
  console.log('');
  console.log(`[probe] batched 均值余弦 = ${(sumB / records.length).toFixed(6)}`);
  console.log(`[probe] single  均值余弦 = ${(sumS / records.length).toFixed(6)}`);
  console.log(`[probe] lower   均值余弦 = ${(sumL / records.length).toFixed(6)}`);
  console.log(`[probe] lower+strip 均值余弦 = ${(sumT / records.length).toFixed(6)}`);
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
