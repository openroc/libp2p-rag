/**
 * 召回口径（三个口径并列，见设计 §7.3 与 Phase 2 降级召回实测）。
 *
 * 同一个「P2P top-k vs 中心化 ground truth」的对比，可以有三种说法，
 * 必须**并列给出**，不能只报一个：
 *
 * 1. **chunk_id 严格口径**：P2P 返回的 top-k 里，chunk_id 命中 ground truth 的比例。
 *    最严格 —— 少一个 id 就算少一分。
 * 2. **分母修正口径（归一化）**：ground truth 里可能出现**重复 id**
 *    （同一段内容被多条查询引用），去重后分母变小 ⇒ 严格口径天然被拉低。
 *    这里用「可达上限」= 唯一 id 数 / 条目数，把每条查询归一化到 [0,1]。
 * 3. **文本等价口径**：漏掉的 ground truth 项若被**高度相似的等价片段**替代
 *    （同一研报的近重复切块），排序上是等价的，不该算作真丢。
 *    相似度用字符 3-gram Jaccard（纯字符串、可复现，不依赖模型）。
 *
 * 这三个口径的差别只在**归因**，不影响「分布式有没有丢数据」的判断：
 * 三个口径都下降 ⇒ 一定丢了；三个口径都不降 ⇒ 没丢。
 *
 * 本模块是纯函数 + 一个流式读取辅助，放在 core 里以便被 `node --test` 覆盖。
 */

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

/** 参与文本等价判定的 chunk 文本（只要用得到的字段） */
export interface ChunkText {
  chunk_id: string;
  text: string;
  info_code: string;
  title: string;
}

/** 评测结果里的一条查询明细（与 tools/eval-p2p.ts 输出的 per_query 对齐） */
export interface RecallRow {
  q_id: string;
  kind: string;
  /** 严格口径召回（= 命中数 / ground truth 条目数） */
  recall: number;
  /** P2P 最终返回的 top-k chunk_id */
  top_ids: string[];
}

/** ground truth：q_id → 命中项（chunk_id + 中心化分数） */
export type GroundTruth = Record<string, { chunk_id: string; score: number }[]>;

/** 某一类查询（kind 或 'ALL'）的汇总 */
export interface RecallKindSummary {
  n: number;
  /** 口径 1：chunk_id 严格 */
  mean_recall: number;
  /** 口径 3：文本等价 */
  mean_recall_equivalent: number;
  /** 口径 2：分母修正（归一化） */
  mean_recall_normalized: number;
  /** ground truth 里含重复 id 造成的分母损失 */
  mean_ceiling_loss: number;
  queries_with_dup_gt: number;
  missed_items: number;
  /** 漏项里被等价片段替代的数量 */
  duplicate_items: number;
  /** 真丢（既没命中、也没有等价替代） */
  missing_items: number;
  same_report_missed: number;
  queries_with_real_missing: number;
}

/** 字符 3-gram 集合 */
export function grams(text: string): Set<string> {
  const clean = text.replace(/\s+/g, '');
  const out = new Set<string>();
  if (clean.length < 3) {
    if (clean.length > 0) out.add(clean);
    return out;
  }
  for (let i = 0; i + 3 <= clean.length; i += 1) out.add(clean.slice(i, i + 3));
  return out;
}

/** 两个集合的 Jaccard 相似度 */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter += 1;
  return (inter / (a.size + b.size - inter));
}

/**
 * 从若干语料目录里**只**取出需要的 chunk 文本。
 *
 * 全量语料约 4 GB，`readFile` + `split` 会撞 Node 的 2 GiB buffer 上限；
 * 这里逐行流式读，并先用正则抠出 chunk_id 判是否命中，
 * 只有需要的行才 `JSON.parse` —— 解析量比全量少两个数量级。
 */
export async function loadChunkTexts(
  dirs: string[],
  ids: Set<string>,
): Promise<Map<string, ChunkText>> {
  const out = new Map<string, ChunkText>();
  const idRe = /"chunk_id"\s*:\s*"([^"]+)"/;
  for (const dir of dirs) {
    const input = createReadStream(join(dir, 'chunks.jsonl'), { encoding: 'utf8' });
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const m = idRe.exec(trimmed);
      if (!m) continue;
      const id = m[1]!;
      if (!ids.has(id) || out.has(id)) continue;
      const row = JSON.parse(trimmed) as {
        chunk_id: string;
        text: string;
        source?: { info_code?: string; title?: string };
      };
      out.set(id, {
        chunk_id: id,
        text: row.text ?? '',
        info_code: row.source?.info_code ?? '',
        title: row.source?.title ?? '',
      });
    }
  }
  return out;
}

/** 单条查询的三口径结果 */
export interface RowMetrics {
  q_id: string;
  kind: string;
  strict: number;
  equivalent: number;
  normalized: number;
  ceiling: number;
  missed: number;
  duplicate: number;
  missing: number;
  same_report: number;
  /** 每个漏项的最接近替代物（用于样例展示与事后核对） */
  substitutes: { missed_id: string; substitute_id: string; similarity: number }[];
}

