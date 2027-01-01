/**
 * 跨副本交叉比对（设计 §5.4「投毒与少报」→ Phase 2「R≥2 复制 + 跨副本交叉比对」）。
 *
 * 为什么需要它：
 * - 响应模式 `snippet` / `idscore` 下原文不出域，客户端**无法**重算 `chunk_id`，
 *   内容级校验不成立（见 §5.2）；
 * - R=1 时「篡改文本」「伪造命中」「少报」三件事**无从发现**——
 *   没有任何第二份副本可比对。
 *
 * R≥2 之后，客户端拿得到两份**内容寻址**的副本（同一 `chunk_id` ⇒ 按构造就是同一段文本），
 * 于是可以做两件事：
 *
 * 1. **分数一致性**：同一个 `chunk_id`、同一个 `embed_fp`、同一个查询向量 ⇒ 余弦分**必须一致**。
 *    不一致 ⇒ 副本的向量或内容被改过（或实现不一致）⇒ **记 error**（显式失败，不能静默）。
 * 2. **命中集合一致性**：同一个副本组（`replica_group` 相同 ⇒ 内容完全相同）的副本，
 *    对同一查询返回的 `chunk_id` 集合**必须一致**。不一致 ⇒ 少报信号 ⇒ **记 warning**
 *    （root/chunk_count 目前只是自述弱承诺，少报没有密码学定罪能力，只能显式报出来）。
 *
 * 本模块是**纯函数**：不碰网络、不碰时钟，方便单测。
 *
 * 分层说明（重构后）：本文件只做**观测**（副本之间是否一致），
 * 「据观测结果剔除/降权哪些命中」是**策略**，已拆到 `failclosed.ts`。
 * 依赖方向：`failclosed.ts` → `replica.ts`（单向），本文件不依赖任何策略代码。
 */

/** 分数一致性容差（绝对值）。同 `embed_fp` 下副本分数本应逐位一致，这里留一点浮点余量。 */
export const REPLICA_SCORE_TOLERANCE = 1e-6;

/** 单个 peer 的副本视图 */
export interface PeerReplicaView {
  peer: string;
  /**
   * 副本组标识（来自公告的可选字段 `replica_group`）。
   *
   * **空串 = 未知**：这个 peer 没有声明自己属于哪个副本组，
   * 于是它**不参与**集合一致性比对（只参与分数一致性比对）——
   * 因为两个内容不同的持有者返回不同的集合是正常的，不能当成少报。
   */
  group: string;
  /** 该 peer 返回的 chunk_id */
  ids: string[];
  /** chunk_id → 分数 */
  scores: Map<string, number>;
}

/** 同一 chunk_id 在多个副本上分数不一致 */
export interface ReplicaScoreConflict {
  chunk_id: string;
  peers: { peer: string; score: number }[];
  /** 最高分与最低分之差 */
  max_delta: number;
}

/** 同一副本组内各副本返回的命中集合不一致（少报信号） */
export interface ReplicaSetDivergence {
  group: string;
  peer: string;
  /** 同组其它副本返回了、它没返回的 chunk_id */
  missing: string[];
  /** 它返回了、同组其它副本都没返回的 chunk_id */
  extra: string[];
}

/**
 * 「副本内同分簇」：**同一个 peer** 对**不同 chunk_id** 给出了**逐位相同**的分数。
 *
 * **物理依据**：命中分 = 查询向量 · chunk 向量（两边 L2 归一化 ⇒ 点积即余弦）。
 * 同一个查询向量点乘两个**完全相同**的向量，结果必然**逐位相同**
 * （`packages/core/src/index.ts` 的 `topK` 是定长 float64 累加，顺序一致）。
 * 反过来：**分数逐位相同 ⇒ 两个 chunk 的向量必然是同一个向量**。
 *
 * 这正是「向量被批量替换/伪造」的物理指纹：攻击者把一批 chunk 的向量
 * 换成同一个（目标查询）向量 ⇒ 这一批 chunk 对任意查询的分数都**逐位相同**。
 *
 * **误伤面**：干净语料里也可能存在「不同 chunk_id 共享同一个向量」
 * （本项目实测：262 组 / 604 个 chunk_id），那是**合法的**重复向量。
 * 因此必须用 `corroborated_by` 排除：**其它副本也给出几乎相同的分数**
 * ⇒ 说明语料自身就有这个重复向量 ⇒ 不剔除。
 */
