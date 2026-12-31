/**
 * Phase 0b 口径取证：**两个独立本地进程** + 一个独立 query 进程。
 *
 * 设计文档 §8 Phase 0b 写的验收场景是「两个本地进程 + 固定 3 个域 +
 * 每域 2000 段」。e2e 测试跑的是**同进程内多节点**，不能直接当作这个口径的证据。
 * 本脚本真实起进程：
 *
 *   进程 A：serve --corpus alpha=... --corpus shared=... --port 9001
 *   进程 B：serve --corpus beta=...  --corpus shared=... --port 9002 --bootstrap A
 *   进程 C：query --domain shared --vector ... --bootstrap A --bootstrap B
 *
 * 检查点：
 *   ① 跨进程取回对方独有内容（查 alpha：只有 A 持有；查 beta：只有 B 持有）
 *   ② 内容寻址去重精确（查 shared：A、B 各持一份同样内容 → 每个 chunk_id 只出现 1 条，replicas=2）
 *   ③ 失败必须显式报错（查不存在的域 → unanswered=true 且有错误说明）
 *
 * 用法：node tools/two-process-check.ts
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

const REPO = process.cwd();
const CLI = join(REPO, 'packages', 'node', 'src', 'cli.ts');
const CORPUS = join(REPO, 'corpus', 'p0b-3proc');
const ALPHA_DIR = join(CORPUS, 'alpha');
const BETA_DIR = join(CORPUS, 'beta');
const SHARED_DIR = join(CORPUS, 'shared');
const CHUNKS = 2000;
const DIM = 512;

interface Proc {
  child: ReturnType<typeof spawn>;
  out: string[];
}

function start(label: string, args: string[]): Proc {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out: string[] = [];
  const collect = (buf: Buffer): void => {
    const text = buf.toString('utf8');
    out.push(text);
    process.stdout.write(`[${label}] ${text}`);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  return { child, out };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(
  fn: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(100);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
}

/** 从 serve 进程的输出里解析 peer id */
async function peerIdOf(p: Proc, timeoutMs = 30_000): Promise<string> {
  let found = '';
  await waitFor(
    () => {
      for (const chunk of p.out) {
        const m = /\[node\] peer=(\S+)/.exec(chunk);
        if (m) {
          found = m[1]!;
          return true;
        }
      }
      return false;
    },
    timeoutMs,
    'serve 进程输出 peer id',
  );
  return found;
}

function addr(port: number, peerId: string): string {
  return `/ip4/127.0.0.1/tcp/${port}/p2p/${peerId}`;
}

/** 跑一个 query 进程，返回它的 stdout 全文 */
async function runQuery(
  domain: string,
  vectorFile: string,
  embedFp: string | null,
  bootstraps: string[],
  extra: string[] = [],
): Promise<string> {
  // embedFp 传 null 时**不**给 --embed-fp：让 query 命令回退到向量文件里带的 embed_fp
  const fpArgs = embedFp ? ['--embed-fp', embedFp] : [];
  const p = start('query', [
    'query',
    '--domain',
    domain,
    '--vector',
    vectorFile,
    '--k',
    '5',
    '--topic-wait',
    '15000',
    '--timeout',
    '10000',
    ...fpArgs,
    ...extra,
    ...bootstraps.flatMap((b) => ['--bootstrap', b]),
  ]);
  const code: number = await new Promise((resolve) => {
    p.child.on('exit', (c) => resolve(c ?? 0));
  });
  const text = p.out.join('');
  assert.equal(code, 0, `query 进程退出码 ${code}：\n${text}`);
  return text;
}

