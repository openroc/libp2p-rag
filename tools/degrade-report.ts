/**
 * 降级召回对照报告（Phase 2 · P2-2）。
 *
 * 把「基线（R=1 全活）」和若干「降级场景」的结果并排放，给出**三个口径**的召回
 * 与相对基线的下降，并按设计 Gate「降级召回 ≥ 基线 −10%」判定。
 *
 * 三个口径（口径定义见 packages/core/src/recall.ts）：
 *   1. chunk_id 严格：P2P top-k 命中 ground truth 的比例（少一个 id 就算少一分）
 *   2. 分母修正：按「可达上限」归一化（ground truth 里的重复 id 不该拉低分数）
 *   3. 文本等价：漏项若被高度相似的等价片段替代，仍算命中
 *
 * **三个口径必须并列**：只看一个会得出不同结论 —— 例如严格口径 97.50%、
 * 文本等价口径 100.00%，差的正是「近重复切块的排序竞争」，不是分布式丢数据。
 *
 * 用法：
 *   node tools/degrade-report.ts --evalset evalset/evalset.json --shards-dir corpus/shards \
 *     --baseline evalset/result.json \
 *     --scenario "R2全活=evalset/result-r2-alive.json" \
 *     --scenario "R2杀一份=evalset/result-r2-killone.json:gate" \
 *     --scenario "R2杀光s00=evalset/result-r2-killall-s00.json:floor" \
 *     --out evalset/degrade-report.json
 *
 * **场景角色**（`名称=文件[:角色]`，缺省角色 = `gate`）：
 * - `gate`：**参与 Gate 判定**。对应设计 §7.3「单 peer 不可达时的结果集召回
 *   ≥ 基线 −10%（需 R≥2 复制）」—— 典型场景是「每分片杀一份副本」（域仍有持有者）。
 * - `floor`：**不参与 Gate**，只报数。当作「无冗余时的召回下界」：
 *   整个域的副本全灭 = 该域 1/8 的语料彻底不可达，
 *   把这种场景混进 Gate 会让「单 peer 不可达」的判定线失去意义。
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { loadChunkTexts, recallSummary } from '../packages/core/src/recall.ts';
import type { GroundTruth, RecallKindSummary, RecallRow } from '../packages/core/src/recall.ts';

interface Args {
  evalset: string;
  shardsDir: string;
  baseline: string;
  scenarios: { name: string; path: string; role: 'gate' | 'floor' }[];
  dupThreshold: number;
  /** Gate：降级召回相对基线最多下降多少（绝对值，如 0.10 = 10 个百分点） */
  gateDrop: number;
  out: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    evalset: 'evalset/evalset.json',
    shardsDir: 'corpus/shards',
    baseline: 'evalset/result.json',
    scenarios: [],
    dupThreshold: 0.6,
    gateDrop: 0.1,
    out: 'evalset/degrade-report.json',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    const next = (): string => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} 缺少取值`);
      i += 1;
      return v;
    };
    if (a === '--evalset') args.evalset = next();
    else if (a === '--shards-dir') args.shardsDir = next();
    else if (a === '--baseline') args.baseline = next();
    else if (a === '--scenario') {
      const spec = next();
      const idx = spec.indexOf('=');
      if (idx <= 0) throw new Error(`--scenario 格式应为 名称=结果文件[:角色]，收到：${spec}`);
      const name = spec.slice(0, idx);
      const rest = spec.slice(idx + 1);
      // 角色后缀：`名称=文件:gate` / `名称=文件:floor`（缺省 gate）
      const colon = rest.lastIndexOf(':');
      let path = rest;
      let role: 'gate' | 'floor' = 'gate';
      if (colon > 0) {
        const tail = rest.slice(colon + 1);
        if (tail === 'gate' || tail === 'floor') {
          path = rest.slice(0, colon);
          role = tail;
        }
      }
      args.scenarios.push({ name, path, role });
    } else if (a === '--dup-threshold') args.dupThreshold = Number(next());
    else if (a === '--gate-drop') args.gateDrop = Number(next());
    else if (a === '--out') args.out = next();
  }
  if (args.scenarios.length === 0) {
    throw new Error('至少要给一个 --scenario 名称=结果文件');
  }
  if (!(args.gateDrop >= 0 && args.gateDrop <= 1)) {
    throw new Error(`--gate-drop 必须在 [0,1] 之间，收到 ${args.gateDrop}`);
  }
  return args;
}

interface EvalsetFile {
  corpus: { chunk_count: number; shards: number; base_domain: string; embed_fp: string };
  queries: { q_id: string; kind: string; text: string; info_code: string }[];
  ground_truth: GroundTruth;
}

interface ResultFile {
  format_version?: number;
  config: {
    queries?: number;
    k?: number;
    k_prime?: number;
    modes?: string[];
    domains?: number;
    scenario?: string;
    replicas?: number;
    kill_plan?: string;
    alive_processes?: number;
    serve_processes?: number;
  };
  per_query: (RecallRow & {
    degraded_domains?: number;
    unreachable_domains?: number;
    replica_confirmed_hits?: number;
    replica_score_conflicts?: number;
    replica_set_divergences?: number;
    candidates?: number;
    answered_peers?: number;
  })[];
}

interface ScenarioReport {
  name: string;
  path: string;
  /** 场景角色：gate = 参与 Gate 判定；floor = 只报数（无冗余召回下界） */
  role: 'gate' | 'floor';
  format_version?: number;
  config: ResultFile['config'];
  metrics: RecallKindSummary;
  by_kind: Record<string, RecallKindSummary>;
  /** 降级 / 副本统计（来自 per_query） */
  degraded_queries: number;
  degraded_domain_turns: number;
  /** 域完全不可达（候选存在但全员失联）——是硬失败，不算「降级但可用」 */
  unreachable_queries: number;
  unreachable_domain_turns: number;
  replica_confirmed_hits: number;
  replica_score_conflicts: number;
  replica_set_divergences: number;
  queries: number;
}

function pct(x: number): string {
  return `${(x * 100).toFixed(2)}%`;
}

async function loadResult(path: string): Promise<ResultFile> {
  const raw = await readFile(path, 'utf8');
  return JSON.parse(raw) as ResultFile;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const evalset = JSON.parse(await readFile(args.evalset, 'utf8')) as EvalsetFile;
  const queryInfoCode = new Map(evalset.queries.map((q) => [q.q_id, q.info_code]));

  // ---------- 读所有结果文件 ----------
  const baseline = await loadResult(args.baseline);
  const scenarios = await Promise.all(
    args.scenarios.map(async (s) => ({ spec: s, result: await loadResult(s.path) })),
  );

  // ---------- 收集需要的 chunk（ground truth + 各类 top-k） ----------
  const needed = new Set<string>();
  for (const g of Object.values(evalset.ground_truth)) {
    for (const item of g) needed.add(item.chunk_id);
  }
  for (const r of [baseline, ...scenarios.map((s) => s.result)]) {
    for (const row of r.per_query) for (const id of row.top_ids) needed.add(id);
  }
  console.log(`[degrade] 需要读取 ${needed.size} 段文本（做文本等价判定用）`);

  const shardDirs: string[] = [];
  for (let i = 0; i < evalset.corpus.shards; i += 1) {
    shardDirs.push(join(args.shardsDir, `s${String(i).padStart(2, '0')}`));
  }
  const chunkTexts = await loadChunkTexts(shardDirs, needed);
  console.log(`[degrade] 载入 ${chunkTexts.size} 段文本`);

  // ---------- 逐个算三口径 ----------
  const build = (
    name: string,
    path: string,
    role: 'gate' | 'floor',
    result: ResultFile,
  ): ScenarioReport => {
    const { by_kind, all } = recallSummary(
      result.per_query,
      evalset.ground_truth,
      chunkTexts,
      args.dupThreshold,
      queryInfoCode,
    );
    return {
      name,
      path,
      role,
      format_version: result.format_version,
      config: result.config,
      metrics: all,
      by_kind,
      degraded_queries: result.per_query.filter((r) => (r.degraded_domains ?? 0) > 0).length,
      degraded_domain_turns: result.per_query.reduce((s, r) => s + (r.degraded_domains ?? 0), 0),
      unreachable_queries: result.per_query.filter((r) => (r.unreachable_domains ?? 0) > 0).length,
      unreachable_domain_turns: result.per_query.reduce(
        (s, r) => s + (r.unreachable_domains ?? 0),
        0,
      ),
      replica_confirmed_hits: result.per_query.reduce((s, r) => s + (r.replica_confirmed_hits ?? 0), 0),
      replica_score_conflicts: result.per_query.reduce(
        (s, r) => s + (r.replica_score_conflicts ?? 0),
        0,
      ),
      replica_set_divergences: result.per_query.reduce(
        (s, r) => s + (r.replica_set_divergences ?? 0),
        0,
      ),
      queries: result.per_query.length,
    };
  };

  const baselineReport = build('基线 R=1 全活', args.baseline, 'gate', baseline);
  const reports = scenarios.map((s) => build(s.spec.name, s.spec.path, s.spec.role, s.result));

  // ---------- 对照表 ----------
  console.log('');
  console.log('=== 降级召回对照（三口径并列）===');
  console.log(
    `Gate：降级召回 ≥ 基线 − ${(args.gateDrop * 100).toFixed(0)} 个百分点（三个口径都要过）`,
  );
  console.log('');
  const header = [
    '场景'.padEnd(22),
    '角色'.padEnd(6),
    'R'.padEnd(3),
    'k′'.padEnd(4),
    '严格'.padEnd(9),
    '分母修正'.padEnd(10),
    '文本等价'.padEnd(10),
    'Δ严格'.padEnd(9),
    'Δ分母'.padEnd(9),
    'Δ等价'.padEnd(9),
    '判定',
  ];
  console.log(header.join(' '));

  const rows: {
    name: string;
    role: 'gate' | 'floor';
    strict: number;
    normalized: number;
    equivalent: number;
    d_strict: number;
    d_normalized: number;
    d_equivalent: number;
    /** gate 场景才有判定；floor 场景为 null（不参与 Gate） */
    verdict: 'PASS' | 'FAIL' | null;
    details: Record<string, boolean>;
  }[] = [];

  const b = baselineReport.metrics;
  for (const rep of reports) {
    const m = rep.metrics;
    const dStrict = m.mean_recall - b.mean_recall;
    const dNorm = m.mean_recall_normalized - b.mean_recall_normalized;
    const dEquiv = m.mean_recall_equivalent - b.mean_recall_equivalent;
    const details = {
      严格: dStrict >= -args.gateDrop,
      分母修正: dNorm >= -args.gateDrop,
      文本等价: dEquiv >= -args.gateDrop,
    };
    const verdict = Object.values(details).every(Boolean) ? 'PASS' : 'FAIL';
    rows.push({
      name: rep.name,
      role: rep.role,
      strict: m.mean_recall,
      normalized: m.mean_recall_normalized,
      equivalent: m.mean_recall_equivalent,
      d_strict: dStrict,
      d_normalized: dNorm,
      d_equivalent: dEquiv,
      verdict: rep.role === 'gate' ? verdict : null,
      details,
    });
    console.log(
      `${rep.name.padEnd(22)} ${rep.role.padEnd(6)} ${String(rep.config.replicas ?? 1).padEnd(3)} ` +
        `${String(rep.config.k_prime ?? '-').padEnd(4)} ` +
        `${pct(m.mean_recall).padEnd(9)} ${pct(m.mean_recall_normalized).padEnd(10)} ` +
        `${pct(m.mean_recall_equivalent).padEnd(10)} ` +
        `${(dStrict * 100).toFixed(2).padStart(7)}pp ${(dNorm * 100).toFixed(2).padStart(7)}pp ` +
        `${(dEquiv * 100).toFixed(2).padStart(7)}pp  ${rep.role === 'gate' ? verdict : '—'}`,
    );
  }
  console.log('');
  console.log(
    `基线（R=1 全活，k′=${baseline.config.k_prime ?? '-'}）：严格 ${pct(b.mean_recall)}｜` +
      `分母修正 ${pct(b.mean_recall_normalized)}｜文本等价 ${pct(b.mean_recall_equivalent)}｜` +
      `真丢 ${b.missing_items} 项（等价替代 ${b.duplicate_items} 项）`,
  );

  // ---------- 降级 / 副本明细 ----------
  console.log('');
  console.log('=== 降级标记与副本比对 ===');
  for (const rep of reports) {
    console.log(
      `${rep.name.padEnd(22)} 降级查询 ${rep.degraded_queries}/${rep.queries}（降级域次 ${rep.degraded_domain_turns}）｜` +
        `完全不可达查询 ${rep.unreachable_queries}/${rep.queries}（不可达域次 ${rep.unreachable_domain_turns}）｜` +
        `多副本确认命中 ${rep.replica_confirmed_hits}｜分数冲突 ${rep.replica_score_conflicts}｜集合分歧 ${rep.replica_set_divergences}`,
    );
  }

  const gateRows = rows.filter((r) => r.role === 'gate');
  const floorRows = rows.filter((r) => r.role === 'floor');
  const allPass = gateRows.every((r) => r.verdict === 'PASS');
  console.log('');
  console.log(
    `=== Gate 总判定：${allPass ? 'PASS' : 'FAIL'}（只统计 role=gate 的 ${gateRows.length} 个场景）===`,
  );
  if (floorRows.length > 0) {
    console.log('');
    console.log('=== 无冗余召回下界（role=floor，不参与 Gate）===');
    for (const r of floorRows) {
      console.log(
        `${r.name.padEnd(22)} Δ严格 ${(r.d_strict * 100).toFixed(2)}pp｜` +
          `Δ分母 ${(r.d_normalized * 100).toFixed(2)}pp｜Δ等价 ${(r.d_equivalent * 100).toFixed(2)}pp` +
          `（整域副本全灭 = 该域语料彻底不可达）`,
      );
    }
  }

  // ---------- 落盘 ----------
  const out = {
    format: 'p2p-rag-degrade-report',
    format_version: 2,
    generated_at: new Date().toISOString(),
    config: {
      evalset: args.evalset,
      shards_dir: args.shardsDir,
      dup_threshold: args.dupThreshold,
      gate_drop: args.gateDrop,
      gate_rule:
        '降级召回 ≥ 基线 − gate_drop（三个口径都要满足）；只对 role=gate 的场景判定，role=floor 只报数',
      gate_scenario_names: gateRows.map((r) => r.name),
      floor_scenario_names: floorRows.map((r) => r.name),
    },
    baseline: {
      name: baselineReport.name,
      path: args.baseline,
      config: baselineReport.config,
      metrics: baselineReport.metrics,
      by_kind: baselineReport.by_kind,
    },
    scenarios: reports.map((rep, i) => ({
      name: rep.name,
      path: rep.path,
      role: rep.role,
      format_version: rep.format_version,
      config: rep.config,
      metrics: rep.metrics,
      by_kind: rep.by_kind,
      degraded_queries: rep.degraded_queries,
      degraded_domain_turns: rep.degraded_domain_turns,
      unreachable_queries: rep.unreachable_queries,
      unreachable_domain_turns: rep.unreachable_domain_turns,
      replica_confirmed_hits: rep.replica_confirmed_hits,
      replica_score_conflicts: rep.replica_score_conflicts,
      replica_set_divergences: rep.replica_set_divergences,
      delta_vs_baseline: {
        strict: rows[i]!.d_strict,
        normalized: rows[i]!.d_normalized,
        equivalent: rows[i]!.d_equivalent,
      },
      gate: {
        participates: rep.role === 'gate',
        verdict: rows[i]!.verdict,
        details: rows[i]!.details,
      },
    })),
    /** 参与 Gate 判定的场景（role=gate） */
    gate_scenarios: rows
      .map((r, i) => ({ name: r.name, role: r.role, verdict: r.verdict, details: r.details, index: i }))
      .filter((r) => r.role === 'gate'),
    /** 只报数、不参与 Gate 的场景（role=floor）：无冗余时的召回下界 */
    floor_scenarios: rows
      .map((r, i) => ({
        name: r.name,
        role: r.role,
        delta: {
          strict: r.d_strict,
          normalized: r.d_normalized,
          equivalent: r.d_equivalent,
        },
        index: i,
      }))
      .filter((r) => r.role === 'floor'),
    verdict: allPass ? 'PASS' : 'FAIL',
  };
  await mkdir(join(args.out, '..'), { recursive: true });
  await writeFile(args.out, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  console.log(`[degrade] 报告写入 ${args.out}`);

  if (!allPass) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
