/**
 * 切块契约（契约 §5）—— 与 `yanbao-mcp/yanbao/extractor.py:chunk_text` 等价。
 *
 * 基准实现是 Python 侧的 yanbao 切块器；本文件是等价移植，
 * 边界一致性由 `fixtures/chunk-parity.json` 锁定。
 *
 * 所有长度都是 **码点数**。
 */

import { codePointLength, pyStrip, sliceCodePoints, toCodePoints } from './contract.ts';

export const DEFAULT_CHUNK_SIZE = 512;
export const DEFAULT_CHUNK_OVERLAP = 64;

/** 与 yanbao 的 `_split_long` 相同的分隔符优先级 */
const SEPARATORS = ['\n', '。', '！', '？', '；', '，', '. ', ' '];

type Segment = { text: string; sep: string };

/** 在码点数组里找子序列最后一次出现的起始下标（-1 表示没有） */
function lastIndexOfSeq(haystack: string[], needle: string[]): number {
  if (needle.length === 0) return -1;
  const limit = haystack.length - needle.length;
  for (let i = limit; i >= 0; i -= 1) {
    let ok = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

/** 把超长段落切成不超过 limit 个码点的片段，优先在句读处断开 */
export function splitLong(text: string, limit: number): string[] {
  if (codePointLength(text) <= limit) return [text];

  const pieces: string[] = [];
  let remaining = toCodePoints(text);
  while (remaining.length > limit) {
    const window = remaining.slice(0, limit);
    let cut = 0;
    for (const sep of SEPARATORS) {
      const needle = toCodePoints(sep);
      const idx = lastIndexOfSeq(window, needle);
      if (idx > Math.floor(limit / 2)) {
        cut = idx + needle.length;
        break;
      }
    }
    if (cut <= 0) cut = limit;
    const piece = pyStrip(remaining.slice(0, cut).join(''));
    if (piece) pieces.push(piece);
    remaining = remaining.slice(cut);
  }

  const tail = pyStrip(remaining.join(''));
  if (tail) pieces.push(tail);
  return pieces;
}

/** 渲染成 chunk 文本：第一个片段的前导分隔符被丢弃 */
export function render(segments: Segment[]): { text: string; length: number } {
  if (segments.length === 0) return { text: '', length: 0 };
  const parts: string[] = [segments[0]!.text];
  for (const seg of segments.slice(1)) {
    parts.push(seg.sep);
    parts.push(seg.text);
  }
  const text = parts.join('');
  return { text, length: codePointLength(text) };
}

/** 从上一 chunk 尾部取若干片段作为重叠 */
export function buildOverlap(
  prevSegments: Segment[],
  budget: number,
  maxOverlap: number,
): Segment[] {
  if (maxOverlap <= 0 || prevSegments.length === 0 || budget <= 0) return [];

  const overlap: Segment[] = [];
  let textLen = 0;
  let contrib = 0;
  for (let i = prevSegments.length - 1; i >= 0; i -= 1) {
    const seg = prevSegments[i]!;
    const delta = codePointLength(seg.text) + (overlap.length > 0 ? codePointLength(overlap[0]!.sep) : 0);
    if (contrib + delta > budget) break;
    if (textLen + codePointLength(seg.text) > maxOverlap) break;
    overlap.unshift(seg);
    contrib += delta;
    textLen += codePointLength(seg.text);
  }

  if (overlap.length === 0) {
    const take = Math.min(budget, maxOverlap);
    if (take > 0) {
      const last = prevSegments[prevSegments.length - 1]!;
      overlap.push({ text: sliceCodePoints(last.text, -take), sep: '' });
    }
  }
  return overlap;
}

/**
 * 把文本切成不超过 chunkSize 个码点的块。
 */
export function chunkText(
  text: string,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
  chunkOverlap: number = DEFAULT_CHUNK_OVERLAP,
): { text: string; length: number }[] {
  if (!text) return [];

  const segments: Segment[] = [];
  for (const para of text.split('\n\n')) {
    const trimmed = pyStrip(para);
    if (!trimmed) continue;
    const pieces = splitLong(trimmed, chunkSize);
    pieces.forEach((piece, i) => {
      segments.push({ text: piece, sep: i === 0 ? '\n\n' : '\n' });
    });
  }

  const chunks: { text: string; length: number }[] = [];
  let current: Segment[] = [];
  let currentLen = 0;

  for (const seg of segments) {
    if (current.length === 0) {
      current = [seg];
      currentLen = codePointLength(seg.text);
      continue;
    }

    const candidateLen = currentLen + codePointLength(seg.sep) + codePointLength(seg.text);
    if (candidateLen <= chunkSize) {
      current.push(seg);
      currentLen = candidateLen;
      continue;
    }

    const rendered = render(current);
    chunks.push(rendered);

    const overlap = buildOverlap(
      current,
      chunkSize - codePointLength(seg.sep) - codePointLength(seg.text),
      chunkOverlap,
    );
    current = [...overlap, seg];
    currentLen = render(current).length;
  }

  if (current.length > 0) chunks.push(render(current));

  return chunks;
}
