/**
 * 通用语料导入：把**第三方自带的 RAG 语料**变成合规的 p2p-rag 语料快照。
 *
 * 为什么要有这个模块：
 *   仓库里原本只有两条产出快照的路径 ——
 *     - `tools/export_corpus.py`：只吃 yanbao-mcp 的 SQLite（第三方 peer 没有这个库）；
 *     - `gen-corpus`：只产合成语料（测拓扑用，不是真语料）。
 *   外部 peer 想把自己的 RAG 语料挂到这张 P2P 网上，原先**没有任何受支持的路径**：
 *   手写 manifest.json / chunks.jsonl 很容易踩三类坑（chunk_id 算错、embed_fp 对不上、
 *   切块参数缺失），而这三类坑里有两类会让节点**拒绝对外服务**。
 *
 * 本模块提供两种输入形态：
 *   1. `--records <file.jsonl>`：第三方**自己切好块**的记录，每行
 *      `{"text": "...", "vector": [ ... ], "source": { ... }}`（vector 可选）。
 *      适用于对方用的是自己的嵌入模型、自己切的块。
 *   2. `--docs <dir>`：第三方**只给原始文档**（.md/.txt），本工具按仓库的
 *      chunker-v1 切块，并可用本地模型（`--model-dir`）补向量。
 *
 * 关键不变量（与 `packages/core/src/index.ts` 的 Corpus.verify 对齐）：
 *   - `chunk_id` 一律由 `chunkId(domain, normalize(text), embed_fp)` 重算，不接受外部给定；
 *   - `embed_fp` 一律由 `embedFp(embed 规格)` 推导，不接受外部给定；
 *   - `chunker_fp` 一律由 `chunkerFp(chunk_size, chunk_overlap)` 推导；
 *   - 向量必须是 L2 单位向量（容差 1e-2），否则显式归一化并记录 warning。
 *
 * ⚠️ 诚实边界：`records` 模式**不重新切块**，所以 `chunk_size / chunk_overlap /
 *   chunker_fp` 只是「导入方声明的切块参数」，本工具无法校验它是否与对方真实切块一致。
 *   这一点会写进 manifest.warnings —— 不能把声明当成已验证。
 *   （跨 peer 的内容去重靠 chunk_id，chunk_id 只由 内容+域+embed_fp 决定，
 *     所以切块方式不同的两个 peer 不会互相误去重，只会各自成条。）
 */

import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, relative } from 'node:path';

import { chunkText } from '../../core/src/chunking.ts';
import { chunkId, chunkerFp, embedFp, type EmbedSpec } from '../../core/src/contract.ts';
import type { ChunkRecord, CorpusManifest } from '../../core/src/types.ts';

/** 导入方的一条原始记录 */
export interface ImportRecord {
  text: string;
  vector?: number[];
  source?: Record<string, unknown>;
}

export interface ImportOptions {
  /** 域名（参与 chunk_id 哈希，换域即换 id） */
  domain: string;
  /** 嵌入规格 —— embed_fp 由它推导 */
  embed: EmbedSpec;
  /** 声明的切块参数 —— chunker_fp 由它推导 */
  chunkSize: number;
  chunkOverlap: number;
  /** 这次导入是否真的执行了切块（records 模式为 false → 切块参数只是声明值） */
  chunkingApplied: boolean;
  /** 最多导入多少块（0 = 不限） */
  limit?: number;
  /** 写进 manifest.source 的附加信息 */
  source?: Record<string, unknown>;
}

export interface ImportResult {
  manifest: CorpusManifest;
  records: ChunkRecord[];
  warnings: string[];
}

/** 单位向量判定容差（与 Corpus._assertUnitNorm 一致） */
const UNIT_NORM_TOLERANCE = 1e-2;

/** 文档模式默认读取的扩展名 */
export const DEFAULT_DOC_EXTENSIONS = ['.md', '.markdown', '.txt', '.text'];

/**
 * L2 归一化。返回归一化后的向量与归一化前的模长偏差。
 * 模长为 0 → 显式报错（不能静默产出一个零向量）。
 */