export interface DuplicateVectorCluster {
  /** 出现该同分簇的 peer */
  peer: string;
  /** 簇内的公共分数（同一向量 ⇒ 对同一查询必然同一分） */
  score: number;
  /** 簇内的 chunk_id（**互不相同**；同 id 的重复行不算） */
  chunk_ids: string[];
  /**
   **其它副本也给出几乎相同分数**的 peer 列表。
   *
   * 非空 ⇒ 语料自身存在这个重复向量（合法）⇒ **不得**据此剔除。
   * 空 ⇒ 只有这一份副本这么说 ⇒ 向量被批量替换/伪造的嫌疑 ⇒ 剔除。
   */
  corroborated_by: string[];
}

/** 跨副本交叉比对结果 */
export interface ReplicaAnalysis {
  /** 参与集合比对的副本组数（每组至少 2 个应答 peer） */
  compared_groups: number;
  /** 被 ≥2 个 peer 同时命中的 chunk 数 */
  replicated_hits: number;
  /** 只有 1 个 peer 命中的 chunk 数 */
  single_source_hits: number;
  /** chunk_id → 返回它的 peer 数 */
  replication: Record<string, number>;
  /** 分数不一致的 chunk（异常/投毒信号） */
  score_conflicts: ReplicaScoreConflict[];
  /** 集合不一致的副本（少报信号） */
  set_divergence: ReplicaSetDivergence[];
  /**
   * 应答的 peer 数。
   *
   * 「副本内同分簇」判据**必须**有 ≥2 个应答 peer 才可用：
   * 只有一份副本时无法区分「语料自身重复向量」与「向量被伪造」⇒ 一律不剔除。
   */
  answering_peers: number;
  /** 副本内同分簇（向量被批量替换/伪造的物理指纹） */
  duplicate_vector_clusters: DuplicateVectorCluster[];
}

/** 空结果（没有可比对的副本时也必须是「空」，不是「全通过」） */
export function emptyReplicaAnalysis(): ReplicaAnalysis {
  return {
    compared_groups: 0,
    replicated_hits: 0,
    single_source_hits: 0,
    replication: {},
    score_conflicts: [],
    set_divergence: [],
    answering_peers: 0,
    duplicate_vector_clusters: [],
  };
}

/**
 * 「同分簇」判定容差（绝对值）。
 *
 * 同一向量 + 同一查询向量 ⇒ 分数**逐位相同**（float64 定长累加，顺序一致），
 * 所以理论上容差可以取 0；这里留 1e-9 的浮点余量，
 * 以防不同构建/不同累加顺序带来的最后一位差异。
 */
export const DUPLICATE_VECTOR_TOLERANCE = 1e-9;

/**
 * 跨副本交叉比对。
 *
 * @param views 每个应答 peer 的副本视图（只放**通过校验**的命中）
 */
