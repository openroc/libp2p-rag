/**
 * 公告周期**默认口径**回归（第 26.5 轮）。
 *
 * 背景：冷发现耗时 ≈ 2 × 公告周期，第 26 轮实测默认 30s 周期在 3s 发现预算下
 * 必然超时（冷 Gate FAIL）。第 26.5 轮把**节点自身默认公告周期**降到 1s
 * （协议层对老公告的兜底值保持 30s 不变，见 advert.ts）。
 *
 * 这里守两件事：
 *   1. **库默认**：`RagNode.create` 不传 `announceIntervalMs` ⇒ 1s。
 *   2. **CLI 默认**：`serve` 不传 `--announce-interval` ⇒ 1s
 *      （真起一个 serve 子进程读它自己打印的「公告周期=…ms」，不靠常量断言）。
 *
 * 注意：不传参才是「默认值」口径；显式传 2000/30000 的行为由 e2e 其它用例覆盖。
 */

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_NODE_ANNOUNCE_INTERVAL_MS, LEGACY_ANNOUNCE_INTERVAL_FALLBACK_MS } from '../src/advert.ts';
import { RagNode } from '../src/node.ts';

const REPO = process.cwd();
const CLI = join(REPO, 'packages', 'node', 'src', 'cli.ts');

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

test('默认公告周期常量：节点默认 1s，协议兜底 30s（两者刻意不同）', () => {
  assert.equal(DEFAULT_NODE_ANNOUNCE_INTERVAL_MS, 1_000);
  // 兜底值决定客户端等待窗口，对老/异常公告必须保守取大 ⇒ 不跟随 1s
  assert.equal(LEGACY_ANNOUNCE_INTERVAL_FALLBACK_MS, 30_000);
});

test('库默认：不传 announceIntervalMs 的节点公告周期 = 1s', async () => {
  const node = await RagNode.create({
    corpora: [],
    listen: ['/ip4/127.0.0.1/tcp/0'],
    log: () => {},
  });
  try {
    assert.equal(node.announceInterval, DEFAULT_NODE_ANNOUNCE_INTERVAL_MS);
    assert.equal(node.announceInterval, 1_000);
  } finally {
    await node.stop();
  }
});

test('CLI 默认：serve 不传 --announce-interval 时公告周期 = 1s', async () => {
  const child = spawn(process.execPath, [CLI, 'serve', '--port', '0'], {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks: string[] = [];
  child.stdout.on('data', (b: Buffer) => chunks.push(b.toString('utf8')));
  child.stderr.on('data', (b: Buffer) => chunks.push(b.toString('utf8')));
  try {
    const deadline = Date.now() + 120_000;
    let seen: number | null = null;
    for (;;) {
      for (const c of chunks) {
        const m = /\[node\] 公告周期=(\d+)ms/.exec(c);
        if (m) {
          seen = Number(m[1]);
        }
      }
      if (seen !== null) break;
      if (Date.now() >= deadline) {
        throw new Error(`等待 serve 打印公告周期超时（120s）；输出：\n${chunks.join('')}`);
      }
      await sleep(200);
    }
    assert.equal(seen, 1_000, `serve 默认公告周期应为 1000ms，实际 ${String(seen)}ms`);
  } finally {
    child.kill();
    await sleep(300);
  }
});
