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
// fail-closed：检出即剔除命中
// ---------------------------------------------------------------------------

/**
 * 「自我匹配」阈值：某条命中的余弦分 ≥ 此值 ⇒ 该命中的分数**只可能**来自
 * 「chunk 向量被换成了查询向量」。
 *
 * **为什么是「余弦 ≈ 1」这个物理判据**：
 * 命中分 = 查询向量 · chunk 向量（两边都 L2 归一化 ⇒ 点积即余弦）。
 * 攻击者把某个 chunk 的向量换成**查询向量本身**时，该 chunk 的分数就是 1.0 ——
 * 这是「自我匹配」：chunk 向量变成了查询向量本身。
 *
 * **重要修正（实测打脸了最初的口径）**：
 * 最初把「余弦 ≈ 1」当成「正常语料里不可能出现」，依据是 520 条查询里
 * 标题类查询的 top-1 分数上限实测 0.8243。**这个依据是错的**：
 * 评测集里的 104 条**正文自检索**查询，其 query 文本**就是**语料里某个 chunk 的原文，
 * 于是该 chunk 与查询的余弦**天然等于 1.000000** —— 这是**合法命中**。
 * 在 fail-closed 首轮实测里，正是这条判据把 104 条正文查询各 1 条**正常命中**剔掉了，
 * 干净基线召回从 97.50% 掉到 91.83%（−5.67pp）。
 *
 * **因此本阈值不能单独作剔除依据**，只能与「副本对照」合用：
 * 合法自我匹配一定出现在**所有**持有同一语料的副本上（多副本确认 ⇒ 保留）；
 * 只有「**单副本独有 + 分数自我匹配**」才是伪造块（见 `selectFailClosed` 的判据 2）。
 * 阈值的用途因此变成两处：
 * 1) 在**分数冲突**里判断哪几份副本的分数是自我匹配（被篡改的那份）；
 * 2) 在**集合分歧**里判断某个「独有命中」是否同时具备「自我匹配」这一伪造特征。
 *
 * 取值 0.99 的依据：正常检索分数（除合法自我匹配外）实测上限约 0.8243，
 * 被投毒的命中分数全部 = 1.000000，两者之间有一道极大的空档，0.99 留足浮点余量。
 *
 * 口径边界：`snippet` / `idscore` 模式下同样成立（分数一直在协议里），
 * 但这两档**没有**内容级校验兜底，所以剔除动作更依赖本条判据。
 */
export const DEFAULT_SELF_MATCH_THRESHOLD = 0.99;

/** fail-closed 的剔除理由 */
export type FilterReason =
  /** 内容级校验失败：用返回的原文重算 chunk_id 对不上 */
  | 'content_mismatch'
  /** 自我匹配 + 单副本独有：同组其它副本都没有它，且分数等于查询向量 */
  | 'self_match'
  /** 跨副本分数冲突且**无法归因**到具体副本：整条剔除 */
  | 'score_conflict'
  /** 副本内同分簇：同一副本对多个不同 chunk_id 给出逐位相同的分数（向量被批量替换/伪造） */
  | 'duplicate_vector'
  /** 同组集合分歧：该命中只被一个副本返回（默认**不**剔除，需显式打开） */
  | 'set_divergence_extra';

/** 参与剔除判定的命中 */
export interface FilterableHit {
  chunk_id: string;
  score: number;
  peers: string[];
}

/** 被剔除（或被拒收）的可疑命中 */
export interface FilteredHit extends FilterableHit {
  reasons: FilterReason[];
  /** 人类可读的判定依据 */
  detail: string;
}

export interface FailClosedOptions {
  /** 自我匹配阈值，默认 0.99 */
  selfMatchThreshold: number;
  /**
   * 是否把「同组集合分歧里该 peer 独有的命中」也剔除（**不**要求它同时自我匹配）。
   *
   * **默认关**：这条判据的误伤面是「副本版本不同步」——
   * 一份副本比另一份新（多几条 chunk）时，新副本的独有命中会被误判成伪造。
   * 默认判据（自我匹配 + 单副本独有）已经窄得多：正常语料里唯一会自我匹配的
   * 是「query 文本就是 chunk 原文」的自检索命中，而那种 chunk 在**所有**副本上都有。
   */
  onDivergence: boolean;
}

/**
 * 被**降权**的命中：不可信的那份副本贡献被剔除，命中本身保留（诚实副本的内容与分数）。
 *
 * 这不是「放水」：被剔除的是**被篡改的那一份声明**（余弦 ≈ 1 的假高分），
 * 留下的是**内容寻址校验过、且分数与其它副本不冲突**的那一份。
 */