export function analyzeReplicas(views: PeerReplicaView[]): ReplicaAnalysis {
  const analysis = emptyReplicaAnalysis();
  analysis.answering_peers = views.length;

  // ---- 1) 分数一致性（跨所有 peer，不分组）----
  // 同一个 chunk_id 出现在多个 peer 上 ⇒ 这几个 peer 持有同一段文本（内容寻址）。
  // 同一个 embed_fp + 同一个查询向量 ⇒ 分数必须一致；不一致就是异常。
  const byChunk = new Map<string, { peer: string; score: number }[]>();
  for (const view of views) {
    for (const id of view.ids) {
      const score = view.scores.get(id);
      if (score === undefined) continue;
      const list = byChunk.get(id) ?? [];
      list.push({ peer: view.peer, score });
      byChunk.set(id, list);
    }
  }
  for (const [chunk_id, list] of byChunk) {
    analysis.replication[chunk_id] = list.length;
    if (list.length >= 2) {
      analysis.replicated_hits += 1;
      let min = Number.POSITIVE_INFINITY;
      let max = Number.NEGATIVE_INFINITY;
      for (const item of list) {
        if (item.score < min) min = item.score;
        if (item.score > max) max = item.score;
      }
      const delta = max - min;
      if (delta > REPLICA_SCORE_TOLERANCE) {
        analysis.score_conflicts.push({ chunk_id, peers: list, max_delta: delta });
      }
    } else {
      analysis.single_source_hits += 1;
    }
  }

  // ---- 2) 集合一致性（按副本组）----
  const groups = new Map<string, PeerReplicaView[]>();
  for (const view of views) {
    if (view.group.length === 0) continue; // 未声明副本组 ⇒ 不参与集合比对
    const list = groups.get(view.group) ?? [];
    list.push(view);
    groups.set(view.group, list);
  }
  for (const [group, members] of groups) {
    if (members.length < 2) continue; // 只有一份副本 ⇒ 无从比对
    analysis.compared_groups += 1;
    for (const member of members) {
      const own = new Set(member.ids);
      const others = new Set<string>();
      for (const other of members) {
        if (other.peer === member.peer) continue;
        for (const id of other.ids) others.add(id);
      }
      const missing = [...others].filter((id) => !own.has(id)).sort();
      const extra = [...own].filter((id) => !others.has(id)).sort();
      if (missing.length > 0 || extra.length > 0) {
        analysis.set_divergence.push({ group, peer: member.peer, missing, extra });
      }
    }
  }

  // ---- 3) 副本内同分簇（向量被批量替换/伪造的物理指纹）----
  //
  // 同一个 peer 对**不同 chunk_id** 给出**逐位相同**的分数
  // ⇒ 那些 chunk 的向量是**同一个向量** ⇒ 要么语料本身有重复向量（合法），
  // 要么这份副本的向量被批量替换/伪造（投毒）。
  // 用「其它副本是否给出几乎相同的分数」区分这两种情况（corroborated_by）。
  //
  // 注意：必须按**不同 chunk_id** 去重 —— 语料里存在同 id 同文本的重复行，
  // 服务端 topK 可能把同一个 chunk_id 返回两次（同分），
  // 那不是「两个 chunk 共享向量」，不能算簇。
  for (const view of views) {
    // view.scores 是 Map<chunk_id, score> ⇒ 天然按 chunk_id 去重
    const entries = [...view.scores.entries()].sort((a, b) => a[1] - b[1]);
    const groups: { score: number; ids: string[] }[] = [];
    for (const [id, score] of entries) {
      const last = groups[groups.length - 1];
      if (last && Math.abs(score - last.score) <= DUPLICATE_VECTOR_TOLERANCE) {
        last.ids.push(id);
      } else {
        groups.push({ score, ids: [id] });
      }
    }
    for (const g of groups) {
      if (g.ids.length < 2) continue; // 只有 1 个 chunk ⇒ 构不成「共享向量」
      const corroborated_by: string[] = [];
      for (const other of views) {
        if (other.peer === view.peer) continue;
        for (const id of g.ids) {
          const s = other.scores.get(id);
          if (s !== undefined && Math.abs(s - g.score) <= DUPLICATE_VECTOR_TOLERANCE) {
            corroborated_by.push(other.peer);
            break;
          }
        }
      }
      analysis.duplicate_vector_clusters.push({
        peer: view.peer,
        score: g.score,
        chunk_ids: g.ids,
        corroborated_by,
      });
    }
  }

  return analysis;
}

/**
 * 判断某个 chunk 是否「被多副本确认」。
 *
 * 口径：≥2 个 peer 返回了它，**且**它在这些 peer 上的分数一致。
 * 分数不一致时不算确认 —— 这正是 P2-1 要暴露的异常。
 */
export function isReplicaConfirmed(analysis: ReplicaAnalysis, chunkId: string): boolean {
  const count = analysis.replication[chunkId] ?? 0;
  if (count < 2) return false;
  return !analysis.score_conflicts.some((c) => c.chunk_id === chunkId);
}

// ---------------------------------------------------------------------------
// fail-closed（检出即剔除命中）已移到 `failclosed.ts` —— 那里是**策略**，
// 本文件只做**观测**。`DEFAULT_SELF_MATCH_THRESHOLD` / `FilterReason` /
// `FilterableHit` / `FilteredHit` / `RescoredHit` / `FailClosedOptions` /
// `FailClosedDecision` / `selectFailClosed` 现在都从 `failclosed.ts` 导入。
// ---------------------------------------------------------------------------
