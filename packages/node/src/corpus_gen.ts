/**
 * 合成语料生成器（Phase 0b 测试与演示用）。
 *
 * 为什么不用真实研报语料：本机不跑嵌入模型，无法为真实文本生成向量；
 * Phase 0b 要验证的是**协议闭环**（发现 / 公告 / 查询 / 去重 / 拒答），
 * 而不是召回质量（那是 Phase 1 的事，需要 ≥500 条真实查询 + ground truth）。
 *
 * 生成的快照格式与 `tools/export_corpus.py` 完全一致，
 * 因此 `packages/core` 的 loadCorpus / verify / topK 可以直接吃。
 *
 * 向量结构：每个主题（topic）有一个基向量，chunk 向量 = 归一化(0.8*基向量 + 0.2*噪声)，
 * 于是「按主题检索」有可预期的 top-k，测试断言才稳定。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { chunkId, chunkerFp, embedFp } from '../../core/src/contract.ts';
import type { CorpusManifest, ChunkRecord } from '../../core/src/types.ts';

export interface GenOptions {
  domain: string;
  chunks: number;
  dim: number;
  seed?: number;
  /** 主题数：主题越多，主题内越分散 */
  topics?: number;
  model?: string;
  version?: string;
  quant?: string;
  norm?: string;
  chunkSize?: number;
  chunkOverlap?: number;
  /** 是否生成向量（false → 模拟「语料未向量化」的失败路径） */
  withVectors?: boolean;
}

export interface GenResult {
  dir: string;
  manifest: CorpusManifest;
  records: ChunkRecord[];
  /** 各主题的基向量（构造查询用） */
  topicVectors: number[][];
}

/** mulberry32：小而稳的确定性 PRNG */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function l2Normalize(v: number[]): number[] {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  if (norm === 0) throw new Error('零向量无法归一化');
  return v.map((x) => Number((x / norm).toFixed(6)));
}

const TOPIC_WORDS = [
  '产能扩张', '毛利率', '现金流', '海外收入', '渠道库存', '研发投入',
  '并购重组', '股权激励', '订单能见度', '库存周转',
];

const SENTENCES = [
  '公司公告显示，本报告期营业收入同比增长，盈利质量有所改善。',
  '分析师认为，公司的成本控制能力增强，费用率呈下降趋势。',
  '管理层指引全年资本开支维持不变，行业需求端仍在恢复过程中。',
  '存货与应收账款周转天数变化不大，现金流状况总体稳健。',
  '海外市场贡献了主要增量，本地市场受价格竞争影响略有承压。',
  '公司推进产能升级项目，预计投产后单位成本将进一步下降。',
];

export function generateCorpus(dir: string, opts: GenOptions): GenResult {
  const seed = opts.seed ?? 20261118;
  const topics = opts.topics ?? 10;
  const dim = opts.dim;
  const rng = mulberry32((seed ^ hashSeed(opts.domain)) >>> 0);

  // 主题基向量
  const topicVectors: number[][] = [];
  for (let t = 0; t < topics; t += 1) {
    const raw: number[] = [];
    for (let j = 0; j < dim; j += 1) raw.push(rng() * 2 - 1);
    topicVectors.push(l2Normalize(raw));
  }

  const fp = embedFp({
    model: opts.model ?? 'synthetic-v1',
    version: opts.version ?? '1.0.0',
    quant: opts.quant ?? 'fp32',
    dim,
    norm: opts.norm ?? 'l2',
  });
  const cfp = chunkerFp(opts.chunkSize ?? 512, opts.chunkOverlap ?? 64);

  const records: ChunkRecord[] = [];
  for (let i = 0; i < opts.chunks; i += 1) {
    const topic = i % topics;
    const base = topicVectors[topic]!;
    const raw: number[] = [];
    for (let j = 0; j < dim; j += 1) {
      raw.push(base[j]! * 0.8 + (rng() * 2 - 1) * 0.2);
    }
    const vector = l2Normalize(raw);
    const text =
      `${TOPIC_WORDS[topic % TOPIC_WORDS.length]!}主题第 ${i + 1} 段。` +
      `${SENTENCES[i % SENTENCES.length]!}`;
    const record: ChunkRecord = {
      chunk_id: chunkId(opts.domain, text, fp),
      domain: opts.domain,
      embed_fp: fp,
      text,
      source: { kind: 'synthetic', index: i, topic },
    };
    if (opts.withVectors !== false) record.vector = vector;
    records.push(record);
  }

  const manifest: CorpusManifest = {
    format: 'p2p-rag-corpus',
    format_version: 1,
    domain: opts.domain,
    embed_fp: fp,
    embed: {
      model: opts.model ?? 'synthetic-v1',
      version: opts.version ?? '1.0.0',
      quant: opts.quant ?? 'fp32',
      dim,
      norm: opts.norm ?? 'l2',
    },
    chunker_fp: cfp,
    chunk_size: opts.chunkSize ?? 512,
    chunk_overlap: opts.chunkOverlap ?? 64,
    chunk_count: records.length,
    vector_count: opts.withVectors === false ? 0 : records.length,
    has_vectors: opts.withVectors !== false,
    source: { kind: 'synthetic', generated_at: new Date().toISOString(), seed },
    warnings: [],
  };

  return { dir, manifest, records, topicVectors };
}

/** 把生成的语料写到磁盘（manifest.json + chunks.jsonl + query-vectors.json） */
export async function writeCorpus(dir: string, opts: GenOptions): Promise<GenResult> {
  const result = generateCorpus(dir, opts);
  try {
    await mkdir(dir, { recursive: true });
    const lines = result.records.map((r) => JSON.stringify(r)).join('\n');
    await writeFile(join(dir, 'chunks.jsonl'), `${lines}\n`, 'utf8');
    await writeFile(
      join(dir, 'manifest.json'),
      `${JSON.stringify(result.manifest, null, 2)}\n`,
      'utf8',
    );
    // 查询向量素材：主题基向量 + embed_fp。
    // 供独立进程（gen-vector / query）构造与该语料匹配的查询向量。
    await writeFile(
      join(dir, 'query-vectors.json'),
      `${JSON.stringify(
        {
          domain: opts.domain,
          embed_fp: result.manifest.embed_fp,
          dim: opts.dim,
          topic_vectors: result.topicVectors,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  } catch (err) {
    // 写失败必须**显式报错**并带上目录：静默产出一个半截快照，
    // 后面载入时只会表现为「召回变差」，非常难查。
    throw new Error(
      `写语料快照失败（目录 ${dir}）：${(err as Error).message}` +
        '（若目录里已有半截文件，请删除后重试）',
    );
  }
  return result;
}

/**
 * 构造一个「属于某个主题」的查询向量。
 * 期望命中：该主题下的 chunk（分数最高的是主题内最接近基向量的那些）。
 */
export function topicQueryVector(
  topicVectors: number[][],
  topic: number,
  jitter = 0.05,
  seed = 7,
): number[] {
  const rng = mulberry32((seed * 2654435761) >>> 0);
  const base = topicVectors[topic % topicVectors.length]!;
  const raw: number[] = [];
  for (let j = 0; j < base.length; j += 1) {
    raw.push(base[j]! + (rng() * 2 - 1) * jitter);
  }
  return l2Normalize(raw);
}
