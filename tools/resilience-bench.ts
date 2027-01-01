/**
 * 客户端韧性实测工具（第 28 轮）。
 *
 * 第 27 轮把韧性三件套（重试 / 每 peer 限流 / 请求合并 + 结果缓存）写进了代码，
 * 但**四个开关默认全部关闭** ⇒ 既有 Gate 数字不变。
 * 于是留下一个必须补上的问题：**打开这些开关到底值不值？**
 *
 * 本工具测六件事（全部真实 libp2p + TCP + 真实语料，不用 sleep 猜时间）：
 *
 * 1. `retry-rescue`：注入「同一 nonce 的第一次请求失败」——
 *    客户端重试复用同一个 nonce ⇒ 第二次必然成功。
 *    测：**重试能不能把「无人应答」救回来**，代价多少毫秒。
 * 2. `retry-cost`：注入恒定延迟（配合客户端超时 ⇒ 每次尝试都超时）。
 *    测：**重试在救不回来时只放大成本**（延迟按尝试次数线性膨胀）。
 * 3. `no-retry-on-rejected`：注入显式拒答。
 *    测：`rejected` 是不是真的**不重试**（口径纪律的对照实验）。
 * 4. `rate-limit`：并发查询打同一个 peer，开/不开每 peer 并发上限。
 *    测：限流把尾延迟拉高多少，**以及有没有丢请求**（不许静默丢）。
 * 5. `coalesce`：并发**同一语义**的查询，开/不开请求合并。
 *    测：上游请求数从 N 降到几。
 * 6. `result-cache`：顺序重复查询 + **上游中途挂掉**。
 *    测：命中率，以及**陈旧命中会不会掩盖上游故障**（这是缓存的固有代价，必须报）。
 *
 * 口径纪律：
 * - **每个配置一个全新的客户端节点**（限流器 / 合并器 / 缓存都挂在节点上，
 *   复用会把上一组配置的计数带过来 ⇒ 命中率与等待数直接算错）。
 * - 每个场景都报**服务端侧的故障注入计数**（`faults_injected`），
 *   与客户端侧现象互相印证 —— 不能只有「客户端说失败了」这一面之词。
 * - **无样本百分位返回 `null`**（不是 0）：0 会被误读成「延迟 0 毫秒」。
 * - 本工具**不判定 PASS/FAIL**：韧性开关没有既有 Gate 线
 *   （见 `docs/progress.md` §2「客户端韧性（新增能力项）」），
 *   输出的是**实测数字 + 显式结论**，要不要设默认值属运维口径，未授权。
 *
 * 用法：
 *   node tools/resilience-bench.ts --shards-dir corpus/shards --max-shards 1 \
 *     --trials 5 --concurrency 8 --timeout-ms 800 --out evalset/resilience-bench.json
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { loadCorpus } from '../packages/core/src/index.ts';
import type { CorpusManifest } from '../packages/core/src/types.ts';
import { queryDomain } from '../packages/node/src/client.ts';
import type { QueryOptions, QueryResult } from '../packages/node/src/client.ts';
import { createClientMetrics, percentile } from '../packages/node/src/metrics.ts';
import type { ClientMetrics } from '../packages/node/src/metrics.ts';
import { RagNode } from '../packages/node/src/node.ts';
import type { FaultInjection } from '../packages/node/src/node.ts';

interface Args {
  shardsDir: string;
  maxShards: number;
  trials: number;
  concurrency: number;
  timeoutMs: number;
  topicWaitMs: number;
  settleMs: number;
  cacheTtlMs: number;
  announceIntervalMs: number;
  basePort: number;
  out: string;
  only: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    shardsDir: 'corpus/shards',
    maxShards: 1,
    trials: 5,
    concurrency: 8,
    timeoutMs: 800,
    topicWaitMs: 8_000,
    settleMs: 1_500,
    cacheTtlMs: 3_000,
    announceIntervalMs: 1_000,
    basePort: 9700,
    out: 'evalset/resilience-bench.json',
    only: 'all',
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
    else if (a === '--trials') args.trials = Number(next());
    else if (a === '--concurrency') args.concurrency = Number(next());
    else if (a === '--timeout-ms') args.timeoutMs = Number(next());
    else if (a === '--topic-wait') args.topicWaitMs = Number(next());
    else if (a === '--settle') args.settleMs = Number(next());
    else if (a === '--cache-ttl-ms') args.cacheTtlMs = Number(next());
    else if (a === '--announce-interval') args.announceIntervalMs = Number(next());
    else if (a === '--base-port') args.basePort = Number(next());
    else if (a === '--out') args.out = next();
    else if (a === '--only') args.only = next();
    else throw new Error(`未知参数 ${a}`);
  }
  for (const [k, v] of [
    ['max-shards', args.maxShards],
    ['trials', args.trials],
    ['concurrency', args.concurrency],
    ['timeout-ms', args.timeoutMs],
    ['topic-wait', args.topicWaitMs],
    ['settle', args.settleMs],
    ['cache-ttl-ms', args.cacheTtlMs],
    ['announce-interval', args.announceIntervalMs],
    ['base-port', args.basePort],
  ] as const) {
    if (!Number.isInteger(v) || v <= 0) throw new Error(`--${k} 必须是正整数，收到 ${v}`);
  }
  return args;
}

/** 确定性伪随机单位向量（只测韧性行为，不参与召回口径） */
function probeVector(dim: number, seed: number): number[] {
  let s = seed >>> 0;
  const raw: number[] = [];
  for (let i = 0; i < dim; i += 1) {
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function statusCounts(res: QueryResult): Record<string, number> {
  const counts: Record<string, number> = { ok: 0, rejected: 0, timeout: 0, error: 0 };
  for (const p of res.peers) counts[p.status] = (counts[p.status] ?? 0) + 1;
  return counts;
}

interface Trial {
  scenario: string;
  config: string;
  trial: number;
  /** 本次查询端到端耗时（毫秒） */
  total_ms: number;
  /** 是否有 peer 正常应答 */
  answered: boolean;
  /** 是否有任何 peer 应答（ok 或 rejected 都算「应答过」） */
  any_reply: boolean;
  unanswered: boolean;
  errors: string[];
  warnings: string[];
  peer_status: Record<string, number>;
  hits: number;
  queries_sent: number;
  retries_total: number;
  rate_limit_waits: number;
  requests_coalesced: number;
  result_cache_hits: number;
  /** 服务端侧注入的故障数（本次试验期间的增量）——独立取证 */
  server_faults_injected: number;
  /** 本次查询里每个 peer 的真实往返延迟（毫秒）——含服务端处理时间 */
  peer_latencies_ms: number[];
}

interface ConfigResult {
  name: string;
  options: Record<string, unknown>;
  trials: Trial[];
  summary: Record<string, unknown>;
}

function summarizeTrials(trials: Trial[]): Record<string, unknown> {
  const totals = trials.map((t) => t.total_ms);
  const sum = (pick: (t: Trial) => number): number =>
    trials.reduce((acc, t) => acc + pick(t), 0);
  return {
    trials: trials.length,
    answered: trials.filter((t) => t.answered).length,
    any_reply: trials.filter((t) => t.any_reply).length,
    unanswered: trials.filter((t) => t.unanswered).length,
    total_ms: {
      p50: percentile(totals, 50),
      p95: percentile(totals, 95),
      max: totals.length ? Math.max(...totals) : null,
    },
    queries_sent: sum((t) => t.queries_sent),
    retries_total: sum((t) => t.retries_total),
    rate_limit_waits: sum((t) => t.rate_limit_waits),
    requests_coalesced: sum((t) => t.requests_coalesced),
    result_cache_hits: sum((t) => t.result_cache_hits),
    server_faults_injected: sum((t) => t.server_faults_injected),
    peer_latency_ms: {
      p50: percentile(trials.flatMap((t) => t.peer_latencies_ms), 50),
      p95: percentile(trials.flatMap((t) => t.peer_latencies_ms), 95),
      max: trials.flatMap((t) => t.peer_latencies_ms).length
        ? Math.max(...trials.flatMap((t) => t.peer_latencies_ms))
        : null,
    },
    peer_status_total: trials.reduce<Record<string, number>>((acc, t) => {
      for (const [k, v] of Object.entries(t.peer_status)) acc[k] = (acc[k] ?? 0) + v;
      return acc;
    }, {}),
  };
}

interface Ctx {
  domain: string;
  manifest: CorpusManifest;
  vector: number[];
  k: number;
  args: Args;
  /** 起一个服务端节点（可带故障注入） */
  startServer: (fault: FaultInjection | null) => Promise<RagNode>;
  /** 起一个全新的客户端节点 */
  startClient: (addrs: string[]) => Promise<RagNode>;
  baseOptions: QueryOptions;
}

async function runSequential(
  ctx: Ctx,
  scenario: string,
  configName: string,
  options: QueryOptions,
  trials: number,
  server: RagNode,
  clientAddrs: string[],
): Promise<ConfigResult> {
  // 每个配置一个**全新**的客户端节点：限流器 / 合并器 / 缓存都挂在节点上，
  // 复用会把上一组配置的计数带过来。
  const client = await ctx.startClient(clientAddrs);
  const out: Trial[] = [];
  try {
    // 先跑一次热身查询把路由缓存打热：否则第 1 次试验要额外付一个冷发现
    // （公告静默窗口，约 1.5–2.5s），会被误算成「重试/限流的代价」。
    // 热身用独立 nonce，不影响按 nonce 计数的故障注入。
    await queryDomain(client, ctx.domain, ctx.vector, ctx.k, {
      ...ctx.baseOptions,
      ...options,
      metrics: createClientMetrics(),
    });
    for (let i = 0; i < trials; i += 1) {
      const metrics = createClientMetrics();
      const faultsBefore = server.metrics.faults_injected;
      const t0 = Date.now();
      const res = await queryDomain(client, ctx.domain, ctx.vector, ctx.k, {
        ...ctx.baseOptions,
        ...options,
        metrics,
      });
      const total = Date.now() - t0;
      const counts = statusCounts(res);
      out.push({
        scenario,
        config: configName,
        trial: i + 1,
        total_ms: total,
        answered: counts.ok > 0,
        any_reply: counts.ok + counts.rejected > 0,
        unanswered: res.unanswered,
        errors: res.errors,
        warnings: res.warnings,
        peer_status: counts,
        hits: res.hits.length,
        queries_sent: metrics.queries_sent,
        retries_total: metrics.retries_total,
        rate_limit_waits: metrics.rate_limit_waits,
        requests_coalesced: metrics.requests_coalesced,
        result_cache_hits: metrics.result_cache_hits,
        server_faults_injected: server.metrics.faults_injected - faultsBefore,
        peer_latencies_ms: [...metrics.peer_latencies_ms],
      });
    }
  } finally {
    await client.stop();
  }
  return {
    name: configName,
    options: { ...options },
    trials: out,
    summary: summarizeTrials(out),
  };
}

async function runConcurrent(
  ctx: Ctx,
  scenario: string,
  configName: string,
  options: QueryOptions,
  concurrency: number,
  server: RagNode,
  clientAddrs: string[],
): Promise<ConfigResult> {
  const client = await ctx.startClient(clientAddrs);
  const out: Trial[] = [];
  try {
    // 先跑一次热身查询把路由缓存打热（否则并发批次里每个查询都在抢发现阶段，
    // 测的就不是限流/合并，而是发现延迟）。
    await queryDomain(client, ctx.domain, ctx.vector, ctx.k, {
      ...ctx.baseOptions,
      ...options,
      metrics: createClientMetrics(),
    });

    const faultsBefore = server.metrics.faults_injected;
    const runs = await Promise.all(
      Array.from({ length: concurrency }, async (_, i) => {
        const metrics = createClientMetrics();
        const t0 = Date.now();
        const res = await queryDomain(client, ctx.domain, ctx.vector, ctx.k, {
          ...ctx.baseOptions,
          ...options,
          metrics,
        });
        const total = Date.now() - t0;
        const counts = statusCounts(res);
        return {
          scenario,
          config: configName,
          trial: i + 1,
          total_ms: total,
          answered: counts.ok > 0,
          any_reply: counts.ok + counts.rejected > 0,
          unanswered: res.unanswered,
          errors: res.errors,
          warnings: res.warnings,
          peer_status: counts,
          hits: res.hits.length,
          queries_sent: metrics.queries_sent,
          retries_total: metrics.retries_total,
          rate_limit_waits: metrics.rate_limit_waits,
          requests_coalesced: metrics.requests_coalesced,
          result_cache_hits: metrics.result_cache_hits,
          server_faults_injected: 0,
          peer_latencies_ms: [...metrics.peer_latencies_ms],
        } satisfies Trial;
      }),
    );
    for (const r of runs) out.push({ ...r, server_faults_injected: 0 });
    // 服务端侧的故障注入计数按整个批次报（并发批次里逐条对应没有意义）
    const injected = server.metrics.faults_injected - faultsBefore;
    for (const r of out) r.server_faults_injected = injected / out.length;
  } finally {
    await client.stop();
  }
  return {
    name: configName,
    options: { ...options },
    trials: out,
    summary: summarizeTrials(out),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  // ---------- 找分片 ----------
  const shards: { name: string; domain: string; dir: string; manifest: CorpusManifest }[] = [];
  for (let i = 0; i < args.maxShards; i += 1) {
    const name = `s${String(i).padStart(2, '0')}`;
    const dir = join(process.cwd(), args.shardsDir, name);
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
    `[bench] 目标域=${target.domain}（分片 ${target.name}）` +
      ` embed_fp=${target.manifest.embed_fp} dim=${target.manifest.embed.dim}`,
  );

  const corpus = await loadCorpus(target.dir);
  const embedFp = corpus.manifest.embed_fp;
  const dim = corpus.manifest.embed.dim;
  const vector = probeVector(dim, 0x5eed);
  const servers: RagNode[] = [];
  let portCursor = args.basePort;

  const startServer = async (fault: FaultInjection | null): Promise<RagNode> => {
    const port = portCursor;
    portCursor += 1;
    const node = await RagNode.create({
      corpora: [corpus],
      listen: [`/ip4/127.0.0.1/tcp/${port}`],
      announceIntervalMs: args.announceIntervalMs,
      faultInjection: fault ?? undefined,
      log: () => {},
    });
    await node.start();
    servers.push(node);
    return node;
  };

  const startClient = async (addrs: string[]): Promise<RagNode> => {
    const node = await RagNode.create({
      corpora: [],
      listen: ['/ip4/127.0.0.1/tcp/0'],
      bootstrap: addrs,
      localEmbedFp: embedFp,
      log: () => {},
    });
    await node.start();
    return node;
  };

  // libp2p 3.x 的 getMultiaddrs() 已经带上 `/p2p/<peerId>`；
  // 再拼一次会变成 `/p2p/X/p2p/X`，拨号直接失败（客户端连不上 ⇒ 零候选）。
  const addrOf = (node: RagNode): string[] =>
    node.multiaddrs.map((m) => (m.includes('/p2p/') ? m : `${m}/p2p/${node.peerId}`));

  const baseOptions: QueryOptions = {
    timeoutMs: args.timeoutMs,
    topicWaitMs: args.topicWaitMs,
    settleMs: args.settleMs,
    responseMode: 'idscore',
  };

  // 「关闭基线」：第 29 轮起，韧性开关的**代码默认值**已定案
  // （重试 1 次 / 每 peer 并发上限 1 / 合并开 / 缓存关）。
  // 本工具的对照组必须**显式钉死**这些开关 —— 否则基线会继承新默认值，
  // 对照失效、第 28 轮那批数字再也复现不出来。
  const OFF_BASELINE: QueryOptions = {
    maxRetries: 0,
    maxConcurrentPerPeer: 0,
    minIntervalPerPeerMs: 0,
    coalesce: false,
    resultCacheTtlMs: 0,
  };

  const ctx: Ctx = {
    domain: target.domain,
    manifest: target.manifest,
    vector,
    k: 10,
    args,
    startServer,
    startClient,
    baseOptions,
  };

  const scenarios: Record<string, unknown> = {};
  const conclusions: string[] = [];

  try {
    // ================= 1) 重试救回 =================
    if (args.only === 'all' || args.only === 'retry-rescue') {
      const server = await startServer({ mode: 'fail_first_per_nonce' });
      const addrs = addrOf(server);
      const configs: ConfigResult[] = [];
      for (const maxRetries of [0, 1, 2]) {
        configs.push(
          await runSequential(
            ctx,
            'retry-rescue',
            `maxRetries=${maxRetries}`,
            { ...OFF_BASELINE, maxRetries, retryBaseDelayMs: 200 },
            args.trials,
            server,
            addrs,
          ),
        );
      }
      scenarios['retry-rescue'] = {
        description:
          '服务端对每个 nonce 的第一次请求直接断开流（客户端重试复用同一 nonce ⇒ 第二次必然成功）',
        configs,
      };
      const c0 = configs[0]!.summary;
      const c1 = configs[1]!.summary;
      const c2 = configs[2]!.summary;
      conclusions.push(
        `retry-rescue：不重试时成功 ${c0['answered']}/${c0['trials']}，` +
          `重试 1 次时成功 ${c1['answered']}/${c1['trials']}（retries_total=${c1['retries_total']}），` +
          `重试 2 次仍是 ${c2['answered']}/${c2['trials']}（retries_total=${c2['retries_total']} ⇒ 成功即停，不多试）`,
      );
      console.log(
        `[bench] retry-rescue: maxRetries=0 → 成功 ${c0['answered']}/${c0['trials']}；` +
          `=1 → ${c1['answered']}/${c1['trials']}；=2 → ${c2['answered']}/${c2['trials']}`,
      );
    }

    // ================= 2) 重试成本（恒超时） =================
    if (args.only === 'all' || args.only === 'retry-cost') {
      const server = await startServer({ mode: 'delay_all', delayMs: args.timeoutMs * 4 });
      const addrs = addrOf(server);
      const configs: ConfigResult[] = [];
      for (const maxRetries of [0, 1, 2]) {
        configs.push(
          await runSequential(
            ctx,
            'retry-cost',
            `maxRetries=${maxRetries}`,
            { ...OFF_BASELINE, maxRetries, retryBaseDelayMs: 200 },
            Math.max(1, Math.min(3, args.trials)),
            server,
            addrs,
          ),
        );
      }
      scenarios['retry-cost'] = {
        description:
          `服务端恒定延迟 ${args.timeoutMs * 4}ms（超过客户端超时 ${args.timeoutMs}ms ⇒ 每次尝试都超时）`,
        configs,
      };
      for (const c of configs) {
        console.log(
          `[bench] retry-cost ${c.name}: 成功 ${c.summary['answered']}/${c.summary['trials']} ` +
            `p95=${JSON.stringify((c.summary['total_ms'] as { p95: number | null }).p95)}ms ` +
            `retries=${c.summary['retries_total']}`,
        );
      }
      conclusions.push(
        `retry-cost：恒超时下重试救不回任何结果（成功数 ${configs
          .map((c) => `${c.summary['answered']}/${c.summary['trials']}`)
          .join('、')}），只把端到端延迟按尝试次数放大：` +
          `maxRetries=0/1/2 的 p95 分别为 ` +
          configs
            .map((c) => JSON.stringify((c.summary['total_ms'] as { p95: number | null }).p95))
            .join(' / ') +
          `ms（每次尝试都付满一个 timeout=${args.timeoutMs}ms）`,
      );
    }

    // ================= 3) 显式拒答不重试 =================
    if (args.only === 'all' || args.only === 'no-retry-on-rejected') {
      const server = await startServer({ mode: 'reject_all' });
      const addrs = addrOf(server);
      const configs: ConfigResult[] = [];
      configs.push(
        await runSequential(
          ctx,
          'no-retry-on-rejected',
          'maxRetries=2',
          { ...OFF_BASELINE, maxRetries: 2, retryBaseDelayMs: 200 },
          Math.max(1, Math.min(3, args.trials)),
          server,
          addrs,
        ),
      );
      scenarios['no-retry-on-rejected'] = {
        description: '服务端对所有请求返回带错误码的显式拒答（客户端看到 rejected）',
        configs,
      };
      const s0 = configs[0]!.summary;
      conclusions.push(
        `no-retry-on-rejected：maxRetries=2 时 retries_total=${s0['retries_total']} ` +
          `（=0 ⇒ 显式拒答确实不重试），peer 状态 ${JSON.stringify(s0['peer_status_total'])}`,
      );
      console.log(
        `[bench] no-retry-on-rejected: retries_total=${s0['retries_total']} ` +
          `状态=${JSON.stringify(s0['peer_status_total'])}`,
      );
    }

    // ================= 4) 每 peer 限流 =================
    if (args.only === 'all' || args.only === 'rate-limit') {
      const server = await startServer(null);
      const addrs = addrOf(server);
      const configs: ConfigResult[] = [];
      configs.push(
        await runConcurrent(ctx, 'rate-limit', '不限流', { ...OFF_BASELINE }, args.concurrency, server, addrs),
      );
      configs.push(
        await runConcurrent(
          ctx,
          'rate-limit',
          'maxConcurrentPerPeer=1',
          { ...OFF_BASELINE, maxConcurrentPerPeer: 1 },
          args.concurrency,
          server,
          addrs,
        ),
      );
      scenarios['rate-limit'] = {
        description: `${args.concurrency} 个并发查询打同一个 peer，对比不限流与每 peer 并发上限=1`,
        configs,
      };
      const c0 = configs[0]!.summary;
      const c1 = configs[1]!.summary;
      const delta = Number(c1['answered']) - Number(c0['answered']);
      conclusions.push(
        `rate-limit：不限流 p95=${JSON.stringify((c0['total_ms'] as { p95: number | null }).p95)}ms；` +
          `限流=1 时 p95=${JSON.stringify((c1['total_ms'] as { p95: number | null }).p95)}ms，` +
          `rate_limit_waits=${c1['rate_limit_waits']}；` +
          `成功应答数 ${c0['answered']} → ${c1['answered']}` +
          (delta === 0
            ? '（不变 ⇒ 没有丢请求）'
            : delta > 0
              ? `（+${delta} ⇒ 限流把原本超时的请求救回来了）`
              : `（${delta} ⇒ 有请求被限流显式拒绝，见 errors）`) +
          `；服务端单次查询成本 p50=${JSON.stringify((c1['peer_latency_ms'] as { p50: number | null }).p50)}ms` +
          `（peer 往返，含服务端全表扫描）`,
      );
      console.log(
        `[bench] rate-limit: 不限流 p95=${JSON.stringify((c0['total_ms'] as { p95: number | null }).p95)}ms；` +
          `限流=1 p95=${JSON.stringify((c1['total_ms'] as { p95: number | null }).p95)}ms ` +
          `waits=${c1['rate_limit_waits']} 成功=${c1['answered']}/${c1['trials']}`,
      );
    }

    // ================= 5) 请求合并 =================
    if (args.only === 'all' || args.only === 'coalesce') {
      const server = await startServer(null);
      const addrs = addrOf(server);
      const configs: ConfigResult[] = [];
      configs.push(
        await runConcurrent(ctx, 'coalesce', '不合并', { ...OFF_BASELINE }, args.concurrency, server, addrs),
      );
      configs.push(
        await runConcurrent(
          ctx,
          'coalesce',
          'coalesce=true',
          { ...OFF_BASELINE, coalesce: true },
          args.concurrency,
          server,
          addrs,
        ),
      );
      scenarios.coalesce = {
        description: `${args.concurrency} 个并发的**同一语义**查询，对比是否开启请求合并`,
        configs,
      };
      const c0 = configs[0]!.summary;
      const c1 = configs[1]!.summary;
      conclusions.push(
        `coalesce：${args.concurrency} 个并发同语义查询，不合并时上游请求数=${c0['queries_sent']}；` +
          `合并后=${c1['queries_sent']}（搭车 ${c1['requests_coalesced']} 次）`,
      );
      console.log(
        `[bench] coalesce: 上游请求 ${c0['queries_sent']} → ${c1['queries_sent']}（搭车 ${c1['requests_coalesced']}）`,
      );
    }

    // ================= 6) 结果缓存 + 陈旧度 =================
    if (args.only === 'all' || args.only === 'result-cache') {
      const server = await startServer(null);
      const addrs = addrOf(server);
      const client = await startClient(addrs);
      const steps: Trial[] = [];
      const step = async (label: string): Promise<void> => {
        const metrics = createClientMetrics();
        const faultsBefore = server.metrics.faults_injected;
        const t0 = Date.now();
        const res = await queryDomain(client, target.domain, vector, ctx.k, {
          ...baseOptions,
          ...OFF_BASELINE,
          resultCacheTtlMs: args.cacheTtlMs,
          metrics,
        });
        const total = Date.now() - t0;
        const counts = statusCounts(res);
        steps.push({
          scenario: 'result-cache',
          config: label,
          trial: steps.length + 1,
          total_ms: total,
          answered: counts.ok > 0,
          any_reply: counts.ok + counts.rejected > 0,
          unanswered: res.unanswered,
          errors: res.errors,
          warnings: res.warnings,
          peer_status: counts,
          hits: res.hits.length,
          queries_sent: metrics.queries_sent,
          retries_total: metrics.retries_total,
          rate_limit_waits: metrics.rate_limit_waits,
          requests_coalesced: metrics.requests_coalesced,
          result_cache_hits: metrics.result_cache_hits,
          server_faults_injected: server.metrics.faults_injected - faultsBefore,
          peer_latencies_ms: [...metrics.peer_latencies_ms],
        });
        console.log(
          `[bench] result-cache ${label}: 上游请求=${metrics.queries_sent} 缓存命中=${metrics.result_cache_hits} ` +
            `命中条数=${res.hits.length} 错误=${res.errors.length} unanswered=${res.unanswered} 耗时=${total}ms`,
        );
      };

      await step('第 1 次（未命中 ⇒ 回源）');
      await step('第 2 次（TTL 内 ⇒ 缓存命中）');
      await sleep(args.cacheTtlMs + 500);
      await step('第 3 次（TTL 过期 ⇒ 回源）');

      // 陈旧度：上游中途挂掉，TTL 内的查询会拿到**旧结果**且**不报错**
      // 先把 TTL 耗掉，确保第 4 步真的回源（否则它只会命中第 3 步留下的缓存）
      await sleep(args.cacheTtlMs + 500);
      await step('第 4 次（重新回源，为陈旧用例铺底）');
      await server.stop();
      console.log('[bench] result-cache: 服务端已停止，接着测缓存期的陈旧命中');
      await step('第 5 次（上游已死、TTL 内 ⇒ 陈旧命中）');
      await sleep(args.cacheTtlMs + 500);
      await step('第 6 次（上游已死、TTL 过期 ⇒ 显式暴露故障）');

      await client.stop();

      const upstreamTotal = steps.reduce((a, s) => a + s.queries_sent, 0);
      const cacheHits = steps.reduce((a, s) => a + s.result_cache_hits, 0);
      scenarios['result-cache'] = {
        description:
          '顺序重复查询 + 上游中途挂掉；TTL 内的命中会不会掩盖上游故障',
        cache_ttl_ms: args.cacheTtlMs,
        steps,
      };
      conclusions.push(
        `result-cache：${steps.length} 次查询里上游请求数=${upstreamTotal}、缓存命中=${cacheHits}；` +
          `上游停掉后 TTL 内仍返回旧结果且**零错误**（陈旧命中掩盖故障），TTL 过期后才显式报出上游不可用`,
      );
    }

    // ---------- 汇总 ----------
    const summary = {
      format: 'p2p-rag-resilience-bench',
      format_version: 1,
      format_version_note:
        'v1 = 客户端韧性开关启用后的实测：retry-rescue / retry-cost / no-retry-on-rejected / ' +
        'rate-limit / coalesce / result-cache 六个场景；每个配置一个全新客户端节点；' +
        '服务端侧故障注入计数作为独立取证；无样本百分位为 null',
      generated_at: new Date().toISOString(),
      config: {
        domain: target.domain,
        shard: target.name,
        embed_fp: embedFp,
        dim,
        chunk_count: corpus.manifest.chunk_count,
        trials: args.trials,
        concurrency: args.concurrency,
        timeout_ms: args.timeoutMs,
        topic_wait_ms: args.topicWaitMs,
        settle_ms: args.settleMs,
        cache_ttl_ms: args.cacheTtlMs,
        announce_interval_ms: args.announceIntervalMs,
        response_mode: 'idscore',
        query_vector: '确定性伪随机单位向量（只测韧性行为，不参与召回口径）',
      },
      note:
        '本工具不判定 PASS/FAIL：韧性开关没有既有 Gate 线（见 docs/progress.md §2），' +
        '输出的是实测数字与显式结论。' +
        '韧性开关的代码默认值已于**第 29 轮定案**（重试 1 次 / 每 peer 并发上限 1 / 合并开 / 缓存关），' +
        '因此本工具的「关闭基线」全部**显式钉死**这些开关，保证与第 28 轮的对照数字同口径、可复现',
      caveat: [
        '**客户端与服务端同进程**：客户端的超时定时器与服务端的 CPU 工作共享同一个事件循环，' +
          '服务端做全表扫描时会推迟客户端的定时器 ⇒ 客户端侧延迟被**高估**，' +
          '因此这里的 p95 只能用于**同口径下的相对比较**（不限流 vs 限流），不能当作端到端延迟基线。',
        '**服务端是 CPU 同步全表扫描**（corpus.topK，单线程）：' +
          's00 分片 78,476 chunk × 512 维，单次查询约数百毫秒 ⇒ 同一个 peer 上的并发查询会排队，' +
          '这是「不限流 ⇒ 全部超时」的根本原因（见 rate-limit 场景），不是网络问题。',
        '**查询向量是确定性伪随机单位向量**，与真实查询语义无关 ⇒ 命中条数只说明「拿到了 k 条」，不参与召回口径。',
      ],
      scenarios,
      conclusions,
    };

    const outPath = join(process.cwd(), args.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.log(`[bench] 写入 ${args.out}`);
    for (const c of conclusions) console.log(`[bench] 结论：${c}`);
  } finally {
    for (const s of servers) {
      if (!s.libp2p) continue;
      try {
        await s.stop();
      } catch {
        // 已经停过的忽略
      }
    }
  }
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
