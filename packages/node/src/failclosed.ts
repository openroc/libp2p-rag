/**
 * fail-closed 策略（从 `replica.ts` 拆出）。
 *
 * 为什么要拆：原来 `replica.ts` 同时装了两类**互不相干**的东西：
 *
 * 1. **副本分析**（`analyzeReplicas` / `isReplicaConfirmed`）：
 *    「多个副本对同一个 chunk 的分数/集合是否一致」—— 这是**观测**。
 * 2. **fail-closed 判定**（`selectFailClosed`）：
 *    「根据观测结果，哪些命中该被剔除、哪些该被降权」—— 这是**策略**。
 *
 * 两者耦合在一个文件里，导致「副本分析」这个纯观测模块被「剔除策略」反向依赖，
 * 而且改剔除规则时会顺手动到分析代码 —— 这类「一个文件两件事」是回归的温床。
 *
 * 拆开后的层次：
 * - `replica.ts`（观测层，纯函数）：产出 `ReplicaAnalysis`；
 * - `failclosed.ts`（策略层，纯函数）：消费 `ReplicaAnalysis`，产出剔除/降权决定。
 *
 * 依赖方向：failclosed → replica（单向）。两边都不碰网络、不碰时钟。
 */

import type { ReplicaAnalysis } from './replica.ts';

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
 * **因此本阈值不能单独作剔除依据**，只能与「副本对照」合用**：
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
