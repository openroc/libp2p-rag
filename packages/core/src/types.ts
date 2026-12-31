/**
 * 语料快照（dump）的数据模型 —— 契约 §6。
 */

import type { EmbedSpec } from './contract.ts';

export interface CorpusManifest {
  format: 'p2p-rag-corpus';
  format_version: number;
  domain: string;
  embed_fp: string;
  embed: EmbedSpec;
  chunker_fp?: string;
  chunk_size?: number;
  chunk_overlap?: number;
  chunk_count: number;
  vector_count: number;
  has_vectors: boolean;
  source: {
    kind: string;
    db_path?: string;
    generated_at?: string;
    [k: string]: unknown;
  };
  warnings?: string[];
}

export interface ChunkRecord {
  chunk_id: string;
  domain: string;
  embed_fp: string;
  text: string;
  vector?: number[];
  source?: Record<string, unknown>;
}

export interface SearchHit {
  chunk_id: string;
  score: number;
  text: string;
  source?: Record<string, unknown>;
}