export interface RescoredHit {
  chunk_id: string;
  /** 保留后的分数（未被归因副本给出的最高分） */
  score: number;
  /** 被剔除贡献的 peer（它们给出的分数是自我匹配） */
  dropped_peers: string[];
  reasons: FilterReason[];
  detail: string;
}

export interface FailClosedDecision {
  /** 被剔除的命中（不进结果） */
  filtered: FilteredHit[];
  /** 保留下来的命中 */
  keep: FilterableHit[];
  /** 被降权的命中（保留，但分数换成诚实副本的分数） */
  rescored: RescoredHit[];
}

/**
 * fail-closed 判定：**检出即剔除**。
 *
 * 四条剔除依据（第四条默认关，见 `FailClosedOptions.onDivergence`）：
 *
 * 1. **跨副本分数冲突**（`score_conflict`）：
 *    同一 `chunk_id` 在多副本上分数不一致 ⇒ 至少有一份副本的向量被改过。
 *    两种处置：
 *    - **可归因**（恰好有一方给出自我匹配的分数、另一方没有）⇒ 被篡改的是那份
 *      「向量 = 查询向量」的副本 ⇒ **剔除它的贡献，保留诚实副本的分数**
 *      （见 `rescored`）。此时 `chunk_id` 相同 ⇒ 原文必然相同（`chunk_id` 是原文的哈希），
 *      所以保留的内容是**经内容级校验的真原文**，只是分数不再被假高分顶到前面。
 *    - **不可归因** ⇒ 客户端**无法区分**是哪一份副本被改了 ⇒ 整条 `chunk_id` 剔除。
 *      这是 fail-closed 的代价：宁可少召回，不可错召回。
 * 2. **自我匹配 + 单副本独有**（`self_match`）：
 *    同组某个副本返回了一条**其它副本都没有**的命中，且它的分数 = 查询向量
 *    ⇒ 这只能是「凭空伪造的块」（伪造块的向量被设成了查询向量）。
 *    **注意必须同时满足两个条件**：正常语料里唯一合法的自我匹配是
 *    「query 文本就是 chunk 原文」的自检索命中，而那种 chunk 在**所有**副本上都有
 *    （多副本确认）⇒ 不会被这条判据命中。
 * 3. **副本内同分簇**（`duplicate_vector`）：
 *    同一副本对**多个不同 chunk_id** 给出**逐位相同**的分数 ⇒ 那些 chunk 的向量
 *    是**同一个向量** ⇒ 这正是「向量被批量替换成目标查询向量」的物理指纹
 *    （`vector` 档投毒与 `forge` 档伪造都是这个形状）。
 *    **必须**用「其它副本是否给出相同分数」排除「语料自身存在重复向量」这种合法情形；
 *    也**必须**有 ≥2 个应答 peer 才生效（单副本时二者无法区分）。
 * 4. **集合分歧里的独有命中**（`set_divergence_extra`）：默认不启用。
 *
 * 内容级校验失败（`content_mismatch`）**不在这里** —— 它在合并之前就被逐条丢弃了
 * （那时还知道是「哪个 peer 的哪份内容」不可信），由调用方单独记账。
 */
