/**
 * TS 侧嵌入实现 —— **定案口径**。
 *
 * 语料快照（corpus/yanbao-reports）的向量是 yanbao-mcp 用 sentence-transformers
 * 产出的：`BAAI/bge-small-zh-v1.5`、CLS pooling、L2 归一化、max_seq_length=512。
 * 本模块是 TS 侧跑**同一个模型**的等价实现，产出的向量必须能和快照里的向量对齐，
 * 否则 embed_fp 名义相同、实际口径不同 —— 那正是设计 §5.1 点名的头号静默故障源。
 *
 * 定案口径（每一条都有实测依据，见 docs/p2p-rag-design.md §5.1）：
 *
 * 1. 模型：BAAI/bge-small-zh-v1.5 的 fp32 ONNX 权重（本地目录，禁止联网）。
 * 2. **文本必须先小写化**（等价 Python `str.lower()`），再去变音符号
 *    （NFD 分解后去掉组合记号）。
 *    ⚠️ 这是最容易踩的一步：ST 侧读的是 `sentence_bert_config.json` 里的
 *    `do_lower_case: true`，而官方 `tokenizer_config.json` 写的是 `false`；
 *    Xenova 导出的 tokenizer.json 跟着官方的 `false` 走。
 *    不显式小写化 → 实测余弦只有 0.94~0.99（看着像「差不多」，
 *    实际上已经是另一种口径）；小写化后短 chunk 余弦精确到 1.000000。
 * 3. 分词：max_length=512 截断（与 ST 的 max_seq_length=512 一致）。
 * 4. Pooling：**CLS**（last_hidden_state[:, 0]）。
 *    实测 mean pooling 全线对不上（p50 仅 0.80）。
 * 5. 归一化：L2（与 embed.norm=l2 一致；点积即余弦）。
 *
 * 已知残差：超过 512 token 的长 chunk（yanbao 的切块只按空行断，
 * 单个段落可以远长于 512 字符）两侧都会截断，截断边界略有差异，
 * 实测余弦 0.9986~0.9995 —— 不影响检索排序，但也不能说「逐元素一致」。
 */

import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { AutoModel, AutoTokenizer, env } from '@huggingface/transformers';

/** bge-small-zh-v1.5 的 hidden_size */
export const EMBED_DIM = 512;

/** 分词器的 token 上限（与 ST 的 max_seq_length 一致） */
export const MAX_TOKENS = 512;

/** 批量推理的批大小：512×512 维的隐状态，批太大内存吃紧 */
const DEFAULT_BATCH_SIZE = 32;

/**
 * 等价于 HF BertTokenizer 在 `do_lower_case=true` 时的文本处理：
 * 先小写化，再做 NFD 分解并去掉组合记号（strip_accents 默认跟随 do_lower_case）。
 *
 * 顺序不能换：HF 是 lower() 之后再 strip_accents。
 */
export function normalizeForEmbedding(text: string): string {
  if (!text) return '';
  return text.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
}

/** L2 归一化；模长为 0 时显式报错（不能静默返回零向量） */
export function l2Normalize(vector: number[]): number[] {
  let sum = 0;
  for (const v of vector) sum += v * v;
  const norm = Math.sqrt(sum);
  if (!(norm > 0)) {
    throw new Error('向量模长为 0，无法归一化（嵌入输出异常或输入为空）');
  }
  const out = new Array<number>(vector.length);
  for (let i = 0; i < vector.length; i += 1) out[i] = vector[i]! / norm;
  return out;
}

/** 余弦相似度（两边都已归一化时等价于点积） */
export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new Error(`维度不一致：${a.length} vs ${b.length}`);
  }
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i]! * b[i]!;
  return dot;
}

/** 模型输出的原始结构：可能是嵌套数组，也可能是带 dims/data 的 Tensor */
type RawOutput = {
  last_hidden_state: unknown;
};

export interface EmbedderOptions {
  /** 本地模型目录（**绝对路径**；传模型名会报「tokenizer_config.json was not found」） */
  modelDir: string;
  /** 期望的向量维度，默认 512；不匹配时显式报错 */
  dim?: number;
  /** 批量推理批大小 */
  batchSize?: number;
}

