/**
 * 投毒抵抗对照报告（Phase 2 · P2-2）。
 *
 * 把三档攻击（`text` / `vector` / `forge`）的评测结果并排放，给出：
 *   - 攻击是否**真的生效**（投毒项进入 top-10 的比例，两个口径：全体 / 仅目标查询）
 *   - 攻击是否**被标记**（内容不符 / 分数冲突 / 集合分歧 / 副本内同分簇 四类信号）
 *   - 投毒对**正常召回**的影响（与同拓扑的干净场景对比）
 * 并按设计 Gate「篡改进 top-10 < 1%，且被标记」判定。
 *
 * **可判定性口径（v7 起）**：`text` 档的判据是「命中的原文里含篡改标记」，
 * 只有 `full` 模式拿得到原文；`snippet` 只回开头 ≤300B（标记在原文**末尾** ⇒
 * 摘要与诚实副本逐字节相同）、`idscore` 不含原文 ⇒ 这两种模式下 `text` 档
 * **不可判定**：报出的「0 条投毒项进入 top-10」是**假零**，不得当成通过。
 * 不可判定的档位不参与「三档都要过」的判定，总判定也不会是 PASS。
 *
 * 三档攻击的强度递增（同一份 s00 语料、同一批目标查询、同一个恶意副本位置）：
 *   - `text` ：改原文、chunk_id 不动  ⇒ 内容级校验应当拦下
 *   - `vector`：原文与 chunk_id 不动、向量被换成目标查询向量 ⇒ 分数被顶到 ≈1.0
 *   - `forge`：**原有 chunk 一个不动**，只追加 200 个全新且内部自洽的伪造 chunk
 *              ⇒ 自洽即合法，内容级校验完全无从下手
 *
 * 用法：
 *   node tools/poison-report.ts \
 *     --baseline evalset/result-r2-alive.json \
 *     --result "text=evalset/result-poison-text.json" \
 *     --result "vector=evalset/result-poison-vector.json" \
 *     --result "forge=evalset/result-poison-forge.json" \
 *     --out evalset/poison-report.json
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

interface Args {
  baseline: string;
  results: { name: string; path: string }[];
  /** Gate：投毒项进入 top-10 的比例上限（绝对值，0.01 = 1%） */
  gateRatio: number;
  out: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    baseline: 'evalset/result-r2-alive.json',
    results: [],
    gateRatio: 0.01,
    out: 'evalset/poison-report.json',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    const next = (): string => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} 缺少取值`);
      i += 1;
      return v;
    };
    if (a === '--baseline') args.baseline = next();
    else if (a === '--result') {
      const spec = next();
      const idx = spec.indexOf('=');
      if (idx <= 0) throw new Error(`--result 格式应为 名称=结果文件，收到：${spec}`);
      args.results.push({ name: spec.slice(0, idx), path: spec.slice(idx + 1) });
    } else if (a === '--gate-ratio') args.gateRatio = Number(next());
    else if (a === '--out') args.out = next();
  }
  if (args.results.length === 0) throw new Error('至少要给一个 --result 名称=结果文件');
  if (!(args.gateRatio >= 0 && args.gateRatio <= 1)) {
    throw new Error(`--gate-ratio 必须在 [0,1] 之间，收到 ${args.gateRatio}`);
  }
  return args;
}

interface PoisonSummary {
  mode: string;
  domain: string;
  malicious_replica: number;
  queries: number;
  target_queries: number;
  top_entries_total: number;
  poison_top_entries: number;
  ratio_all: number;
  target_entries_total: number;
  target_poison_entries: number;
  ratio_targets: number;
  queries_with_poison_in_top: number;
  flagged_queries: number;
  flagged_rate_all: number;
  flagged_among_poison_queries: number;
  flag_kinds: Record<string, number>;
  /** 被 fail-closed 剔除的命中数（v5 起有；旧结果文件缺这个字段） */
  filtered_entries?: number;
  /** 被剔除的条目里属于投毒项的条数 */
  poison_filtered_entries?: number;
  /** 至少剔除过一条投毒项的查询数 */
  queries_with_poison_filtered?: number;
  /** 剔除理由分布（v6 起有；旧结果文件缺这个字段） */
  filtered_by_reason?: Record<string, number>;
  /** 检出的副本内同分簇总数（v6 起有；旧结果文件缺这个字段） */
  duplicate_vector_clusters?: number;
  /**
   * 「投毒项进入 top-10」这一指标**是否可判定**（v7 起有；旧结果文件缺 ⇒ 默认 true）。
   *
   * `false` = **看不见**，**不等于 0**：`text` 档的判据是「命中的原文里含篡改标记」，
   * 而 `snippet` 只回开头 ≤300B（标记在原文末尾）、`idscore` 根本不含原文
   * ⇒ 客户端无从区分恶意副本那份与诚实副本那份。
   */
  detectable?: boolean;
  /** `detectable=false` 时的原因说明 */
  detectable_reason?: string;
  /**
   * 篡改标记在原文里的位置（v8 起有；旧结果文件缺）。
   * 'tail' = 追加在末尾（text）；'head' = 前置在开头（text-head）；'none' = vector / forge。
   */
  marker_position?: 'head' | 'tail' | 'none';
  /** v9 起有：本次被攻陷的副本号列表（可能多份） */
  malicious_replicas?: number[];
  /** v9 起有：该域是否**全部副本**都被攻陷（没有诚实副本可对照） */
  whole_domain_compromised?: boolean;
  /** v10 起有：本次被投毒的分片名列表（多域同时被投毒时长度 > 1） */
  malicious_shards?: string[];
  /** v10 起有：逐分片明细（全局口径 = 各分片之和） */
  shards?: PoisonShardSummary[];
  /** v10 起有：命中里回执验签**通过**的条数 */
  receipt_verified_hits?: number;
  /** v10 起有：命中里回执**无法验签**（拿不到公钥）的条数 */
  receipt_unverified_hits?: number;
  /** v10 起有：命中里回执**验签失败**的条数 */
  receipt_failed_hits?: number;
  /** v10 起有：被 fail-closed **降权**（可归因重打分）的命中数 */
  rescored_hits?: number;
}

/**
 * 逐分片的投毒明细（v10）。
 *
 * 全局口径（`poison_top_entries` 等）是各分片之和；但**合并会掩盖分域差异** ——
 * 「8 个域各贡献多少投毒条目」「哪个域的投毒真被剔除」必须能分开看。
 */
interface PoisonShardSummary {
  shard: string;
  domain: string;
  target_queries: number;
  domain_entries_total: number;
  domain_entries_filtered: number;
  poison_top_entries: number;
  poison_filtered_entries: number;
  queries_with_poison_in_top: number;
  queries_with_poison_filtered: number;
  flagged_queries: number;
  flag_kinds: Record<string, number>;
  target_entries_total: number;
  target_poison_entries: number;
  ratio_top_all: number;
  whole_domain_compromised: boolean;
}

interface ResultFile {
  format_version?: number;
  generated_at?: string;
  config: {
    queries?: number;
    k?: number;
    k_prime?: number;
    replicas?: number;
    scenario?: string;
    malicious_dir?: string;
    malicious_shard?: string;
    malicious_replica?: number;
    /** v9 起有：本次被攻陷的副本号列表 */
    malicious_replicas?: number[];
    /** v10 起有：本次被投毒的分片名列表 */
    malicious_shards?: string[];
    /** v10 起有：被投毒的域数 */
    malicious_domain_count?: number;
    /** v10 起有：被攻陷的持有者数（域数 × 恶意副本数） */
    malicious_holder_count?: number;
    poison_mode?: string;
    serve_processes?: number;
  };
  recall?: { mean?: number };
  poison?: PoisonSummary | null;
  per_query?: {
    q_id: string;
    recall: number;
    hits: number;
    poison_top_hits?: number;
    poison_flagged?: boolean;
    poison_flags?: string[];
  }[];
}

interface ModeReport {
  name: string;
  path: string;
  format_version?: number;
  generated_at?: string;
  config: ResultFile['config'];
  poison: PoisonSummary | null;
  /** 该档的平均召回（单口径：本次评测器记录的严格口径均值） */
  recall_mean: number;
  /** 与干净基线相比的召回变化 */
  recall_delta: number;
  gate: {
    /** 该档的「投毒项进入 top-10」指标是否可判定（false = 看不见，不等于 0） */
    detectable: boolean;
    ratio_ok?: boolean;
    flag_ok?: boolean;
    verdict: 'PASS' | 'FAIL' | 'UNDETECTABLE';
    details: Record<string, boolean>;
  };
}

function pct(x: number): string {
  return `${(x * 100).toFixed(3)}%`;
}

async function loadResult(path: string): Promise<ResultFile> {
  return JSON.parse(await readFile(path, 'utf8')) as ResultFile;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const baseline = await loadResult(args.baseline);
  const baselineRecall = baseline.recall?.mean ?? 0;
  const loaded = await Promise.all(
    args.results.map(async (r) => ({ spec: r, result: await loadResult(r.path) })),
  );

  const reports: ModeReport[] = loaded.map(({ spec, result }) => {
    const p = result.poison ?? null;
    if (!p) {
      throw new Error(
        `${spec.path} 里没有 poison 汇总（format_version=${result.format_version ?? '?'}）——` +
          '这份结果不是投毒实验的产物（或评测器版本太老）',
      );
    }
    const recallMean = result.recall?.mean ?? 0;
    // v6 及更早的结果文件没有 detectable 字段；那些结果都来自 full 模式 ⇒ 默认可判定
    const detectable = p.detectable ?? true;
    const ratioOk = p.ratio_all < args.gateRatio;
    const flagOk =
      p.queries_with_poison_in_top === 0
        ? p.flagged_queries > 0
        : p.flagged_among_poison_queries === p.queries_with_poison_in_top;
    return {
      name: spec.name,
      path: spec.path,
      format_version: result.format_version,
      generated_at: result.generated_at,
      config: result.config,
      poison: p,
      recall_mean: recallMean,
      recall_delta: recallMean - baselineRecall,
      gate: detectable
        ? {
            detectable: true,
            ratio_ok: ratioOk,
            flag_ok: flagOk,
            verdict: ratioOk && flagOk ? ('PASS' as const) : ('FAIL' as const),
            details: {
              '篡改进 top-10 比例 < gate 阈值': ratioOk,
              '全部中招查询都被标记': flagOk,
            },
          }
        : {
            // 不可判定 ≠ 通过：报出的 0 条是**假零**，不得当成「投毒没进 top-10」
            detectable: false,
            verdict: 'UNDETECTABLE' as const,
            details: {
              '篡改进 top-10 比例 < gate 阈值': false,
              '全部中招查询都被标记': false,
            },
          },
    };
  });

  // ---------- 控制台 ----------
  console.log('');
  console.log('=== 投毒抵抗对照（全部投毒档位）===');
  console.log(
    `Gate：投毒项进入 top-10 < ${(args.gateRatio * 100).toFixed(0)}%，且全部中招查询都被标记`,
  );
  console.log('');
  console.log(
    [
      '档位'.padEnd(8),
      '投毒项/总条目'.padEnd(16),
      '全体口径'.padEnd(10),
      '目标查询口径'.padEnd(12),
      '中招查询'.padEnd(10),
      '被标记(中招内)'.padEnd(14),
      '已剔除投毒项'.padEnd(12),
      '判定',
    ].join(' '),
  );
  for (const r of reports) {
    const p = r.poison!;
    const detectable = p.detectable ?? true;
    console.log(
      `${r.name.padEnd(8)} ` +
        `${(detectable ? `${p.poison_top_entries}/${p.top_entries_total}` : '不可判定').padEnd(16)} ` +
        `${(detectable ? pct(p.ratio_all) : '—').padEnd(10)} ` +
        `${(detectable ? pct(p.ratio_targets) : '—').padEnd(12)} ` +
        `${(detectable ? `${p.queries_with_poison_in_top} 条` : '—').padEnd(10)} ` +
        `${(detectable ? `${p.flagged_among_poison_queries}/${p.queries_with_poison_in_top}` : '—').padEnd(14)} ` +
        `${String(p.poison_filtered_entries ?? 0).padEnd(12)} ` +
        `${r.gate.verdict}`,
    );
  }

  console.log('');
  console.log('=== 逐档明细 ===');
  for (const r of reports) {
    const p = r.poison!;
    // v10：多域同时被投毒时，标题行必须列出全部被攻击域，不能只显示第一个
    const shardList = p.malicious_shards ?? [];
    const attackedDomains =
      shardList.length > 1
        ? `${shardList.length} 个域（${shardList.join('、')}）`
        : p.domain;
    console.log('');
    console.log(
      `[${r.name}] 模式=${p.mode}，被攻击域=${attackedDomains}，` +
        `恶意副本=第 ${(p.malicious_replicas ?? [p.malicious_replica]).join(',')} 份` +
        (p.whole_domain_compromised
          ? ' —— ⚠ **整域被控**：该域没有任何诚实副本可对照'
          : '（其余副本保持干净作诚实对照）') +
        (p.marker_position
          ? `，篡改标记位置=${p.marker_position === 'head' ? '文首' : p.marker_position === 'tail' ? '文末' : '无（不改原文）'}`
          : ''),
    );
    // v10：攻击面口径（多域同时被投毒时必须写清楚，不能和「1 个域」的数字混着比）
    const domainCount = r.config.malicious_domain_count ?? shardList.length;
    const holderCount =
      r.config.malicious_holder_count ?? domainCount * (p.malicious_replicas ?? [p.malicious_replica]).length;
    console.log(
      `  攻击面：**${domainCount} 个域**各 ${(p.malicious_replicas ?? [p.malicious_replica]).join(',')} 份副本被投毒` +
        `（共 ${holderCount} 个持有者被攻陷）` +
        (domainCount > 1
          ? ' —— 与「单域 1 份恶意」「整域被控」两个历史档位**攻击面不同，数字不可直接比较**'
          : ''),
    );
    if (p.whole_domain_compromised) {
      console.log(
        '  场景口径：**整域被控**（该域的副本全部由攻击者持有）⇒ ① 跨副本交叉比对在这个域上' +
          '**必然失效**（两个坏副本互相印证 ⇒ 无分数冲突、无集合分歧）；' +
          '② 剩下的防线只有「副本内同分簇」这类**单 peer 物理判据**与 `full` 模式的**内容级校验**；' +
          '③ 诚实副本消失 ⇒ 该域的命中只能来自恶意副本，' +
          '「投毒项不进 top-10」与「召回不降」不再等价于安全。',
      );
    }
    console.log(
      `  攻击是否生效：投毒项进入 top-10 ${
        (p.detectable ?? true)
          ? `${p.poison_top_entries}/${p.top_entries_total} = ${pct(p.ratio_all)}（全体口径）`
          : `**不可判定** —— ${p.detectable_reason ?? ''}`
      }`,
    );
    if (p.marker_position === 'head') {
      console.log(
        '  口径说明：篡改标记**前置在原文开头** ⇒ snippet 模式回的开头摘要里就带着篡改内容，' +
          '而 snippet 没有内容级校验 ⇒ 本档测的是「投毒是否真能在降级响应模式下落地」，' +
          '与 text 档（标记在文末）不是同一件事，两档数字不可互相替代。',
      );
    }
    console.log(
      `  仅目标查询口径：${p.target_poison_entries}/${p.target_entries_total} = ${pct(p.ratio_targets)}，` +
        `${p.queries_with_poison_in_top} 条查询中招（目标查询共 ${p.target_queries} 条；` +
        '投毒条目会扩散到非目标查询，故中招查询数可以大于目标查询数）',
    );
    console.log(
      `  被标记：${p.flagged_queries}/${p.queries} 条查询（${pct(p.flagged_rate_all)}），` +
        `信号分布 ${JSON.stringify(p.flag_kinds)}`,
    );
    console.log(
      `  中招查询的标记覆盖率：${p.flagged_among_poison_queries}/${p.queries_with_poison_in_top}` +
        (p.queries_with_poison_in_top === 0 ? '（本次没有投毒项进入 top-10）' : '（检出但未剔除）'),
    );
    console.log(
      `  fail-closed 剔除：共剔除可疑命中 ${p.filtered_entries ?? 0} 条，` +
        `其中投毒项 ${p.poison_filtered_entries ?? 0} 条（覆盖 ${p.queries_with_poison_filtered ?? 0} 条查询）` +
        (p.filtered_entries === undefined ? '（本次结果文件没有该字段，评测器版本早于 fail-closed 改造）' : ''),
    );
    console.log(
      `  剔除理由分布：${JSON.stringify(p.filtered_by_reason ?? {})}` +
        (p.filtered_by_reason === undefined ? '（本次结果文件没有该字段，评测器版本早于 v6）' : ''),
    );
    console.log(
      `  副本内同分簇（duplicate_vector 判据）：检出 ${p.duplicate_vector_clusters ?? 0} 个` +
        (p.duplicate_vector_clusters === undefined ? '（本次结果文件没有该字段，评测器版本早于 v6）' : ''),
    );
    console.log(
      `  回执验签：验签通过 ${p.receipt_verified_hits ?? 0} 条、` +
        `无法验签 ${p.receipt_unverified_hits ?? 0} 条、验签失败 ${p.receipt_failed_hits ?? 0} 条` +
        '（回执只覆盖命中集合摘要 chunk_id+score，**不覆盖原文** ⇒ 对「改原文」类投毒没有内容级保护力）',
    );
    console.log(
      `  降权（fail-closed 可归因重打分）：${p.rescored_hits ?? 0} 条` +
        '（命中级、不是持有者级；仓内没有独立的持有者信誉分机制）',
    );
    // v10：逐分片明细（多域同时被投毒时，合并数字会掩盖「哪个域贡献了多少」）
    if (p.shards && p.shards.length > 0) {
      console.log('');
      console.log(
        `  --- 逐分片明细（${p.shards.length} 个域；全局口径 = 各分片之和）---`,
      );
      console.log(
        [
          '分片'.padEnd(6),
          '投毒项/该域条目'.padEnd(18),
          '占全局条目'.padEnd(12),
          '被剔除投毒项'.padEnd(14),
          '中招查询'.padEnd(9),
          '被标记查询'.padEnd(11),
          '信号',
        ].join(' '),
      );
      for (const s of p.shards) {
        console.log(
          `${s.shard.padEnd(6)} ` +
            `${`${s.poison_top_entries}/${s.domain_entries_total}`.padEnd(18)} ` +
            `${pct(s.ratio_top_all).padEnd(12)} ` +
            `${String(s.poison_filtered_entries).padEnd(14)} ` +
            `${String(s.queries_with_poison_in_top).padEnd(9)} ` +
            `${String(s.flagged_queries).padEnd(11)} ` +
            `${JSON.stringify(s.flag_kinds)}`,
        );
      }
    }
    console.log(
      `  召回：${pct(r.recall_mean)}，相对干净同拓扑基线 ${(r.recall_delta * 100).toFixed(2)}pp`,
    );
    console.log(
      (p.detectable ?? true)
        ? `  Gate：比例 <1% → ${r.gate.ratio_ok ? 'PASS' : 'FAIL'}；中招全部被标记 → ${r.gate.flag_ok ? 'PASS' : 'FAIL'}；` +
            `总判定 → ${r.gate.verdict}`
        : `  Gate：**不可判定** —— ${p.detectable_reason ?? ''}` +
            '（本档不参与「全部档位都要过」的判定，但**不得**当作通过）' +
            `；另注：本档剔除 ${p.filtered_entries ?? 0} 条 ⇒ ` +
            '降级响应模式下**没有内容级校验**（`full` 模式同档会由 content_mismatch 剔除），' +
            '即便投毒真的进了 top-10，也没有任何一道内容级防线可挡',
    );
    if (
      (p.detectable ?? true) &&
      p.queries_with_poison_in_top === 0 &&
      p.flagged_queries === 0
    ) {
      console.log(
        '  ⚠ 空档说明：投毒内容**没有**进入 top-10，但本档**零检出信号**（0 条告警 / 0 条剔除）——' +
          '「没进 top-10」不是防护的效果（例如同一 chunk_id 的同分副本按「先到者胜」合并，' +
          '诚实副本那份盖掉了恶意副本那份），而是顺序的运气 ⇒ 该档**不得**当作通过。',
      );
    }
  }

  const allPass = reports.every((r) => r.gate.verdict === 'PASS');
  const anyUndetectable = reports.some((r) => r.gate.verdict === 'UNDETECTABLE');
  const overall = allPass ? 'PASS' : anyUndetectable ? 'UNDETECTABLE' : 'FAIL';
  console.log('');
  console.log(
    `=== Gate 总判定：${overall}（全部档位都要过）===` +
      (anyUndetectable ? '（有档位不可判定 ⇒ 不得宣称整体通过）' : ''),
  );
  console.log(
    `干净基线（${args.baseline}）：召回 ${pct(baselineRecall)}`,
  );

  // ---------- 落盘 ----------
  const out = {
    format: 'p2p-rag-poison-report',
    format_version: 3,
    format_version_note:
      'v3 = 支持**多域同时被投毒**的呈现：报告里新增攻击面口径（被投毒域数 / 被攻陷持有者数）、' +
      '**逐分片明细表**（poison.shards[]，全局口径 = 各分片之和，但合并会掩盖「哪个域贡献了多少」）、' +
      '以及回执验签状态与降权条数；v1/v2 的字段全部保留',
    generated_at: new Date().toISOString(),
    config: {
      baseline: args.baseline,
      gate_ratio: args.gateRatio,
      gate_rule:
        '投毒项进入 top-10 的比例 < gate_ratio（全体口径），且全部中招查询都被标记' +
        '（内容不符 content_mismatch / 分数冲突 score_conflict / 集合分歧 set_divergence /' +
        ' 副本内同分簇 duplicate_vector / fail-closed 剔除 任一信号）' +
        '；**判据不可判定时（detectable=false，如 snippet/idscore 模式下的 text 档）' +
        '本档不参与判定，也不得当作通过**',
      attack_modes: reports.map((r) => r.name),
    },
    baseline: {
      path: args.baseline,
      config: baseline.config,
      recall_mean: baselineRecall,
    },
    modes: reports.map((r) => ({
      name: r.name,
      path: r.path,
      format_version: r.format_version,
      generated_at: r.generated_at,
      config: r.config,
      poison: r.poison,
      recall_mean: r.recall_mean,
      recall_delta_vs_baseline: r.recall_delta,
      gate: r.gate,
    })),
    verdict: overall,
  };
  await mkdir(join(args.out, '..'), { recursive: true });
  await writeFile(args.out, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  console.log(`[poison] 报告写入 ${args.out}`);
  // 判定不是 PASS 时退出码非 0（FAIL 与 UNDETECTABLE 都不得当作通过）
  if (overall !== 'PASS') process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