/**
 * 逐条计算三口径指标。
 *
 * @param rows        评测结果的 per_query 明细
 * @param groundTruth 中心化全量 ground truth
 * @param chunkTexts  参与等价判定的 chunk 文本（缺失时按空串处理）
 * @param dupThreshold 判定「等价替代」的 Jaccard 阈值
 */
export function rowMetrics(
  rows: RecallRow[],
  groundTruth: GroundTruth,
  chunkTexts: Map<string, ChunkText>,
  dupThreshold: number,
  /** q_id → 该查询所属研报编号（用于统计「同研报漏项」） */
  queryInfoCode?: Map<string, string>,
): RowMetrics[] {
  const out: RowMetrics[] = [];
  for (const row of rows) {
    const truth = (groundTruth[row.q_id] ?? []).map((g) => g.chunk_id);
    const truthSet = new Set(truth);
    const returned = new Set(row.top_ids);
    const missedIds = truth.filter((id) => !returned.has(id));

    let missing = 0;
    let duplicate = 0;
    let sameReport = 0;
    const substitutes: { missed_id: string; substitute_id: string; similarity: number }[] = [];
    for (const id of missedIds) {
      const gt = chunkTexts.get(id);
      const gtGrams = grams(gt?.text ?? '');
      let best = 0;
      let bestId = '';
      for (const rid of row.top_ids) {
        const r = chunkTexts.get(rid);
        if (!r) continue;
        const s = jaccard(gtGrams, grams(r.text));
        if (s > best) {
          best = s;
          bestId = rid;
        }
      }
      substitutes.push({ missed_id: id, substitute_id: bestId, similarity: Number(best.toFixed(4)) });
      if (best >= dupThreshold) {
        duplicate += 1;
      } else {
        missing += 1;
        const qInfo = queryInfoCode?.get(row.q_id) ?? '';
        if (gt && qInfo !== '' && gt.info_code === qInfo) sameReport += 1;
      }
    }

    const total = truth.length;
    const unique = new Set(truth).size;
    const ceiling = total > 0 ? unique / total : 0;
    /**
     * 严格口径：命中数按 **P2P 返回的 top-k** 计（同一个 id 只算一次），
     * 分母是 ground truth 的条目数 —— 与 tools/eval-p2p.ts 的算法一致，
     * 所以两处口径不会互相打架。
     */
    const hits = row.top_ids.filter((id) => truthSet.has(id)).length;
    const strict = total > 0 ? hits / total : 0;
    out.push({
      q_id: row.q_id,
      kind: row.kind,
      strict,
      equivalent: total > 0 ? (total - missing) / total : 0,
      normalized: ceiling > 0 ? Math.min(1, strict / ceiling) : 0,
      ceiling,
      missed: missedIds.length,
      duplicate,
      missing,
      same_report: sameReport,
      substitutes,
    });
  }
  return out;
}

/** 按 kind 汇总（额外给出 'ALL' 汇总） */
export function summarizeRecall(rows: RecallRow[], metrics: RowMetrics[]): {
  by_kind: Record<string, RecallKindSummary>;
  all: RecallKindSummary;
} {
  const buckets = new Map<string, RowMetrics[]>();
  for (const m of metrics) {
    const list = buckets.get(m.kind) ?? [];
    list.push(m);
    buckets.set(m.kind, list);
  }
  const summarize = (list: RowMetrics[]): RecallKindSummary => {
    const n = list.length;
    const avg = (f: (m: RowMetrics) => number): number =>
      n === 0 ? 0 : list.reduce((s, m) => s + f(m), 0) / n;
    return {
      n,
      mean_recall: Number(avg((m) => m.strict).toFixed(6)),
      mean_recall_equivalent: Number(avg((m) => m.equivalent).toFixed(6)),
      mean_recall_normalized: Number(avg((m) => m.normalized).toFixed(6)),
      mean_ceiling_loss: Number(avg((m) => 1 - m.ceiling).toFixed(6)),
      queries_with_dup_gt: list.filter((m) => m.ceiling < 1).length,
      missed_items: list.reduce((s, m) => s + m.missed, 0),
      duplicate_items: list.reduce((s, m) => s + m.duplicate, 0),
      missing_items: list.reduce((s, m) => s + m.missing, 0),
      same_report_missed: list.reduce((s, m) => s + m.same_report, 0),
      queries_with_real_missing: list.filter((m) => m.missing > 0).length,
    };
  };
  const byKind: Record<string, RecallKindSummary> = {};
  for (const [kind, list] of buckets) byKind[kind] = summarize(list);
  return { by_kind: byKind, all: summarize(metrics) };
}

/** 一站式：per_query 明细 → 三口径汇总 */
export function recallSummary(
  rows: RecallRow[],
  groundTruth: GroundTruth,
  chunkTexts: Map<string, ChunkText>,
  dupThreshold: number,
  queryInfoCode?: Map<string, string>,
): { by_kind: Record<string, RecallKindSummary>; all: RecallKindSummary; rows: RowMetrics[] } {
  const rowsOut = rowMetrics(rows, groundTruth, chunkTexts, dupThreshold, queryInfoCode);
  const { by_kind, all } = summarizeRecall(rows, rowsOut);
  return { by_kind, all, rows: rowsOut };
}
