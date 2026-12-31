/**
 * 本地语料索引（Phase 0a 基线）。
 *
 * 规模假设：几十万 chunk 以内。向量常驻内存（Float32Array），
 * 检索为暴力余弦（向量已 L2 归一化 → 点积即余弦）。
 * HNSW / IVF-PQ 属于后续阶段，见设计文档 §5.5。
 */

import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

import { chunkId, chunkerFp } from './contract.ts';
import type { ChunkRecord, CorpusManifest, SearchHit } from './types.ts';

export class Corpus {
  readonly manifest: CorpusManifest;
  readonly records: ChunkRecord[];
  private readonly vectors: Float32Array | null;
  /** 向量槽位 → records 下标（部分向量化时两者不是恒等） */
  private readonly slots: Int32Array;
  private readonly dim: number;

  constructor(manifest: CorpusManifest, records: ChunkRecord[]) {
    this.manifest = manifest;
    this.records = records;

    const dim = manifest.embed.dim;
    this.dim = dim;

    const norm = manifest.embed.norm;
    if (norm !== 'l2') {
      // 点积当余弦用，前提是向量已 L2 归一化；其它归一化方式必须显式拒绝，
      // 否则排序会悄悄变成错的（契约 I6：不得静默给出错误结果）。
      throw new Error(
        `暂只支持 L2 归一化的语料快照，当前 embed.norm=${norm}`,
      );
    }

    const withVector: number[] = [];
    for (let i = 0; i < records.length; i += 1) {
      const v = records[i]!.vector;
      if (!Array.isArray(v)) continue;
      if (v.length !== dim) {
        throw new Error(
          `向量维度不一致：chunk ${records[i]!.chunk_id} 为 ${v.length}，期望 ${dim}`,
        );
      }
      withVector.push(i);
    }

    if (withVector.length === 0) {
      this.vectors = null;
      this.slots = new Int32Array(0);
    } else {
      this.vectors = new Float32Array(withVector.length * dim);
      this.slots = new Int32Array(withVector.length);
      withVector.forEach((recordIndex, slot) => {
        this.slots[slot] = recordIndex;
        this.vectors!.set(records[recordIndex]!.vector!, slot * dim);
      });
      this._assertUnitNorm();
    }
  }

  /**
   * 语料向量必须是单位向量：否则「点积 = 余弦」的假设不成立，排序会悄悄变错。
   * 导出端已按 6 位小数四舍五入，容差取 1e-2 足够宽松。
   */
  private _assertUnitNorm(): void {
    const { vectors, slots, dim } = this;
    let worst = 0;
    let worstChunk = '';
    for (let slot = 0; slot < slots.length; slot += 1) {
      const base = slot * dim;
      let sum = 0;
      for (let j = 0; j < dim; j += 1) sum += vectors![base + j]! * vectors![base + j]!;
      const norm = Math.sqrt(sum);
      const deviation = Math.abs(norm - 1);
      if (deviation > worst) {
        worst = deviation;
        worstChunk = this.records[slots[slot]!]!.chunk_id;
      }
    }
    if (worst > 1e-2) {
      throw new Error(
        `语料向量未按 L2 归一化（最大偏差 ${worst.toFixed(4)}，chunk=${worstChunk}）：` +
          '点积不等于余弦，检索排序会失真',
      );
    }
  }

  get hasVectors(): boolean {
    return this.vectors !== null;
  }

  /** 有向量的 chunk 数（可能小于总数：语料只被部分向量化） */
  get vectorCount(): number {
    return this.slots.length;
  }

  get size(): number {
    return this.records.length;
  }

  /**
   * 暴力 top-k。向量已归一化 → 点积即余弦相似度。
   * 无向量时抛出明确错误，不返回空结果（契约 I6）。
   */
  topK(queryVector: number[], k = 10): SearchHit[] {
    if (!this.vectors) {
      throw new Error('语料快照不含向量，无法做向量检索（has_vectors=false）');
    }
    if (queryVector.length !== this.dim) {
      throw new Error(
        `查询向量维度不匹配：${queryVector.length}，期望 ${this.dim}`,
      );
    }
    for (let j = 0; j < queryVector.length; j += 1) {
      const v = queryVector[j]!;
      if (!Number.isFinite(v)) {
        throw new Error(`查询向量第 ${j} 维不是有限数：${v}`);
      }
    }

    // 查询向量归一化：语料向量是单位向量，点积除以 ||q|| 才是真正的余弦
    let qNorm = 0;
    for (let j = 0; j < queryVector.length; j += 1) qNorm += queryVector[j]! * queryVector[j]!;
    qNorm = Math.sqrt(qNorm);
    if (qNorm === 0) {
      throw new Error('查询向量模长为 0，无法计算相似度');
    }
    const query = new Float32Array(this.dim);
    for (let j = 0; j < this.dim; j += 1) query[j] = queryVector[j]! / qNorm;

    const scored: SearchHit[] = [];
    const { records, vectors, slots, dim } = this;
    // 按槽位遍历：部分向量化时 slots[slot] 才是 records 下标
    for (let slot = 0; slot < slots.length; slot += 1) {
      const recordIndex = slots[slot]!;
      const base = slot * dim;
      let dot = 0;
      for (let j = 0; j < dim; j += 1) dot += query[j]! * vectors![base + j]!;
      scored.push({
        chunk_id: records[recordIndex]!.chunk_id,
        score: dot,
        text: records[recordIndex]!.text,
        source: records[recordIndex]!.source,
      });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, k);
  }

