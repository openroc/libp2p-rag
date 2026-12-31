/**
 * 召回损失归因：把「P2P top-k 没命中 ground truth」的每一项拆成两类
 *   - 等价片段竞争（duplicate）：P2P 返回了与漏掉项**高度相似的另一段**（近重复研报片段）
 *     → 排序等价、chunk_id 不同，不是分布式丢数据；
 *   - 真丢（missing）：返回的 top-k 里没有与漏掉项相近的替代物 → 分布式行为确实丢了。
 *
 * 相似度用字符 3-gram Jaccard（无需模型，纯字符串、可复现）。
 *
 * 三个口径（严格 / 分母修正 / 文本等价）的定义与实现放在
 * `packages/core/src/recall.ts`（可被 node --test 覆盖），
 * 本脚本只负责读结果、打印与出 JSON —— **口径只有一份实现**。
 *
 * 用法：
 *   node tools/analyze-recall.ts --shards-dir corpus/shards --evalset evalset/evalset.json \
 *     --result evalset/result.json --dup-threshold 0.6
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { loadChunkTexts, recallSummary } from '../packages/core/src/recall.ts';
import type { GroundTruth, RecallRow, RowMetrics } from '../packages/core/src/recall.ts';

interface Args {
  shardsDir: string;
  evalset: string;
  result: string;
  dupThreshold: number;
  examples: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    shardsDir: 'corpus/shards',
    evalset: 'evalset/evalset.json',
    result: 'evalset/result.json',
    dupThreshold: 0.6,
    examples: 3,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    const next = (): string => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} 缺少取值`);
      i += 1;
      return v;
    };
    if (a === '--shards-dir') args.shardsDir = next();
    else if (a === '--evalset') args.evalset = next();
    else if (a === '--result') args.result = next();
    else if (a === '--dup-threshold') args.dupThreshold = Number(next());
    else if (a === '--examples') args.examples = Number(next());
  }
  return args;
}

interface EvalsetFile {
  corpus: { chunk_count: number; shards: number };
  queries: { q_id: string; kind: string; text: string; info_code: string }[];
  ground_truth: GroundTruth;
}

interface ResultFile {
  config: { queries: number; k: number; k_prime: number };
  per_query: RecallRow[];
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const evalset = JSON.parse(await readFile(args.evalset, 'utf8')) as EvalsetFile;
  const result = JSON.parse(await readFile(args.result, 'utf8')) as ResultFile;

  // 只载入**用得到的** chunk 文本（ground truth + 返回的 top-k）：
  // 全量语料约 4 GB，全读既慢又占内存。
  const needed = new Set<string>();
  for (const g of Object.values(evalset.ground_truth)) {
    for (const item of g) needed.add(item.chunk_id);
  }
  for (const row of result.per_query) for (const id of row.top_ids) needed.add(id);

  const dirs: string[] = [];
  for (let i = 0; i < evalset.corpus.shards; i += 1) {
    dirs.push(join(args.shardsDir, `s${String(i).padStart(2, '0')}`));
  }
  const chunks = await loadChunkTexts(dirs, needed);
  console.log(`[analyze] 载入 ${chunks.size} 段（需要 ${needed.size} 段）`);

  const queryById = new Map(evalset.queries.map((q) => [q.q_id, q]));
  const queryInfoCode = new Map(evalset.queries.map((q) => [q.q_id, q.info_code]));

  const { by_kind, all, rows } = recallSummary(
    result.per_query,
    evalset.ground_truth,
    chunks,
    args.dupThreshold,
    queryInfoCode,
  );

  const out: Record<string, unknown> = {
    dup_threshold: args.dupThreshold,
    similarity: 'char-3gram jaccard',
    by_kind: {},
  };
  console.log('');
  console.log('=== 召回损失归因 ===');
  for (const [kind, summary] of Object.entries({ ...by_kind, ALL: all })) {
    console.log(
      `[${kind}] n=${summary.n} 平均 recall=${(summary.mean_recall * 100).toFixed(2)}%｜` +
        `文本等价口径 ${(summary.mean_recall_equivalent * 100).toFixed(2)}%｜` +
        `归一化口径 ${(summary.mean_recall_normalized * 100).toFixed(2)}%｜` +
        `分母口径损失 ${(summary.mean_ceiling_loss * 100).toFixed(2)}%（含重复 id 的查询 ${summary.queries_with_dup_gt}）｜` +
        `漏项 ${summary.missed_items}（等价片段 ${summary.duplicate_items} / 真丢 ${summary.missing_items}）｜` +
        `含真丢的查询 ${summary.queries_with_real_missing}`,
    );
  }

  // 最差的几条
  const allWorst = rows
    .filter((m) => m.missing > 0)
    .sort((a, b) => a.strict - b.strict)
    .slice(0, 10)
    .map((m) => ({
      q_id: m.q_id,
      kind: m.kind,
      recall: m.strict,
      missing: m.missing,
      dup: m.duplicate,
    }));
  console.log('');
  console.log('最差 10 条查询：');
  for (const w of allWorst) {
    console.log(
      `  ${w.q_id} (${w.kind}) recall=${(w.recall * 100).toFixed(1)}%｜真丢 ${w.missing}｜等价替代 ${w.dup}`,
    );
  }
  (out['worst'] as unknown[]) = allWorst;

  // ---------- 等价片段样例 ----------
  const examples: unknown[] = [];
  for (const m of rows as RowMetrics[]) {
    if (examples.length >= args.examples) break;
    const q = queryById.get(m.q_id);
    if (!q) continue;
    for (const sub of m.substitutes) {
      if (sub.similarity < args.dupThreshold) continue;
      const gt = chunks.get(sub.missed_id);
      const sb = chunks.get(sub.substitute_id);
      if (!gt || !sb) continue;
      const ex = {
        q_id: m.q_id,
        query: q.text.slice(0, 90),
        missed_gt: {
          chunk_id: gt.chunk_id,
          info_code: gt.info_code,
          title: gt.title,
          text: gt.text.slice(0, 160),
        },
        substituted_by_p2p: {
          chunk_id: sb.chunk_id,
          info_code: sb.info_code,
          title: sb.title,
          text: sb.text.slice(0, 160),
        },
        similarity: sub.similarity,
      };
      examples.push(ex);
      console.log('');
      console.log(`样例 ${examples.length}｜${m.q_id}（${m.kind}）相似度 ${sub.similarity.toFixed(4)}`);
      console.log(`  查询：${q.text.slice(0, 80)}`);
      console.log(
        `  漏掉的 ground truth（${gt.info_code}｜${gt.title}）：${gt.text.slice(0, 120)}`,
      );
      console.log(
        `  P2P 实际返回（${sb.info_code}｜${sb.title}）：${sb.text.slice(0, 120)}`,
      );
      break;
    }
  }

  (out['examples'] as unknown[]) = examples;

  console.log('');
  console.log(JSON.stringify(out, null, 2));
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