export function normalizeVector(vector: number[]): { vector: number[]; deviation: number } {
  let sum = 0;
  for (const v of vector) {
    if (!Number.isFinite(v)) throw new Error(`向量含有非有限数：${v}`);
    sum += v * v;
  }
  const norm = Math.sqrt(sum);
  if (!(norm > 0)) throw new Error('向量模长为 0，无法归一化（嵌入输出异常或输入为空）');
  const out = new Array<number>(vector.length);
  for (let i = 0; i < vector.length; i += 1) out[i] = vector[i]! / norm;
  return { vector: out, deviation: Math.abs(norm - 1) };
}

/**
 * 由原始记录构造快照（内存内）。
 *
 * 校验不过就抛错 —— 宁可导入失败，也不要产出一份「看着能用、其实不自洽」的快照：
 * 那类快照在 serve 时会被拒，但更糟的情况是它先被人当成权威数据用。
 */
export function buildSnapshot(records: ImportRecord[], options: ImportOptions): ImportResult {
  const warnings: string[] = [];
  const fp = embedFp(options.embed);
  const limit = options.limit && options.limit > 0 ? options.limit : undefined;

  const out: ChunkRecord[] = [];
  let vectorCount = 0;
  let renormalized = 0;
  let worstDeviation = 0;

  for (let i = 0; i < records.length; i += 1) {
    if (limit !== undefined && out.length >= limit) break;
    const rec = records[i]!;
    if (typeof rec.text !== 'string' || rec.text.length === 0) {
      throw new Error(`第 ${i + 1} 条记录没有非空 text 字段`);
    }

    let vector: number[] | undefined;
    if (rec.vector !== undefined) {
      if (!Array.isArray(rec.vector)) {
        throw new Error(`第 ${i + 1} 条记录的 vector 不是数组`);
      }
      if (rec.vector.length !== options.embed.dim) {
        throw new Error(
          `第 ${i + 1} 条记录的向量维度是 ${rec.vector.length}，与 embed.dim=${options.embed.dim} 不一致`,
        );
      }
      const normed = normalizeVector(rec.vector);
      vector = normed.vector;
      vectorCount += 1;
      if (normed.deviation > UNIT_NORM_TOLERANCE) {
        renormalized += 1;
        worstDeviation = Math.max(worstDeviation, normed.deviation);
      }
    }

    const record: ChunkRecord = {
      // chunk_id 一律重算，不接受外部给定（外部给的 id 无法证明与内容一致）
      chunk_id: chunkId(options.domain, rec.text, fp),
      domain: options.domain,
      embed_fp: fp,
      text: rec.text,
    };
    if (vector) record.vector = vector;
    if (rec.source) record.source = rec.source;
    out.push(record);
  }

  if (out.length === 0) throw new Error('没有导入任何记录（语料为空）');

  if (renormalized > 0) {
    warnings.push(
      `${renormalized} 条向量未按 L2 归一化（最大模长偏差 ${worstDeviation.toFixed(4)} > ${UNIT_NORM_TOLERANCE}），` +
        '已显式归一化；点积即余弦的前提由此恢复',
    );
  }
  if (!options.chunkingApplied) {
    warnings.push(
      '切块参数（chunk_size/chunk_overlap/chunker_fp）由导入方声明，本次导入未重新切块、无法校验；' +
        '声明值与对方真实切块是否一致由导入方负责',
    );
  }
  if (vectorCount === 0) {
    warnings.push(
      '快照不含向量（has_vectors=false）：节点可以启动，但任何检索请求都会被显式拒答（no_vectors），' +
        '不会静默返回空命中',
    );
  } else if (vectorCount < out.length) {
    warnings.push(
      `向量覆盖率 ${(vectorCount / out.length).toFixed(4)}（${vectorCount}/${out.length}）：` +
        '部分块没有向量，检索只会命中带向量的块',
    );
  }

  const manifest: CorpusManifest = {
    format: 'p2p-rag-corpus',
    format_version: 1,
    domain: options.domain,
    embed_fp: fp,
    embed: options.embed,
    chunker_fp: chunkerFp(options.chunkSize, options.chunkOverlap),
    chunk_size: options.chunkSize,
    chunk_overlap: options.chunkOverlap,
    chunk_count: out.length,
    vector_count: vectorCount,
    has_vectors: vectorCount > 0,
    source: {
      kind: 'third-party-import',
      generated_at: new Date().toISOString(),
      ...(options.source ?? {}),
    },
    warnings,
  };

  return { manifest, records: out, warnings };
}

