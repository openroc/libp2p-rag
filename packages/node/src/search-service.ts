/**
 * 检索服务（Search Service）：服务端「收到一个查询 → 给出应答」的**业务规则**。
 *
 * 拆出来的目的：`node.ts` 原来把「业务规则」和「libp2p 接线」写在同一个类里：
 * 同一个方法里既做域解析、embed_fp 校验、topK、响应模式裁剪、回执签名，
 * 又要处理流、故障注入、超时。两者变化频率完全不同
 * （业务规则随设计口径演进，接线随 libp2p 版本演进），混在一起改任何一边都会波及另一边。
 *
 * 现在：
 * - `search-service.ts`（本文件）：纯业务规则，输入 `SearchRequest`，输出 `SearchResponse`；
 * - `node.ts`（适配层）：负责拨号/流/故障注入，把请求喂进来、把应答送出去。
 *
 * 依赖方向：`node.ts` → `search-service.ts`（单向）。本文件不 import `node.ts`。
 */

import type { Corpus } from '../../core/src/index.ts';
import type { NodeMetrics } from './metrics.ts';
import {
  DEFAULT_RESPONSE_MODE,
  ErrorCode,
  ResponseMode,
  domainHash,
  hitsDigest,
  makeSnippet,
  validateRequest,
} from './protocol.ts';
import type { SearchRequest, SearchResponse, WireHit } from './protocol.ts';

/** 检索服务所需的宿主能力 */
export interface SearchServiceDeps {
  /** 域 → 本地语料 */
  corpora: Map<string, Corpus>;
  /** 域 → Merkle 根（回执用） */
  roots: Map<string, string>;
  /** 节点侧计数器（就地累加，调用方持有同一个对象） */
  metrics: NodeMetrics;
  /**
   * 回执签名回调：输入命中集合摘要，返回 **base64** 签名。
   *
   * 为什么做成回调：签名必须用节点私钥（`libp2p.components.privateKey`），
   * 那属于适配层。本模块只负责「摘要算好了，签一下」这件事本身。
   */
  signDigest: (digest: string) => Promise<string>;
}

/** 域哈希 → 域（本地持有的域里找） */
export function domainByHash(corpora: Map<string, Corpus>, domainH: string): string | undefined {
  for (const domain of corpora.keys()) {
    if (domainHash(domain) === domainH) return domain;
  }
  return undefined;
}

/**
 * 检索服务。
 *
 * 口径纪律（设计 §5.2 / §5.4）：
 * - 域不存在 / embed_fp 不匹配 / 无向量 ⇒ **显式拒答**（带错误码），不返回空命中；
 * - 只有 `full` 模式回原文，`snippet` 回 ≤300B 摘要，`idscore` 只回 id + score；
 * - 回执（摘要 + 签名）覆盖**命中集合**，让客户端能发现「集合被改过」。
 */
export class SearchService {
  private readonly deps: SearchServiceDeps;

  constructor(deps: SearchServiceDeps) {
    this.deps = deps;
  }

  /** 处理一次查询请求，产出应答（**永不抛错**：失败一律转成带错误码的显式拒答） */
  async handleSearchRequest(req: SearchRequest): Promise<SearchResponse> {
    const { corpora, roots, metrics } = this.deps;
    const bad = validateRequest(req);
    if (bad !== null) {
      metrics.queries_rejected_bad_request += 1;
      return {
        v: 1,
        nonce: typeof req?.nonce === 'string' ? req.nonce : '',
        ok: false,
        error: { code: ErrorCode.BadRequest, message: bad },
      };
    }
    metrics.queries_received += 1;

    const domain = domainByHash(corpora, req.domain_h);
    if (!domain) {
      metrics.queries_rejected_domain += 1;
      return {
        v: 1,
        nonce: req.nonce,
        ok: false,
        error: {
          code: ErrorCode.DomainNotServed,
          message: `本节点不持有域 ${req.domain_h}`,
        },
      };
    }
    const corpus = corpora.get(domain)!;
    if (corpus.manifest.embed_fp !== req.embed_fp) {
      metrics.queries_rejected_embed_mismatch += 1;
      return {
        v: 1,
        nonce: req.nonce,
        ok: false,
        error: {
          code: ErrorCode.EmbedFpMismatch,
          message:
            `embed_fp 不匹配：本地 ${corpus.manifest.embed_fp}，请求 ${req.embed_fp}`,
        },
      };
    }
    if (!corpus.hasVectors) {
      metrics.queries_failed += 1;
      return {
        v: 1,
        nonce: req.nonce,
        ok: false,
        error: {
          code: ErrorCode.NoVectors,
          message: '本地语料不含向量，无法检索（has_vectors=false）',
        },
      };
    }

    let hits: WireHit[];
    try {
      // 响应模式决定回多少内容（设计 §5.2）：
      //   full    → 回原文（老行为）；snippet → 回短摘要；idscore → 只回 id + score（原文不出域）
      const mode = req.response_mode ?? DEFAULT_RESPONSE_MODE;
      hits = corpus.topK(req.q, req.k).map((h) => {
        if (mode === ResponseMode.Idscore) {
          return { chunk_id: h.chunk_id, score: h.score };
        }
        if (mode === ResponseMode.Snippet) {
          return { chunk_id: h.chunk_id, score: h.score, text: makeSnippet(h.text) };
        }
        return { chunk_id: h.chunk_id, score: h.score, text: h.text };
      });
    } catch (err) {
      metrics.queries_failed += 1;
      return {
        v: 1,
        nonce: req.nonce,
        ok: false,
        error: { code: ErrorCode.Internal, message: (err as Error).message },
      };
    }

    const digest = hitsDigest(hits);
    const sig = await this.deps.signDigest(digest);
    return {
      v: 1,
      nonce: req.nonce,
      ok: true,
      served_domain_h: req.domain_h,
      embed_fp: corpus.manifest.embed_fp,
      chunker_fp: corpus.manifest.chunker_fp ?? '',
      hits,
      receipt: {
        alg: 'ed25519',
        root: roots.get(domain) ?? '',
        count: hits.length,
        digest,
        sig,
      },
      server_ms: 0,
    };
  }
}