export function selectFailClosed(
  hits: FilterableHit[],
  analysis: ReplicaAnalysis,
  opts: FailClosedOptions = {
    selfMatchThreshold: DEFAULT_SELF_MATCH_THRESHOLD,
    onDivergence: false,
  },
): FailClosedDecision {
  const threshold = opts.selfMatchThreshold;
  /** chunk_id → 剔除理由 */
  const reasons = new Map<string, { reasons: FilterReason[]; details: string[] }>();
  const rescored: RescoredHit[] = [];

  const add = (id: string, reason: FilterReason, detail: string): void => {
    const cur = reasons.get(id) ?? { reasons: [], details: [] };
    if (!cur.reasons.includes(reason)) cur.reasons.push(reason);
    cur.details.push(detail);
    reasons.set(id, cur);
  };

  const hitById = new Map(hits.map((h) => [h.chunk_id, h]));

  // ---- 判据 1：跨副本分数冲突 ----
  for (const conflict of analysis.score_conflicts) {
    const selfPeers = conflict.peers.filter((p) => p.score >= threshold);
    const otherPeers = conflict.peers.filter((p) => p.score < threshold);
    if (selfPeers.length > 0 && otherPeers.length > 0) {
      // 可归因：给出自我匹配分数的那份副本，其向量被换成了查询向量。
      // 剔除它的贡献，保留其它副本给出的诚实分数。
      const keepScore = Math.max(...otherPeers.map((p) => p.score));
      const selfMax = Math.max(...selfPeers.map((p) => p.score));
      rescored.push({
        chunk_id: conflict.chunk_id,
        score: keepScore,
        dropped_peers: selfPeers.map((p) => p.peer),
        reasons: ['score_conflict'],
        detail:
          `${selfPeers.length} 个副本给出的分数 ≥ 自我匹配阈值 ${threshold}` +
          `（最高 ${selfMax.toFixed(6)}），其余副本给出 ${otherPeers
            .map((p) => p.score.toFixed(6))
            .join('/')} ⇒ 自我匹配的那份副本的向量被篡改，` +
          `剔除其贡献并保留诚实分数 ${keepScore.toFixed(6)}`,
      });
      continue;
    }
    add(
      conflict.chunk_id,
      'score_conflict',
      `${conflict.peers.length} 个副本给出的分数不一致（最大差值 ${conflict.max_delta.toExponential(
        3,
      )}），且无法归因到具体副本 ⇒ 整条剔除`,
    );
  }

  // ---- 判据 2：同组集合分歧里的独有命中 ----
  for (const div of analysis.set_divergence) {
    for (const id of div.extra) {
      const hit = hitById.get(id);
      if (!hit) continue;
      // 两个判据**相互独立**：一条命中可以同时命中「自我匹配」与「集合分歧独有」，
      // 理由要合并记录（而不是二选一），否则可追责信息会丢。
      if (hit.score >= threshold) {
        add(
          id,
          'self_match',
          `副本组 ${div.group} 内只有 ${div.peer} 返回了它（同组其它副本都没有），` +
            `且分数 ${hit.score.toFixed(6)} ≥ 自我匹配阈值 ${threshold}` +
            ' ⇒ 该命中只能是「向量被设成查询向量」的伪造块',
        );
      }
      if (opts.onDivergence) {
        add(
          id,
          'set_divergence_extra',
          `副本组 ${div.group} 内只有 ${div.peer} 返回了它（同组其它副本都没有）`,
        );
      }
    }
  }

  // ---- 判据 3：副本内同分簇（向量被批量替换/伪造）----
  //
  // 同一副本对**多个不同 chunk_id** 给出**逐位相同**的分数
  // ⇒ 那些 chunk 的向量是**同一个向量**（同一向量 · 同一查询 ⇒ 必然同分）。
  // 只有一份副本说「它们同分」时，这就是「向量被批量换成同一个向量」的指纹。
  //
  // **必须**用 corroborated_by 排除合法情形：干净语料里确实存在
  // 「不同 chunk_id 共享同一个向量」（本项目实测 262 组 / 604 个 chunk_id），
  // 那种情形在**所有**副本上都会同分 ⇒ corroborated_by 非空 ⇒ 不剔除。
  //
  // 前提：至少 2 个应答 peer（只有一份副本时无法区分「语料重复」与「向量被伪造」）。
  if (analysis.answering_peers >= 2) {
    const rescoredIds = new Set(rescored.map((r) => r.chunk_id));
    for (const cluster of analysis.duplicate_vector_clusters) {
      if (cluster.corroborated_by.length > 0) continue; // 语料自身就有重复向量 ⇒ 合法
      for (const id of cluster.chunk_ids) {
        const hit = hitById.get(id);
        if (!hit) continue;
        // 已被判据 1 归因降权的命中不再叠加剔除理由
        // （降权已经把它换成了诚实副本的分数，再剔除等于把一条合法命中弄丢）。
        if (rescoredIds.has(id)) continue;
        add(
          id,
          'duplicate_vector',
          `副本 ${cluster.peer} 内有 ${cluster.chunk_ids.length} 个不同 chunk_id 的分数逐位相同` +
            `（${cluster.score.toFixed(6)}）⇒ 它们的向量是同一个向量 ⇒ 向量被批量替换/伪造；` +
            '其它副本未给出相同分数（不是语料自身重复向量）⇒ 整簇剔除',
        );
      }
    }
  }

  const filtered: FilteredHit[] = [];
  const keep: FilterableHit[] = [];
  for (const hit of hits) {
    const why = reasons.get(hit.chunk_id);
    if (!why) {
      keep.push(hit);
      continue;
    }
    filtered.push({
      chunk_id: hit.chunk_id,
      score: hit.score,
      peers: hit.peers,
      reasons: why.reasons,
      detail: why.details.join('；'),
    });
  }
  return { filtered, keep, rescored };
}
