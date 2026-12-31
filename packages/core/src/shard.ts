/**
 * 语料分片口径（Phase 1 评测用）。
 *
 * 真实语料按 **研报（info_code）** 维度切成 N 个分片，每个分片是一个独立的
 * 「域」由一个节点持有；客户端跨域扇出后合并去重（设计 §4.5）。
 *
 * 为什么按研报切而不是按 chunk 切：
 * - 同一篇研报的 chunk 必须落在同一片，否则一次查询会被拆到多个节点，
 *   命中集去重与「多副本一致」的语义会变得不可解释；
 * - 研报是天然的授权与隐私单位（设计 §5.3），按研报切才谈得上「按域授权」。
 *
 * ⚠️ 域名里带着分片序号 → **分片数变了，chunk_id 就会变**
 * （chunk_id = sha256(domain‖text‖embed_fp)）。所以分片数是语料快照的一部分，
 * 改了分片数必须重建语料快照与评测集，不能混用旧快照。
 */

import { createHash } from 'node:crypto';

import { chunkId } from './contract.ts';

/** 分片序号 → 域名（零填充两位，便于排序与肉眼核对） */
export function shardDomain(baseDomain: string, index: number, numShards: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= numShards) {
    throw new Error(`分片序号越界：${index}（共 ${numShards} 片）`);
  }
  return `${baseDomain}/s${String(index).padStart(2, '0')}`;
}

/**
 * info_code → 分片序号。
 *
 * 用 sha256 而不是内置 hash：跨进程、跨机器、跨 Node 版本都稳定
 * （V8 的字符串 hash 会随版本变，绝不能用来定分片归属）。
 */
export function shardIndexOf(infoCode: string, numShards: number): number {
  if (!Number.isInteger(numShards) || numShards <= 0) {
    throw new Error(`分片数必须是正整数，收到 ${numShards}`);
  }
  if (!infoCode) {
    throw new Error('缺少 info_code，无法确定分片归属');
  }
  const digest = createHash('sha256').update(infoCode, 'utf8').digest('hex');
  return Number.parseInt(digest.slice(0, 8), 16) % numShards;
}

/** 分片后的 chunk_id（域参与哈希 → 换域就换 id） */
export function shardChunkId(
  baseDomain: string,
  index: number,
  numShards: number,
  text: string,
  embedFp: string,
): string {
  return chunkId(shardDomain(baseDomain, index, numShards), text, embedFp);
}
