/**
 * 冷发现 p95 实测工具（第 26 轮）。
 *
 * 为什么需要它：
 *   设计 §7.3 的 Gate「端到端延迟：热 p95 < 800ms、**冷 p95 < 3s**」里，
 *   「冷」一直没有实测数字 —— 历次评测全程走热路径（路由缓存一命中就复用）。
 *   而实现里发现窗口是**由公告周期推导**的（`max(settle, 观察到的公告周期)`），
 *   公告周期 30s 时、默认发现预算 3s ⇒ 冷发现天然被预算截断，
 *   这就是 `docs/progress.md` §5 第 1 条记的设计矛盾。
 *   第 26.5 轮把节点默认公告周期降到 1s ⇒ 冷 Gate 转 PASS（实测见 progress.md）。
 *
 * 本工具测的**两个口径**（都要报，不能只报好看的那个）：
 *   - `cold-start`：每个 trial **新建一个客户端节点**（全新 peer id、空路由表、
 *     空路由缓存）⇒ 真正的「冷启动首次发现」。这对应 Gate 里的「冷 p95」。
 *   - `no-cache`：同一个客户端节点连续查询，但热路径缓存 TTL 设为 0
 *     ⇒ 每次都重走发现流程（路由表还在，DHT 还在），量的是「缓存未命中」的代价。
 *
 * 关键口径纪律：
 *   - 每个 trial 都报 `settled`（是否在预算内等到了公告平面的静默窗口）
 *     与 `route_peers` / `dht_peers` / `candidates` ——
 *     **「发现了 peer」不等于「公告平面找齐了持有者」**，这两个数必须分开看。
 *   - `announced_interval_ms` 是**观察到的**公告周期（来自公告内容），
 *     不是我们配置的 `--announce-interval`；两者可以不同（子进程启动时刻不同）。
 *   - 查询向量用**确定性伪随机单位向量**：本工具只量发现延迟，不量召回，
 *     真实召回口径由 `tools/eval-p2p.ts` 负责。
 *   - 无样本时百分位返回 `null`（不是 0）：0 会被误读成「延迟 0 毫秒」。
 *
 * 用法：
 *   node tools/cold-discovery.ts --announce-interval 30000 --topic-wait 3000 \
 *     --trials 5 --out evalset/cold-discovery-default.json
 *
 *   # 不传 --announce-interval，让 serve 继承代码默认值（第 26.5 轮口径）
 *   node tools/cold-discovery.ts --announce-mode code-default --topic-wait 3000 \
 *     --trials 5 --out evalset/cold-code-default.json
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { queryDomain } from '../packages/node/src/client.ts';
import { createClientMetrics, percentile } from '../packages/node/src/metrics.ts';
import { RagNode } from '../packages/node/src/node.ts';
import type { CorpusManifest } from '../packages/core/src/types.ts';

const REPO = process.cwd();
const CLI = join(REPO, 'packages', 'node', 'src', 'cli.ts');

interface Args {
  shardsDir: string;
  maxShards: number;
  announceIntervalMs: number;
  /**
   * 公告周期口径（第 26.5 轮新增）：
   *   - `explicit`：显式把 `--announce-interval` 传给 serve 子进程；
   *   - `code-default`：**不传** `--announce-interval`，让 serve 继承**代码默认值**。
   *
   * 为什么必须有 code-default：改代码默认值这件事本身要能被复测证明，
   * 而本工具默认会显式传参 ⇒ 只跑 explicit 只能证明「显式 1s 能过」，
   * 证明不了「代码默认值改了之后能过」（第 29 轮踩过同义反复的坑）。
   */
  announceMode: 'explicit' | 'code-default';
  settleMs: number;
  topicWaitMs: number;
  timeoutMs: number;
  trials: number;
  basePort: number;
  out: string;
  scenario: string;
  /** 只测这个口径：both | cold-start | no-cache */
  scenarios: 'both' | 'cold-start' | 'no-cache';
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    shardsDir: 'corpus/shards',
    maxShards: 1,
    announceIntervalMs: 30_000,
    announceMode: 'explicit',
    settleMs: 1_500,
    topicWaitMs: 3_000,
    timeoutMs: 8_000,
    trials: 5,
    basePort: 9500,
    out: 'evalset/cold-discovery.json',
    scenario: '',
    scenarios: 'both',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = (): string => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} 缺少取值`);
      i += 1;
      return v;
    };
    if (a === '--shards-dir') args.shardsDir = next();
    else if (a === '--max-shards') args.maxShards = Number(next());
    else if (a === '--announce-interval') args.announceIntervalMs = Number(next());
    else if (a === '--announce-mode') {
      const v = next();
      if (v !== 'explicit' && v !== 'code-default') {
        throw new Error(`--announce-mode 只能是 explicit / code-default，收到 ${v}`);
      }
      args.announceMode = v;
    }
    else if (a === '--settle') args.settleMs = Number(next());
    else if (a === '--topic-wait') args.topicWaitMs = Number(next());
    else if (a === '--timeout-ms') args.timeoutMs = Number(next());
    else if (a === '--trials') args.trials = Number(next());
    else if (a === '--base-port') args.basePort = Number(next());
    else if (a === '--out') args.out = next();
    else if (a === '--scenario') args.scenario = next();
    else if (a === '--scenarios') {
      const v = next();
      if (v !== 'both' && v !== 'cold-start' && v !== 'no-cache') {
        throw new Error(`--scenarios 只能是 both / cold-start / no-cache，收到 ${v}`);
      }
      args.scenarios = v;
    } else throw new Error(`未知参数 ${a}`);
  }
  if (!Number.isInteger(args.trials) || args.trials <= 0) {
    throw new Error(`--trials 必须是正整数，收到 ${args.trials}`);
  }
  if (!Number.isInteger(args.maxShards) || args.maxShards <= 0) {
    throw new Error(`--max-shards 必须是正整数，收到 ${args.maxShards}`);
  }
  for (const [k, v] of [
    ['announce-interval', args.announceIntervalMs],
    ['settle', args.settleMs],
    ['topic-wait', args.topicWaitMs],
    ['timeout-ms', args.timeoutMs],
  ] as const) {
    if (!Number.isInteger(v) || v <= 0) throw new Error(`--${k} 必须是正整数，收到 ${v}`);
  }
  return args;
}

/** 确定性伪随机单位向量（测量用，不参与召回口径） */
function probeVector(dim: number, seed: number): number[] {
  let s = seed >>> 0;
  const raw: number[] = [];
  for (let i = 0; i < dim; i += 1) {
    // xorshift32：同样的 seed 永远给同样的向量（测量可复现）
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    raw.push((s % 2001) - 1000);
  }
  const norm = Math.sqrt(raw.reduce((a, v) => a + v * v, 0));
  if (norm === 0) throw new Error('探针向量退化（全零）');
  return raw.map((v) => v / norm);
}

interface Trial {
  scenario: string;
  trial: number;
  /** 发现阶段耗时（毫秒）——来自 metrics.discovery_latencies_ms */
  discovery_ms: number | null;
  /** 本次查询端到端耗时（毫秒） */
  total_ms: number;
  /** 发现预算内是否等到了公告平面的静默窗口 */
  settled: boolean;
  /** 观察到的公告周期（毫秒，来自公告内容） */
  observed_announce_interval_ms: number;
  route_peers: number;
  dht_peers: number;
  candidates: number;
  answered_peers: number;
  errors: string[];
  warnings: string[];
}

interface ServeProc {
  child: ReturnType<typeof spawn>;
  out: string[];
  peerId: string;
  port: number;
  domain: string;
}

function addr(port: number, peerId: string): string {
  return `/ip4/127.0.0.1/tcp/${port}/p2p/${peerId}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(
  fn: () => T | undefined,
  timeoutMs: number,
  what: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${what}`);
    await sleep(200);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const scenario =
    args.scenario ||
    (args.announceMode === 'code-default'
      ? `code-default_wait${args.topicWaitMs}`
      : `announce${args.announceIntervalMs}_wait${args.topicWaitMs}`);

  // ---------- 找分片 ----------
  const shards: { name: string; domain: string; dir: string; manifest: CorpusManifest }[] = [];
  for (let i = 0; i < args.maxShards; i += 1) {
    const name = `s${String(i).padStart(2, '0')}`;
    const dir = join(REPO, args.shardsDir, name);
    const mf = join(dir, 'manifest.json');
    if (!existsSync(mf)) break;
    const manifest = JSON.parse(await readFile(mf, 'utf8')) as CorpusManifest;
    shards.push({ name, domain: manifest.domain, dir, manifest });
  }
  if (shards.length === 0) {
    throw new Error(`${args.shardsDir} 下没有可用分片（缺 manifest.json）`);
  }
  const target = shards[0]!;
  console.log(
    `[cold] 目标域=${target.domain}（分片 ${target.name}），` +
      (args.announceMode === 'code-default'
        ? '公告周期=**代码默认**（不传 --announce-interval）'
        : `公告周期=${args.announceIntervalMs}ms（显式传参）`) +
      ` 发现预算=${args.topicWaitMs}ms 静默下限=${args.settleMs}ms`,
  );

  // ---------- 起 serve 进程 ----------
  const procs: ServeProc[] = [];
  const cleanup = async (): Promise<void> => {
    for (const p of procs) {
      if (!p.child.killed) p.child.kill();
    }
    await sleep(500);
  };

  try {
    for (const shard of shards) {
      const port = args.basePort + procs.length;
      const child = spawn(
        process.execPath,
        [
          CLI,
          'serve',
          '--corpus',
          `${shard.domain}=${shard.dir}`,
          '--port',
          String(port),
          // code-default 口径：**不传** --announce-interval，
          // 让 serve 继承代码默认值（证明「默认值改了」这件事本身）
          ...(args.announceMode === 'explicit'
            ? ['--announce-interval', String(args.announceIntervalMs)]
            : []),
          ...(procs.length > 0 && procs[0]
            ? ['--bootstrap', addr(args.basePort, procs[0]!.peerId)]
            : []),
        ],
        { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const proc: ServeProc = { child, out: [], peerId: '', port, domain: shard.domain };
      const collect = (buf: Buffer): void => {
        proc.out.push(buf.toString('utf8'));
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      procs.push(proc);
    }

    for (let i = 0; i < procs.length; i += 1) {
      const proc = procs[i]!;
      proc.peerId = await waitFor(
        () => {
          for (const chunk of proc.out) {
            const m = /\[node\] peer=(\S+)/.exec(chunk);
            if (m) return m[1]!;
          }
          return undefined;
        },
        300_000,
        `serve 进程 ${i} 启动`,
      );
      console.log(`[cold] serve${i} peer=${proc.peerId.slice(0, 16)}… 域=${proc.domain}`);
    }

    const bootstrap = procs.map((p) => addr(p.port, p.peerId));
    const embedFp = target.manifest.embed_fp;
    const dim = target.manifest.embed.dim;
    const vector = probeVector(dim, 0x5eed);

    const trials: Trial[] = [];

    const runQuery = async (
      client: RagNode,
      scenarioName: string,
      trialIndex: number,
    ): Promise<void> => {
      const metrics = createClientMetrics();
      const t0 = Date.now();
      const res = await queryDomain(client, target.domain, vector, 5, {
        timeoutMs: args.timeoutMs,
        topicWaitMs: args.topicWaitMs,
        settleMs: args.settleMs,
        // 冷口径：热路径缓存一律不生效（0 = 每次都重新发现）
        hotCacheTtlMs: 0,
        responseMode: 'idscore',
        metrics,
      });
      const total = Date.now() - t0;
      const trial: Trial = {
        scenario: scenarioName,
        trial: trialIndex,
        discovery_ms: metrics.discovery_latencies_ms.length
          ? metrics.discovery_latencies_ms[0]!
          : null,
        total_ms: total,
        settled: res.discovery.settled,
        observed_announce_interval_ms: res.discovery.announceIntervalMs,
        route_peers: res.discovery.routePeers.length,
        dht_peers: res.discovery.dhtPeers.length,
        candidates: res.discovery.candidates.length,
        answered_peers: res.peers.filter((p) => p.status === 'ok').length,
        errors: res.errors,
        warnings: res.warnings,
      };
      trials.push(trial);
      console.log(
        `[cold] ${scenarioName}#${trialIndex} 发现=${trial.discovery_ms}ms 总=${trial.total_ms}ms ` +
          `settled=${trial.settled} 公告周期=${trial.observed_announce_interval_ms}ms ` +
          `route=${trial.route_peers} dht=${trial.dht_peers} 候选=${trial.candidates} ` +
          `应答=${trial.answered_peers} 错误=${trial.errors.length} 告警=${trial.warnings.length}`,
      );
    };

    // ---------- 口径 1：冷启动（每个 trial 一个全新客户端节点） ----------
    if (args.scenarios === 'both' || args.scenarios === 'cold-start') {
      for (let i = 0; i < args.trials; i += 1) {
        const client = await RagNode.create({
          corpora: [],
          listen: ['/ip4/127.0.0.1/tcp/0'],
          bootstrap,
          localEmbedFp: embedFp,
          log: () => {},
        });
        await client.start();
        try {
          await runQuery(client, 'cold-start', i + 1);
        } finally {
          await client.stop();
        }
      }
    }

    // ---------- 口径 2：缓存未命中（同一节点连续查询，热缓存 TTL=0） ----------
    if (args.scenarios === 'both' || args.scenarios === 'no-cache') {
      const client = await RagNode.create({
        corpora: [],
        listen: ['/ip4/127.0.0.1/tcp/0'],
        bootstrap,
        localEmbedFp: embedFp,
        log: () => {},
      });
      await client.start();
      try {
        for (let i = 0; i < args.trials; i += 1) {
          await runQuery(client, 'no-cache', i + 1);
        }
      } finally {
        await client.stop();
      }
    }

    // ---------- 汇总 ----------
    const summarize = (name: string): Record<string, unknown> => {
      const sub = trials.filter((t) => t.scenario === name);
      const discovery = sub.map((t) => t.discovery_ms).filter((v): v is number => v !== null);
      const totals = sub.map((t) => t.total_ms);
      return {
        scenario: name,
        trials: sub.length,
        settled_trials: sub.filter((t) => t.settled).length,
        discovery_ms: {
          p50: percentile(discovery, 50),
          p95: percentile(discovery, 95),
          max: discovery.length ? Math.max(...discovery) : null,
        },
        total_ms: {
          p50: percentile(totals, 50),
          p95: percentile(totals, 95),
          max: totals.length ? Math.max(...totals) : null,
        },
        route_peers: sub.map((t) => t.route_peers),
        dht_peers: sub.map((t) => t.dht_peers),
        candidates: sub.map((t) => t.candidates),
        observed_announce_interval_ms: sub.map((t) => t.observed_announce_interval_ms),
      };
    };

    const coldDiscoverySamples = trials
      .filter((t) => t.scenario === 'cold-start')
      .map((t) => t.discovery_ms)
      .filter((v): v is number => v !== null);
    const coldP95 = percentile(coldDiscoverySamples, 95);

    const summary = {
      format: 'p2p-rag-cold-discovery',
      format_version: 1,
      format_version_note:
        'v1 = 冷发现 p95 实测：cold-start（全新客户端节点）与 no-cache（缓存 TTL=0）两个口径，' +
        '每 trial 都报 settled / route_peers / dht_peers / candidates / observed_announce_interval_ms；' +
        '第 26.5 轮在 config 里追加 announce_mode（explicit / code-default）字段，format_version 不变',
      generated_at: new Date().toISOString(),
      scenario,
      config: {
        domain: target.domain,
        shard: target.name,
        embed_fp: embedFp,
        dim,
        announce_interval_ms: args.announceMode === 'explicit' ? args.announceIntervalMs : null,
        announce_mode: args.announceMode,
        announce_mode_note:
          args.announceMode === 'code-default'
            ? '不传 --announce-interval：serve 继承**代码默认值**（本轮由 30s 改为 1s）；' +
              '每个 trial 的 observed_announce_interval_ms 是实际生效值'
            : '显式传 --announce-interval',
        settle_ms: args.settleMs,
        topic_wait_ms: args.topicWaitMs,
        timeout_ms: args.timeoutMs,
        trials: args.trials,
        serve_processes: procs.length,
        hot_cache_ttl_ms: 0,
        query_vector: '确定性伪随机单位向量（只测发现延迟，不参与召回口径）',
      },
      gate: {
        // Gate 线来自设计 §7.3：冷 p95 < 3s
        cold_p95_gate_ms: 3_000,
        cold_p95_measured_ms: coldP95,
        verdict: coldP95 === null ? 'undetermined' : coldP95 < 3_000 ? 'PASS' : 'FAIL',
      },
      summaries: {
        'cold-start': summarize('cold-start'),
        'no-cache': summarize('no-cache'),
      },
      trials,
    };

    const outPath = join(REPO, args.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.log(`[cold] 写入 ${args.out}`);
    console.log(
      `[cold] Gate 冷 p95 < 3000ms ⇒ ` +
        `${summary.gate.verdict}（实测 ${summary.gate.cold_p95_measured_ms}ms）`,
    );
  } finally {
    await cleanup();
  }
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