function countHits(text: string): number {
  return (text.match(/^#\d+ score=/gm) ?? []).length;
}

function replicaCounts(text: string): number[] {
  return [...text.matchAll(/^#\d+ score=\S+ replicas=(\d+)/gm)].map((m) =>
    Number(m[1]),
  );
}

async function main(): Promise<void> {
  await rm(CORPUS, { recursive: true, force: true });

  console.log(`\n=== 准备语料：3 个域 × ${CHUNKS} 段 × ${DIM} 维 ===`);
  for (const [domain, dir] of [
    ['alpha', ALPHA_DIR],
    ['beta', BETA_DIR],
    ['shared', SHARED_DIR],
  ] as const) {
    const p = start('gen', [
      'gen-corpus',
      '--domain',
      domain,
      '--out',
      dir,
      '--chunks',
      String(CHUNKS),
      '--dim',
      String(DIM),
    ]);
    const code: number = await new Promise((resolve) => {
      p.child.on('exit', (c) => resolve(c ?? 0));
    });
    assert.equal(code, 0, `gen-corpus ${domain} 失败`);
  }
  const sharedManifest = JSON.parse(
    await readFile(join(SHARED_DIR, 'manifest.json'), 'utf8'),
  ) as { embed_fp: string; chunk_count: number };
  const embedFp = sharedManifest.embed_fp;
  console.log(`[check] shared 语料 ${sharedManifest.chunk_count} 段，embed_fp=${embedFp}`);

  // 查询向量：从 shared 语料的主题基向量派生
  const sharedVec = join(CORPUS, 'q-shared.json');
  const alphaVec = join(CORPUS, 'q-alpha.json');
  const betaVec = join(CORPUS, 'q-beta.json');
  for (const [dir, out, topic] of [
    [SHARED_DIR, sharedVec, '1'],
    [ALPHA_DIR, alphaVec, '2'],
    [BETA_DIR, betaVec, '3'],
  ] as const) {
    const p = start('gen', [
      'gen-vector',
      '--corpus',
      dir,
      '--topic',
      topic,
      '--out',
      out,
    ]);
    const code: number = await new Promise((resolve) => {
      p.child.on('exit', (c) => resolve(c ?? 0));
    });
    assert.equal(code, 0, `gen-vector ${out} 失败`);
  }

  console.log('\n=== 启动进程 A（持 alpha + shared）===');
  const a = start('A', [
    'serve',
    '--corpus',
    `alpha=${ALPHA_DIR}`,
    '--corpus',
    `shared=${SHARED_DIR}`,
    '--port',
    '9001',
    '--announce-interval',
    '2000',
  ]);
  const aPeer = await peerIdOf(a);
  const aAddr = addr(9001, aPeer);
  console.log(`[check] A peer=${aPeer}`);

  console.log('\n=== 启动进程 B（持 beta + shared，bootstrap A）===');
  const b = start('B', [
    'serve',
    '--corpus',
    `beta=${BETA_DIR}`,
    '--corpus',
    `shared=${SHARED_DIR}`,
    '--port',
    '9002',
    '--announce-interval',
    '2000',
    '--bootstrap',
    aAddr,
  ]);
  const bPeer = await peerIdOf(b);
  const bAddr = addr(9002, bPeer);
  console.log(`[check] B peer=${bPeer}`);

  // 等两个进程都完成首次公告 + DHT provider 登记
  await sleep(12_000);

  try {
    console.log('\n=== 检查 ①：跨进程取回对方独有内容 ===');
    // alpha 显式给 --embed-fp
    const rAlpha = await runQuery('alpha', alphaVec, embedFp, [aAddr, bAddr]);
    assert.equal(countHits(rAlpha), 5, `alpha 应命中 5 条，实际 ${countHits(rAlpha)}\n${rAlpha}`);
    assert.ok(
      /\[unanswered\] false/.test(rAlpha),
      `alpha 查询不应是无人应答\n${rAlpha}`,
    );
    console.log('[ok] alpha：只有 A 持有，跨进程取回 5 条');

    // beta 不给 --embed-fp → query 命令回退到向量文件里带的 embed_fp
    const rBeta = await runQuery('beta', betaVec, null, [aAddr, bAddr]);
    assert.equal(countHits(rBeta), 5, `beta 应命中 5 条，实际 ${countHits(rBeta)}\n${rBeta}`);
    assert.ok(
      /\[unanswered\] false/.test(rBeta),
      `beta 查询不应是无人应答\n${rBeta}`,
    );
    console.log('[ok] beta：只有 B 持有，跨进程取回 5 条（embed_fp 回退到向量文件）');

    console.log('\n=== 检查 ②：内容寻址去重精确（shared 由 A、B 各持一份）===');
    const rShared = await runQuery('shared', sharedVec, embedFp, [aAddr, bAddr]);
    const hits = countHits(rShared);
    assert.equal(hits, 5, `shared 应命中 5 条，实际 ${hits}\n${rShared}`);
    const replicas = replicaCounts(rShared);
    for (const n of replicas) {
      assert.equal(n, 2, `shared 每条命中应来自 2 个 peer，实际 replicas=${n}\n${rShared}`);
    }
    const ids = [...rShared.matchAll(/^#\d+ score=\S+ replicas=\d+ receipt=\S+ (\S+)$/gm)].map(
      (m) => m[1],
    );
    assert.equal(new Set(ids).size, ids.length, `chunk_id 出现重复：${ids.join(',')}`);
    console.log(`[ok] shared：${hits} 条唯一 chunk_id，每条 replicas=2`);

    console.log('\n=== 检查 ③：失败必须显式报错 ===');
    const rGhost = await runQuery('ghost-domain', alphaVec, embedFp, [aAddr, bAddr]);
    assert.ok(
      /\[unanswered\] true/.test(rGhost),
      `无人持有者时必须标 unanswered\n${rGhost}`,
    );
    assert.ok(
      /\[error\]/.test(rGhost),
      `无人持有者时必须给出错误说明\n${rGhost}`,
    );
    console.log('[ok] ghost-domain：unanswered=true 且有错误说明');
  } finally {
    a.child.kill();
    b.child.kill();
    await sleep(1_000);
  }

  console.log('\n=== 全部检查通过（两个独立 serve 进程 + 一个独立 query 进程）===\n');
}

main().catch((err: unknown) => {
  console.error(`\n[FAIL] ${(err as Error).message}`);
  process.exitCode = 1;
});
