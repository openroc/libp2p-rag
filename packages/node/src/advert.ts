/**
 * 公告（advert）—— gossipsub 上的域声明。
 *
 * 设计口径见 docs/p2p-rag-design.md §4.3。
 *
 * 硬规则（接收方必须逐条实现并写测试）：
 * 1. 消息必须 StrictSign 且验签通过；**作者身份取自已验证的签名者**，
 *    绝不信 payload 里自报的 peer_id。payload.peer_id 与签名者不一致 → 直接拒收。
 * 2. embed_fp 与本地查询模型不匹配 → 丢弃（不报错、不重试）。
 * 3. epoch 落后于本地缓存 → 更新缓存；领先 → 视为该域有新版本。
 * 4. root / chunk_count 目前是**作者自述**（弱承诺）。
 * 6. chunker_fp 与本地不一致 → 标注「该域切块粒度不同」，不误判为「对方没有这段内容」。
 */

import { decodeMessage } from './protocol.ts';

/**
 * 节点**自身**的默认公告周期（毫秒）—— 第 26.5 轮由 30s 降到 1s。
 *
 * 为什么降到 1s：冷发现耗时 ≈ 2 × 公告周期（第 26 轮实测机理），
 * 30s 周期在 3s 发现预算下必然超时（冷 Gate FAIL）；1s 周期实测 1960ms PASS。
 * 代价是公告频率 ×30（量化见 docs/progress.md 第 26.5 轮块）。
 */
export const DEFAULT_NODE_ANNOUNCE_INTERVAL_MS = 1_000;

/**
 * 公告字段的**协议层兜底值**（毫秒）：老公告没有 `announce_interval_ms`，
 * 或该字段非法（0 / 负数 / 非整数）时回落用。
 *
 * 这里**刻意保持 30s 不变**（不跟随节点默认值 1s）：
 * 兜底值决定客户端「等多久才算等齐持有者」的等待窗口，
 * 对老/异常公告必须**保守取大**，否则窗口算小 → 早退 → 漏持有者。
 * 节点自己发出的公告一律带**显式**周期（见 buildAdvert 的入参），
 * 所以本兜底值只影响「缺字段 / 非法值」这两种情况。
 */
export const LEGACY_ANNOUNCE_INTERVAL_FALLBACK_MS = 30_000;

export interface Advert {
  v: 1;
  /** 域哈希 */
  domain_h: string;
  embed_fp: string;
  chunker_fp: string;
  dim: number;
  norm: string;
  chunk_count: number;
  vector_count: number;
  /** 该域 chunk_id 集合的 Merkle 根（弱承诺） */
  root: string;
  /** 索引版本，每次索引变更 +1 */
  epoch: number;
  capabilities: string[];
  /** 自报 peer id —— 只用于**检测冒名**，路由一律以验签签发者为准 */
  peer_id: string;
  /**
   * 本节点的公告周期（毫秒）。
   *
   * 为什么必须写进公告：客户端订阅 topic 后只能靠公告发现持有者，
   * 而持有者按自己的周期**重发**公告。若客户端不知道这个周期，
   * 就无法判断「等多久才算等齐」→ 早退会漏掉持有者，慢等又拖长每次查询。
   * 公告带上周期后，客户端可据此推导安静窗口（≥ 公告周期）。
   */
  announce_interval_ms: number;
  /**
   * 副本组标识（Phase 2 新增，**可选字段**）。
   *
   * 持有**完全相同内容**的节点用同一个组标识（如 `s00`）。
   * 客户端据此判断「这两个 peer 是不是同一份内容的副本」，
   * 从而在 R≥2 时做**跨副本交叉比对**（分数一致性 + 少报检测）。
   *
   * 注意口径：标识代表「**内容组**」，不是副本序号 —— 同一分片的 R 份副本
   * 必须共用一个标识（如都填 `s00`）；填成 `s00@r0` / `s00@r1` 会让组内只剩
   * 一个成员，跨副本比对永远不触发。
   *
   * 向后兼容：老公告没有这个字段 → 解析为 ''（= 未知），
   * 未知的 peer **不参与**集合一致性比对（只参与分数一致性比对），不报错。
   */
  replica_group: string;
}

export interface AdvertInput {
  domainH: string;
  embedFp: string;
  chunkerFp: string;
  dim: number;
  norm: string;
  chunkCount: number;
  vectorCount: number;
  root: string;
  epoch: number;
  peerId: string;
  capabilities?: string[];
  /** 本节点的公告周期（毫秒）；客户端据此推导「等多久才算等齐」 */
  announceIntervalMs?: number;
  /**
   * 副本组标识（Phase 2）：持有**完全相同内容**的节点用同一个标识。
   * 缺省 '' = 未声明（不参与集合一致性比对）。
   */
  replicaGroup?: string;
}