  /**
   * 校验快照自洽性：逐条重算 chunk_id 并比对。
   * 返回不一致明细；空数组表示通过。
   */
  verify(): {
    checked: number;
    mismatches: { chunk_id: string; expected: string; actual: string }[];
    embedFpMismatch: number;
    chunkerFpMismatch: boolean;
    manifestMismatches: string[];
  } {
    const mismatches: { chunk_id: string; expected: string; actual: string }[] = [];
    let embedFpMismatch = 0;
    for (const record of this.records) {
      if (record.embed_fp !== this.manifest.embed_fp) embedFpMismatch += 1;
      const expected = chunkId(record.domain, record.text, record.embed_fp);
      if (expected !== record.chunk_id) {
        mismatches.push({
          chunk_id: record.chunk_id,
          expected,
          actual: record.chunk_id,
        });
      }
    }

    // 切块指纹自检：manifest 声明的 chunker_fp 必须与本地参数算出的一致
    let chunkerFpMismatch = false;
    const { chunker_fp: declared, chunk_size: size, chunk_overlap: overlap } = this.manifest;
    if (declared && size !== undefined && overlap !== undefined) {
      chunkerFpMismatch = chunkerFp(size, overlap) !== declared;
    }

    // manifest 声明值与实际载入内容必须一致（防止快照被截断/拼接后仍"自洽"）
    const manifestMismatches: string[] = [];
    if (!declared || size === undefined || overlap === undefined) {
      // 缺切块参数 → chunker_fp 无法校验，必须显式报出来，不能当成"通过"
      manifestMismatches.push(
        'manifest 缺少 chunker_fp / chunk_size / chunk_overlap，切块参数无法校验',
      );
    }
    if (this.manifest.chunk_count !== this.records.length) {
      manifestMismatches.push(
        `chunk_count 声明 ${this.manifest.chunk_count}，实际载入 ${this.records.length}`,
      );
    }
    if (this.manifest.vector_count !== this.vectorCount) {
      manifestMismatches.push(
        `vector_count 声明 ${this.manifest.vector_count}，实际 ${this.vectorCount}`,
      );
    }
    if (this.manifest.has_vectors !== this.hasVectors) {
      manifestMismatches.push(
        `has_vectors 声明 ${this.manifest.has_vectors}，实际 ${this.hasVectors}`,
      );
    }

    return {
      checked: this.records.length,
      mismatches,
      embedFpMismatch,
      chunkerFpMismatch,
      manifestMismatches,
    };
  }
}

/**
 * 从目录读取 manifest.json + chunks.jsonl
 *
 * chunks.jsonl 用**流式**逐行读取：全量真实语料约 4 GB，
 * `readFile` 会撞上 Node 的 2 GiB buffer 上限而直接失败。
 */
export async function loadCorpus(dir: string): Promise<Corpus> {
  let manifestRaw: string;
  try {
    manifestRaw = await readFile(join(dir, 'manifest.json'), 'utf8');
  } catch (err) {
    // 读失败必须**带上下文**地报出来：裸 ENOENT 看不出是哪个语料目录出了问题
    throw new Error(
      `读取语料快照失败：${join(dir, 'manifest.json')} 读不出来（${(err as Error).message}）`,
    );
  }
  let manifest: CorpusManifest;
  try {
    manifest = JSON.parse(manifestRaw) as CorpusManifest;
  } catch (err) {
    throw new Error(
      `语料快照 ${dir}/manifest.json 不是合法 JSON：${(err as Error).message}`,
    );
  }
  if (manifest.format !== 'p2p-rag-corpus') {
    throw new Error(`不是 p2p-rag 语料快照：${manifest.format}`);
  }

  const records: ChunkRecord[] = [];
  let input: ReturnType<typeof createReadStream>;
  try {
    input = createReadStream(join(dir, 'chunks.jsonl'), { encoding: 'utf8' });
  } catch (err) {
    throw new Error(
      `读取语料快照失败：${join(dir, 'chunks.jsonl')} 打不开（${(err as Error).message}）`,
    );
  }
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        records.push(JSON.parse(trimmed) as ChunkRecord);
      } catch (err) {
        throw new Error(
          `语料快照 ${dir}/chunks.jsonl 第 ${records.length + 1} 行不是合法 JSON：${(err as Error).message}`,
        );
      }
    }
  } catch (err) {
    // 截断 / 拼接 / 编码错误都会在这里冒出来 → 必须显式报错，
    // 不能返回一个「少了几条」的语料（那会让召回静默变差）。
    if ((err as Error).message.includes('不是合法 JSON')) throw err;
    throw new Error(
      `读取语料快照失败：${dir}/chunks.jsonl 读取中断（${(err as Error).message}）`,
    );
  }
  return new Corpus(manifest, records);
}
