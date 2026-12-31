/**
 * 三口径召回指标（packages/core/src/recall.ts）的单元测试。
 *
 * 覆盖：
 *   - 字符 3-gram Jaccard 的基本行为；
 *   - 口径 1（chunk_id 严格）；
 *   - 口径 2（分母修正：ground truth 含重复 id 时按可达上限归一化）；
 *   - 口径 3（文本等价：漏项被高度相似片段替代时仍算命中）；
 *   - 流式按需载入 chunk 文本（只取需要的 id）。
 */

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { grams, jaccard, loadChunkTexts, recallSummary } from '../src/recall.ts';
import type { ChunkText, GroundTruth, RecallRow } from '../src/recall.ts';

test('grams：短串整体入集合，长串切成 3-gram', () => {
  assert.deepEqual([...grams('ab')], ['ab']);
  assert.deepEqual([...grams('abcd')], ['abc', 'bcd']);
  // 空白被去掉
  assert.deepEqual([...grams('a b c')], [...grams('abc')]);
});

test('jaccard：完全相同=1，无交集=0', () => {
  assert.equal(jaccard(grams('研报正文内容'), grams('研报正文内容')), 1);
  assert.equal(jaccard(grams('aaaaaaaa'), grams('bbbbbbbb')), 0);
  assert.equal(jaccard(new Set(), grams('x')), 0);
});

function chunk(id: string, text: string): ChunkText {
  return { chunk_id: id, text, info_code: `code-${id}`, title: `title-${id}` };
}

test('三口径：严格 / 分母修正 / 文本等价 各自的表现', () => {
  // GT：q1 有 2 项（其中一项重复 id → 分母修正口径要抬到 1）
  //     q2 有 1 项，被等价片段替代 → 文本等价口径算命中，严格口径不算
  const groundTruth: GroundTruth = {
    q1: [
      { chunk_id: 'a', score: 1 },
      { chunk_id: 'a', score: 0.9 },
    ],
    q2: [{ chunk_id: 'b', score: 1 }],
  };
  const rows: RecallRow[] = [
    { q_id: 'q1', kind: 'fact', recall: 1, top_ids: ['a'] },
    { q_id: 'q2', kind: 'fact', recall: 0, top_ids: ['c'] },
  ];
  const chunks = new Map<string, ChunkText>([
    ['a', chunk('a', '公司2025年净利润同比增长百分之三十，营收结构持续优化。')],
    ['b', chunk('b', '公司2025年净利润同比增长百分之三十，营收结构持续优化。')],
    ['c', chunk('c', '公司2025年净利润同比增长百分之三十，营收结构持续优化。')],
  ]);
  const { all, by_kind } = recallSummary(rows, groundTruth, chunks, 0.6);

  // 口径 1：q1 命中 1/2（重复 id 仍占分母），q2 命中 0/1 → 平均 0.25
  assert.equal(all.mean_recall, 0.25);
  // 口径 2：q1 可达上限 = 1/2 → 归一化后 = 1；q2 = 0 → 平均 0.5
  assert.equal(all.mean_recall_normalized, 0.5);
  // 口径 3：q2 的漏项被等价片段替代 → 等价命中；q1 无漏项 → 平均 1.0
  assert.equal(all.mean_recall_equivalent, 1);
  assert.equal(all.missing_items, 0);
  assert.equal(all.duplicate_items, 1);
  assert.equal(by_kind['fact']?.n, 2);
});

test('三口径：真丢（没有等价替代）同时拉低三个口径', () => {
  const groundTruth: GroundTruth = { q: [{ chunk_id: 'a', score: 1 }] };
  const rows: RecallRow[] = [{ q_id: 'q', kind: 'fact', recall: 0, top_ids: ['z'] }];
  const chunks = new Map<string, ChunkText>([
    ['a', chunk('a', '完全不同的第一段研报内容，用于对照。')],
    ['z', chunk('z', '毫不相干的另一段文字内容，用于对照。')],
  ]);
  const { all } = recallSummary(rows, groundTruth, chunks, 0.6);
  assert.equal(all.mean_recall, 0);
  assert.equal(all.mean_recall_normalized, 0);
  assert.equal(all.mean_recall_equivalent, 0);
  assert.equal(all.missing_items, 1);
  assert.equal(all.queries_with_real_missing, 1);
});

test('loadChunkTexts：只取需要的 id，且能读出 source 里的 info_code/title', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-rag-recall-'));
  await mkdir(dir, { recursive: true });
  const lines = [
    JSON.stringify({
      chunk_id: 'keep',
      text: '要保留的一段文本',
      source: { info_code: 'IC-1', title: '标题一' },
    }),
    JSON.stringify({
      chunk_id: 'skip',
      text: '不需要的一段文本',
      source: { info_code: 'IC-2', title: '标题二' },
    }),
  ];
  await writeFile(join(dir, 'chunks.jsonl'), `${lines.join('\n')}\n`, 'utf8');

  const got = await loadChunkTexts([dir], new Set(['keep']));
  assert.equal(got.size, 1);
  const kept = got.get('keep');
  assert.equal(kept?.text, '要保留的一段文本');
  assert.equal(kept?.info_code, 'IC-1');
  assert.equal(kept?.title, '标题一');
});