export function buildAdvert(input: AdvertInput): Advert {
  return {
    v: 1,
    domain_h: input.domainH,
    embed_fp: input.embedFp,
    chunker_fp: input.chunkerFp,
    dim: input.dim,
    norm: input.norm,
    chunk_count: input.chunkCount,
    vector_count: input.vectorCount,
    root: input.root,
    epoch: input.epoch,
    capabilities: input.capabilities ?? ['search'],
    peer_id: input.peerId,
    announce_interval_ms: input.announceIntervalMs ?? DEFAULT_NODE_ANNOUNCE_INTERVAL_MS,
    replica_group: input.replicaGroup ?? '',
  };
}

/** 解析并校验公告结构；不合法直接抛错（不得静默忽略） */
export function parseAdvert(bytes: Uint8Array): Advert {
  const raw = decodeMessage<Partial<Advert>>(bytes);
  if (raw.v !== 1) throw new Error(`不支持的 advert 版本：${String(raw.v)}`);
  if (typeof raw.domain_h !== 'string' || raw.domain_h.length === 0) {
    throw new Error('advert 缺少 domain_h');
  }
  if (typeof raw.embed_fp !== 'string' || raw.embed_fp.length === 0) {
    throw new Error('advert 缺少 embed_fp');
  }
  if (typeof raw.peer_id !== 'string' || raw.peer_id.length === 0) {
    throw new Error('advert 缺少 peer_id');
  }
  if (typeof raw.dim !== 'number' || !Number.isInteger(raw.dim) || raw.dim <= 0) {
    throw new Error('advert 的 dim 非法');
  }
  if (typeof raw.chunk_count !== 'number' || raw.chunk_count < 0) {
    throw new Error('advert 的 chunk_count 非法');
  }
  if (typeof raw.epoch !== 'number' || !Number.isInteger(raw.epoch) || raw.epoch < 0) {
    throw new Error('advert 的 epoch 非法');
  }
  // 公告周期：老版本公告没有这个字段 → 回落到**协议兜底值**（不能是 undefined，
  // 否则客户端据此推导等待窗口时会算出 NaN，静默退化成「等 0 毫秒」）。
  // 注意：兜底值保持 30s（保守），**不**跟随节点自身默认 1s ——
  // 等待窗口算小会导致早退漏持有者。
  const announceIntervalMs =
    typeof raw.announce_interval_ms === 'number' &&
    Number.isInteger(raw.announce_interval_ms) &&
    raw.announce_interval_ms > 0
      ? raw.announce_interval_ms
      : LEGACY_ANNOUNCE_INTERVAL_FALLBACK_MS;
  // 副本组（Phase 2）：老公告没有这个字段 → 回落为 ''（未知，不参与集合比对）。
  // 字段存在但类型不对 → 视为非法公告，显式拒收（不能默默当成「未声明」）。
  let replicaGroup = '';
  if (raw.replica_group !== undefined) {
    if (typeof raw.replica_group !== 'string') {
      throw new Error('advert 的 replica_group 必须是字符串');
    }
    if (raw.replica_group.length > 128) {
      throw new Error('advert 的 replica_group 过长（>128 字符）');
    }
    replicaGroup = raw.replica_group;
  }
  return {
    v: 1,
    domain_h: raw.domain_h,
    embed_fp: raw.embed_fp,
    chunker_fp: typeof raw.chunker_fp === 'string' ? raw.chunker_fp : '',
    dim: raw.dim,
    norm: typeof raw.norm === 'string' ? raw.norm : 'l2',
    chunk_count: raw.chunk_count,
    vector_count: typeof raw.vector_count === 'number' ? raw.vector_count : 0,
    root: typeof raw.root === 'string' ? raw.root : '',
    epoch: raw.epoch,
    capabilities: Array.isArray(raw.capabilities) ? raw.capabilities : [],
    peer_id: raw.peer_id,
    announce_interval_ms: announceIntervalMs,
    replica_group: replicaGroup,
  };
}

export interface AdvertCheck {
  accepted: boolean;
  reason?: string;
}

/**
 * 公告真实性检查。
 *
 * @param advert   解析后的公告
 * @param signerPeerId **已验证的签名者**（gossipsub StrictSign 给出）
 */
export function checkAdvert(advert: Advert, signerPeerId: string): AdvertCheck {
  if (advert.peer_id !== signerPeerId) {
    // 冒名：payload 里写了别人的 peer id
    return {
      accepted: false,
      reason: `spoofed_peer_id: payload 自报 ${advert.peer_id}，实际签名者 ${signerPeerId}`,
    };
  }
  return { accepted: true };
}
