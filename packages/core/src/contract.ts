/**
 * 检索契约 v1 —— TypeScript 参考实现。
 *
 * 必须与 Python 侧 `tools/py-contract/rag_contract.py` 产生逐字符一致的结果，
 * 规范见 `docs/contracts/retrieval-contract.md`。
 *
 * 约定：
 * - 长度语义是 **Unicode 码点数**，不是 UTF-16 码元。禁止直接用 `String.length`。
 * - 空白处理用显式字符集，禁止用 `\s` 正则或 `trim()`（与 Python 行为不一致）。
 */

import { createHash } from 'node:crypto';

/** 哈希载荷的字段分隔符（契约 §1） */
export const FIELD_SEP = '\u001f';

/** 归一化时要删除的零宽字符（契约 §2 步骤 2） */
const ZERO_WIDTH = new Set(['\u200b', '\u200c', '\u200d', '\ufeff']);

/**
 * 归一化时映射为半角空格的字符（契约 §2 步骤 3）。
 * 显式列举而不是 /\s/u：JS 的 \s 与 Python 的 re.\s 字符集不一致。
 */
const WHITESPACE = new Set([
  '\t', '\n', '\v', '\f', '\r', ' ', '\u0085', '\u00a0',
  '\u1680', '\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005',
  '\u2006', '\u2007', '\u2008', '\u2009', '\u200a', '\u2028', '\u2029',
  '\u202f', '\u205f', '\u3000',
]);

/**
 * Python `str.strip()` 会去掉的空白字符（契约 §5）。
 * 注意：**不含** U+FEFF —— JS 的 `trim()` 会去掉它，与 Python 不一致。
 */
const STRIP = new Set([
  '\t', '\n', '\v', '\f', '\r', ' ', '\u001c', '\u001d', '\u001e', '\u001f',
  '\u0085', '\u00a0', '\u1680', '\u2000', '\u2001', '\u2002', '\u2003', '\u2004',
  '\u2005', '\u2006', '\u2007', '\u2008', '\u2009', '\u200a', '\u2028', '\u2029',
  '\u202f', '\u205f', '\u3000',
]);

/** 按码点切分字符串（避免 UTF-16 码元语义） */
export function toCodePoints(s: string): string[] {
  return Array.from(s);
}

/** 按码点切片 */
export function sliceCodePoints(s: string, start: number, end?: number): string {
  const cps = toCodePoints(s);
  return cps.slice(start, end).join('');
}

/** 码点长度 */
export function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n += 1;
  return n;
}

/** 等价于 Python 的 `str.strip()`（去首尾空白） */
export function pyStrip(s: string): string {
  const cps = toCodePoints(s);
  let start = 0;
  let end = cps.length;
  while (start < end && STRIP.has(cps[start]!)) start += 1;
  while (end > start && STRIP.has(cps[end - 1]!)) end -= 1;
  return cps.slice(start, end).join('');
}

/**
 * 契约 §2 的文本归一化。
 */
export function normalizeText(text: string): string {
  if (!text) return '';
  let s = text.normalize('NFKC');

  // 步骤 2：删除零宽字符
  s = Array.from(s)
    .filter((ch) => !ZERO_WIDTH.has(ch))
    .join('');

  // 步骤 3：空白 → 半角空格
  s = Array.from(s)
    .map((ch) => (WHITESPACE.has(ch) ? ' ' : ch))
    .join('');

  // 步骤 4：连续空格折叠
  s = s.replace(/ +/g, ' ');

  // 步骤 5：去首尾空格（用显式集合，与 Python 一致）
  return pyStrip(s);
}

export interface EmbedSpec {
  model: string;
  version: string;
  quant: string;
  dim: number;
  norm: string;
}

/**
 * 契约 §3：嵌入指纹。
 */
export function embedFp(spec: EmbedSpec): string {
  const payload = [
    spec.model,
    spec.version,
    spec.quant,
    String(spec.dim),
    spec.norm,
  ].join('|');
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 切块参数指纹。
 *
 * 不参与 chunk_id（chunk_id 只由内容派生，见契约 §4），
 * 但要随 advert 广播：切块参数不同 → chunk 文本不同 → 跨节点去重静默失效。
 */
export function chunkerFp(
  chunkSize: number,
  chunkOverlap: number,
  version = 'chunker-v1',
): string {
  const payload = `${version}|${chunkSize}|${chunkOverlap}`;
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 契约 §4：内容寻址 chunk_id。
 */
export function chunkId(domain: string, text: string, embedFpValue: string): string {
  const payload = [domain, normalizeText(text), embedFpValue].join(FIELD_SEP);
  return 'c' + createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 32);
}
