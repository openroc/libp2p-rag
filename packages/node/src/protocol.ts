/**
 * 节点间协议（Phase 0b）。
 *
 * - 查询平面：`/p2p-rag/search/1.0.0`（yamux 多路复用流，单请求单响应）
 * - 公告平面：gossipsub topic `/rag/d/<sha256(domain)[:32]>`（域名单哈希化，避免 gossip 泄露兴趣）
 *
 * 设计口径见 docs/p2p-rag-design.md §4.1 / §4.3 / §4.4。
 */

import { createHash, randomBytes } from 'node:crypto';

/** 查询协议 id（带 semver，支持滚动升级） */
export const PROTOCOL_ID = '/p2p-rag/search/1.0.0';

/** 公告 topic 前缀；完整 topic = 前缀 + domain_h */
export const ADVERT_TOPIC_PREFIX = '/rag/d/';

/** 单条消息上限（防止恶意 peer 用超大帧打爆内存） */
export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

/** 域哈希：sha256(domain) 前 32 位十六进制 */
export function domainHash(domain: string): string {
  return createHash('sha256').update(domain, 'utf8').digest('hex').slice(0, 32);
}

/** 由域哈希得到公告 topic */
export function advertTopic(domainH: string): string {
  return `${ADVERT_TOPIC_PREFIX}${domainH}`;
}

/** 判断 topic 是否是本方案的公告 topic */
export function isAdvertTopic(topic: string): boolean {
  return topic.startsWith(ADVERT_TOPIC_PREFIX);
}

/** 随机 nonce（防重放；每次请求一个） */
export function randomNonce(): string {
  return randomBytes(16).toString('hex');
}

/**
 * 响应模式：决定服务端回多少内容（设计 §5.2 的模式 A / 模式 B）。
 *
 * - `full`（模式 B 现状）：回原文。客户端能重算 chunk_id 做内容级校验，
 *   但**原文出了持有方节点**，与 §4.1「数据平面永不出域」冲突，且字节是最大头。
 * - `snippet`（模式 B 精简）：回 id + score + 短摘要（≤ SNIPPET_MAX_BYTES）。
 *   原文以摘要形式出域，客户端有内容可展示，但**无法**重算 chunk_id。
 * - `idscore`（模式 A）：只回 id + score。原文完全不出域，字节最小；
 *   命中集合的完整性由**回执签名**覆盖（回执签的是 chunk_id + score 摘要）。
 */
export const ResponseMode = {
  Full: 'full',
  Snippet: 'snippet',
  Idscore: 'idscore',
} as const;

export type ResponseModeValue = (typeof ResponseMode)[keyof typeof ResponseMode];

/** 全部合法响应模式 */
export const RESPONSE_MODES: readonly ResponseModeValue[] = [
  ResponseMode.Full,
  ResponseMode.Snippet,
  ResponseMode.Idscore,
];

/** 缺省模式：full —— 老客户端不传该字段时，服务端维持「回原文」的旧行为 */
export const DEFAULT_RESPONSE_MODE: ResponseModeValue = ResponseMode.Full;

/** 摘要模式下的摘要字节上限（设计 §5.2「短摘要 200–400B」） */
export const SNIPPET_MAX_BYTES = 300;

/**
 * 截断成短摘要。
 *
 * 长度语义按 **Unicode 码点**（与全项目一致），字节上限按 UTF-8 字节数计。
 * 截断点不能切开代理对（emoji 等），末尾补 '…'。
 */
export function makeSnippet(text: string, maxBytes: number = SNIPPET_MAX_BYTES): string {
  if (maxBytes <= 0) throw new Error(`摘要字节上限必须为正整数，收到 ${maxBytes}`);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;

  const ellipsis = '…'; // U+2026，UTF-8 占 3 字节
  const budget = maxBytes - Buffer.byteLength(ellipsis, 'utf8');
  if (budget <= 0) return ellipsis;

  let out = '';
  let used = 0;
  // Array.from 按码点切分（不会把代理对拆成两半）
  for (const cp of Array.from(text)) {
    const size = Buffer.byteLength(cp, 'utf8');
    if (used + size > budget) break;
    out += cp;
    used += size;
  }
  return `${out}${ellipsis}`;
}