/**
 * 读取 records 模式的输入文件（JSONL，每行一条记录）。
 * 逐行流式读，坏行必须报出**行号**（不能默默跳过）。
 */
export async function readRecordsFile(path: string): Promise<ImportRecord[]> {
  const out: ImportRecord[] = [];
  const lines = createInterface({
    input: createReadStream(path, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  let lineNo = 0;
  for await (const line of lines) {
    lineNo += 1;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`${path} 第 ${lineNo} 行不是合法 JSON：${(err as Error).message}`);
    }
    const rec = parsed as ImportRecord;
    if (typeof rec?.text !== 'string') {
      throw new Error(`${path} 第 ${lineNo} 行缺少 text 字段`);
    }
    out.push(rec);
  }
  return out;
}

/** 递归列出目录下的文档文件（按相对路径排序，保证可重复） */
export async function listDocFiles(
  dir: string,
  extensions: string[] = DEFAULT_DOC_EXTENSIONS,
): Promise<string[]> {
  const found: string[] = [];
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (extensions.some((ext) => lower.endsWith(ext))) found.push(full);
      }
    }
  }
  const info = await stat(dir);
  if (!info.isDirectory()) throw new Error(`--docs 指向的不是目录：${dir}`);
  await walk(dir);
  return found.sort();
}

/**
 * 读取 docs 模式：读文档 → 按 chunker-v1 切块 → 每块一条记录（无向量）。
 * 向量由调用方用本地模型补（见 CLI 的 --model-dir 分支）。
 */
export async function readDocsDir(
  dir: string,
  chunkSize: number,
  chunkOverlap: number,
  extensions: string[] = DEFAULT_DOC_EXTENSIONS,
): Promise<ImportRecord[]> {
  const files = await listDocFiles(dir, extensions);
  if (files.length === 0) {
    throw new Error(`目录 ${dir} 里没有可导入的文档（扩展名：${extensions.join(' / ')}）`);
  }
  const out: ImportRecord[] = [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    const rel = relative(dir, file);
    const chunks = chunkText(text, chunkSize, chunkOverlap);
    if (chunks.length === 0) continue;
    chunks.forEach((chunk, index) => {
      out.push({
        text: chunk.text,
        source: { file: rel, chunk_index: index },
      });
    });
  }
  if (out.length === 0) throw new Error(`目录 ${dir} 里的文档切块后为空`);
  return out;
}

/**
 * 写快照：manifest.json + chunks.jsonl。
 * 先写 .tmp 再改名 —— 避免中途失败留下半份快照（那会让人误以为语料是完整的）。
 */
export async function writeSnapshot(
  dir: string,
  manifest: CorpusManifest,
  records: ChunkRecord[],
): Promise<void> {
  await mkdir(dir, { recursive: true });
  const chunksPath = join(dir, 'chunks.jsonl');
  const tmpPath = `${chunksPath}.tmp`;
  const handle = await open(tmpPath, 'w');
  try {
    for (const record of records) {
      await handle.write(Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'));
    }
  } finally {
    await handle.close();
  }
  const { rename } = await import('node:fs/promises');
  await rename(tmpPath, chunksPath);

  const manifestPath = join(dir, 'manifest.json');
  const manifestTmp = `${manifestPath}.tmp`;
  const mh = await open(manifestTmp, 'w');
  try {
    await mh.write(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'));
  } finally {
    await mh.close();
  }
  await rename(manifestTmp, manifestPath);
}