export class Embedder {
  private readonly tokenizer: unknown;
  private readonly model: unknown;
  private readonly dim: number;
  private readonly batchSize: number;

  private constructor(
    tokenizer: unknown,
    model: unknown,
    dim: number,
    batchSize: number,
  ) {
    this.tokenizer = tokenizer;
    this.model = model;
    this.dim = dim;
    this.batchSize = batchSize;
  }

  /**
   * 加载本地模型（离线）。
   *
   * 必须传**绝对路径**：transformers.js 只在本地目录里找 tokenizer.json，
   * 传模型名会去远程解析，而且会报「tokenizer_config.json was not found」。
   */
  static async load(opts: EmbedderOptions): Promise<Embedder> {
    if (!opts.modelDir) throw new Error('必须给出本地模型目录（--model-dir）');
    // 必须是**绝对路径**：transformers.js 把相对路径当模型名去远程解析，
    // 报出来的却是「tokenizer_config.json was not found」——极具误导性。
    // 这里先自己解析 + 校验，错误信息直指真实原因。
    const modelDir = resolve(opts.modelDir);
    if (!existsSync(modelDir) || !statSync(modelDir).isDirectory()) {
      throw new Error(
        `本地模型目录不存在或不是目录：${modelDir}（--model-dir 请给绝对路径）`,
      );
    }
    if (!existsSync(join(modelDir, 'tokenizer.json'))) {
      throw new Error(
        `模型目录 ${modelDir} 里没有 tokenizer.json —— 该目录不是有效的本地模型快照`,
      );
    }
    env.allowRemoteModels = false;
    env.allowLocalModels = true;

    const tokenizer = await AutoTokenizer.from_pretrained(modelDir, {
      local_files_only: true,
    });
    const model = await AutoModel.from_pretrained(modelDir, {
      dtype: 'fp32',
      local_files_only: true,
    });

    const dim = opts.dim ?? EMBED_DIM;
    return new Embedder(tokenizer, model, dim, opts.batchSize ?? DEFAULT_BATCH_SIZE);
  }

  /** 嵌入一批文本，返回已 L2 归一化的向量 */
  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const out: number[][] = [];
    for (let start = 0; start < texts.length; start += this.batchSize) {
      const batch = texts.slice(start, start + this.batchSize);
      out.push(...(await this.embedBatch(batch)));
    }
    return out;
  }

  /** 嵌入单条文本 */
  async embedOne(text: string): Promise<number[]> {
    const [vec] = await this.embed([text]);
    if (!vec) throw new Error('嵌入失败：没有产出向量');
    return vec;
  }

  private async embedBatch(texts: string[]): Promise<number[][]> {
    // 定案口径第 2 步：先小写化 + 去变音符号，再交给分词器
    const normalized = texts.map(normalizeForEmbedding);
    const inputs = (this.tokenizer as {
      (t: string[], o: Record<string, unknown>): { input_ids?: unknown[] };
    })(normalized, { padding: true, truncation: true, max_length: MAX_TOKENS });

    const output = (await (
      this.model as { (i: unknown): Promise<RawOutput> }
    )(inputs)) as RawOutput;

    const hidden = toHidden(output.last_hidden_state);
    return hidden.map((rows) => {
      const cls = rows[0];
      if (!cls) throw new Error('模型输出缺少 CLS 位置，无法做 CLS pooling');
      if (cls.length !== this.dim) {
        throw new Error(`嵌入维度不符：模型输出 ${cls.length}，期望 ${this.dim}`);
      }
      return l2Normalize(cls);
    });
  }
}

/**
 * 把模型输出统一成 [batch][seq][hidden]。
 *
 * transformers.js 返回的是 Tensor（有 dims/data），不是嵌套数组；
 * 直接 .map() 会拿到 Tensor 而不是数组。
 */
function toHidden(raw: unknown): number[][][] {
  if (Array.isArray(raw)) return raw as number[][][];
  const t = raw as { dims?: number[]; data?: ArrayLike<number> };
  const dims = t.dims ?? [];
  const data = t.data;
  if (!dims.length || !data) {
    throw new Error(`无法解析模型输出：dims=${JSON.stringify(dims)}`);
  }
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