export interface SearchRequest {
  v: 1;
  nonce: string;
  /** 目标域哈希（不传明文域名，减少查询语义泄露） */
  domain_h: string;
  /** 查询方使用的嵌入指纹；不匹配服务端必须拒答 */
  embed_fp: string;
  chunker_fp: string;
  dim: number;
  k: number;
  /** 查询向量（Tier0：明文向量发给持有方） */
  q: number[];
  /** 客户端给服务端的时间预算（毫秒） */
  deadline_ms: number;
  /**
   * 响应模式（可选，缺省 full）。
   *
   * 向后兼容：字段缺失 → full（旧行为）；老服务端忽略该字段 → 多回一点字节，不影响正确性。
   */
  response_mode?: ResponseModeValue;
}

export interface WireHit {
  chunk_id: string;
  score: number;
  /**
   * 命中文本。
   *
   * - `full` 模式：完整原文（客户端可用它重算 chunk_id）
   * - `snippet` 模式：截断摘要（**不能**用来重算 chunk_id）
   * - `idscore` 模式：**不出现该字段**（原文不出域）
   */
  text?: string;
}

export interface Receipt {
  alg: 'ed25519';
  /** 该域 chunk_id 集合的 Merkle 根 */
  root: string;
  count: number;
  /** 命中集合摘要 */
  digest: string;
  /** 签名（base64），由节点身份私钥签出 → 与 PeerID 绑定 */
  sig: string;
}

export interface SearchOk {
  v: 1;
  nonce: string;
  ok: true;
  served_domain_h: string;
  embed_fp: string;
  chunker_fp: string;
  hits: WireHit[];
  receipt: Receipt;
  server_ms: number;
}

export interface SearchError {
  v: 1;
  nonce: string;
  ok: false;
  error: {
    code: string;
    message: string;
  };
}

export type SearchResponse = SearchOk | SearchError;

/** 错误码（服务端显式失败，绝不静默返回空命中） */
export const ErrorCode = {
  BadRequest: 'bad_request',
  EmbedFpMismatch: 'embed_fp_mismatch',
  DomainNotServed: 'domain_not_served',
  NoVectors: 'no_vectors',
  NoCorpus: 'no_corpus',
  Internal: 'internal_error',
} as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeMessage(obj: unknown): Uint8Array {
  const bytes = encoder.encode(JSON.stringify(obj));
  if (bytes.byteLength > MAX_MESSAGE_BYTES) {
    throw new Error(`消息超过上限：${bytes.byteLength} > ${MAX_MESSAGE_BYTES}`);
  }
  return bytes;
}

export function decodeMessage<T>(bytes: Uint8Array): T {
  if (bytes.byteLength > MAX_MESSAGE_BYTES) {
    throw new Error(`消息超过上限：${bytes.byteLength} > ${MAX_MESSAGE_BYTES}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch (err) {
    throw new Error(`消息不是合法 JSON：${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('消息不是对象');
  }
  return parsed as T;
}

/**
 * 命中集合摘要：按 chunk_id 排序后拼接。
 * 回执签名覆盖它 → 篡改命中集合（改 id / 改分数 / 增删条目）都会让验签失败。
 */
export function hitsDigest(hits: WireHit[]): string {
  const lines = [...hits]
    .map((h) => `${h.chunk_id}:${h.score.toFixed(6)}`)
    .sort();
  return createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
}

/** 请求体校验：返回错误原因（null 表示通过） */
export function validateRequest(req: unknown): string | null {
  if (typeof req !== 'object' || req === null) return '请求不是对象';
  const r = req as Partial<SearchRequest>;
  if (r.v !== 1) return `不支持的协议版本：${String(r.v)}`;
  if (typeof r.nonce !== 'string' || r.nonce.length === 0) return '缺少 nonce';
  if (typeof r.domain_h !== 'string' || r.domain_h.length === 0) return '缺少 domain_h';
  if (typeof r.embed_fp !== 'string' || r.embed_fp.length === 0) return '缺少 embed_fp';
  if (typeof r.dim !== 'number' || !Number.isInteger(r.dim) || r.dim <= 0) return 'dim 非法';
  if (typeof r.k !== 'number' || !Number.isInteger(r.k) || r.k <= 0) return 'k 非法';
  if (!Array.isArray(r.q) || r.q.length !== r.dim) {
    return `查询向量维度不匹配：${Array.isArray(r.q) ? r.q.length : 'null'}，期望 ${r.dim}`;
  }
  for (let j = 0; j < r.q.length; j += 1) {
    const v = r.q[j];
    if (typeof v !== 'number' || !Number.isFinite(v)) return `查询向量第 ${j} 维非法`;
  }
  if (r.response_mode !== undefined && !RESPONSE_MODES.includes(r.response_mode)) {
    return `响应模式非法：${String(r.response_mode)}，允许 ${RESPONSE_MODES.join(' / ')}`;
  }
  return null;
}
