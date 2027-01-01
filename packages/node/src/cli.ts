/**
 * 节点命令行工具。
 *
 *   gen-corpus  生成合成语料（Phase 0b 测试/演示用）
 *   gen-vector  从语料目录生成查询向量文件（独立 query 进程用）
 *   import      把第三方自带的 RAG 语料导入成合规快照（records / docs 两种输入）
 *   serve       启动节点（持有若干域，对外提供检索）
 *   query       查询某个域（客户端侧扇出）
 *   demo        本机双节点闭环演示（一条命令跑通全流程）
 *
 * 发现时序口径：
 *   - `serve --announce-interval` 是节点的公告周期（默认 1000ms，第 26.5 轮由 30000ms 下调）；
 *   - `query --settle` 是路由表静默窗口下限（默认 1500ms）；
 *   - `query --topic-wait` 是发现总预算（默认 3000ms）。
 *   实际等待窗口 = max(--settle, 公告平面上观察到的最大公告周期)，
 *   超出预算时会**显式告警**（可能漏掉尚未公告的持有者），不静默当「找齐了」。
 *   - `query --hot-cache-ttl` 是热路径缓存 TTL（默认 5000ms）；
 *   传 0 即「每次都重新发现」= 冷启动口径，用于实测冷发现 p95。
 *
 * 客户端韧性三件套（第 29 轮定案，默认**开启**推荐值）：
 *   - `query --max-retries` / `--retry-delay-ms`：失败重试（只对超时/通信错误，
 *     显式拒答不重试）；默认 1（第 28 轮实测：0 次 0/5 救回，1 次 5/5 救回）。
 *   - `query --max-concurrent-per-peer` / `--min-interval-per-peer-ms`：每 peer 限流，
 *     保护 peer 不被本机压垮；队列满时**显式报错**。并发上限默认 1（不限流 0/8 应答 ⇒
 *     限流=1 为 8/8）；最小间隔默认 0（并发上限=1 已串行化，该项第 28 轮未实测）。
 *   - 结果缓存 / 请求合并**只在库 API**（`QueryOptions.resultCacheTtlMs` /
 *     `QueryOptions.coalesce`）里暴露：缓存跨请求、合并作用于并发同 key 请求，
 *     而 `query` 是一次性进程，这两个开关在那里永远命中不了 ⇒ 不给假旋钮。
 */

import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadCorpus } from '../../core/src/index.ts';
import type { Corpus } from '../../core/src/index.ts';
import { DEFAULT_HOT_CACHE_TTL_MS, queryDomain } from './client.ts';
import { topicQueryVector, writeCorpus } from './corpus_gen.ts';
import { Embedder } from './embed.ts';
import {
  buildSnapshot,
  readDocsDir,
  readRecordsFile,
  writeSnapshot,
  type ImportRecord,
} from './import_corpus.ts';
import { createClientMetrics, formatMetrics, summarizeMetrics } from './metrics.ts';
import { RagNode } from './node.ts';
import { DEFAULT_RESPONSE_MODE, RESPONSE_MODES, domainHash } from './protocol.ts';
import type { ResponseModeValue } from './protocol.ts';
import { DEFAULT_NODE_ANNOUNCE_INTERVAL_MS } from './advert.ts';
import { DEFAULT_SELF_MATCH_THRESHOLD } from './failclosed.ts';
import {
  DEFAULT_MAX_CONCURRENT_PER_PEER,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MIN_INTERVAL_PER_PEER_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
} from './resilience.ts';

interface Args {
  _: string[];
  [k: string]: string | string[] | undefined;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      let value: string | true;
      if (next === undefined || next.startsWith('--')) {
        value = true as never;
      } else {
        value = next;
        i += 1;
      }
      const prev = out[key];
      if (prev === undefined) {
        out[key] = value;
      } else if (Array.isArray(prev)) {
        // 同一个键可以重复传（如 --corpus a=... --corpus b=...）→ 累积成数组
        prev.push(value as string);
      } else {
        out[key] = [prev as string, value as string];
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function str(args: Args, key: string, fallback?: string): string {
  const v = args[key];
  if (typeof v === 'string') return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`缺少参数 --${key}`);
}

function num(args: Args, key: string, fallback: number): number {
  const v = args[key];
  if (typeof v === 'string') {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`--${key} 不是数字：${v}`);
    return n;
  }
  return fallback;
}

function list(args: Args, key: string): string[] {
  const v = args[key];
  if (Array.isArray(v)) return v as string[];
  if (typeof v === 'string') return [v];
  return [];
}

/** 解析 --response-mode：缺省 full；非法值显式报错，不静默回落 */
function parseResponseMode(v: string | string[] | undefined): ResponseModeValue {
  if (v === undefined) return DEFAULT_RESPONSE_MODE;
  if (Array.isArray(v)) throw new Error('--response-mode 只能传一次');
  if (v === true as never) throw new Error('--response-mode 缺少取值');
  if (!RESPONSE_MODES.includes(v as ResponseModeValue)) {
    throw new Error(`--response-mode 非法：${v}，允许 ${RESPONSE_MODES.join(' / ')}`);
  }
  return v as ResponseModeValue;
}

async function loadCorpora(specs: string[]): Promise<Corpus[]> {
  const corpora: Corpus[] = [];
  for (const spec of specs) {
    const idx = spec.indexOf('=');
    if (idx <= 0) throw new Error(`--corpus 格式应为 域名=目录，收到：${spec}`);
    const domain = spec.slice(0, idx);
    const dir = spec.slice(idx + 1);
    const corpus = await loadCorpus(dir);
    if (corpus.manifest.domain !== domain) {
      throw new Error(
        `--corpus 域名与快照不一致：参数 ${domain}，快照 ${corpus.manifest.domain}`,
      );
    }
    corpora.push(corpus);
  }
  return corpora;
}

async function cmdGenCorpus(args: Args): Promise<void> {
  const domain = str(args, 'domain');
  const out = str(args, 'out');
  const chunks = num(args, 'chunks', 2000);
  const dim = num(args, 'dim', 512);
  const seed = num(args, 'seed', 20261118);
  const res = await writeCorpus(out, { domain, chunks, dim, seed });
  console.log(
    `[ok] ${out}  domain=${domain} chunks=${res.records.length} dim=${dim} embed_fp=${res.manifest.embed_fp}`,
  );
}

/**
 * 通用语料导入：把第三方自带的 RAG 语料变成合规快照。
 *
 * 两种输入形态（必须二选一）：
 *   --records <file.jsonl>  第三方自己切好块的记录：{"text","vector"?,"source"?}
 *   --docs <dir>            第三方只给原始文档（.md/.txt），本工具切块
 *
 * 向量来源：
 *   --records 里自带 vector → 直接用（维度必须 == --embed-dim）
 *   --docs + --model-dir    → 用本地模型补向量（必须是绝对路径）
 *   都没有                  → 产出无向量快照（节点能起，但检索会被显式拒答）
 */
async function cmdImport(args: Args): Promise<void> {
  const domain = str(args, 'domain');
  const out = str(args, 'out');
  const recordsPath = typeof args['records'] === 'string' ? args['records'] : undefined;
  const docsDir = typeof args['docs'] === 'string' ? args['docs'] : undefined;
  if ((recordsPath === undefined) === (docsDir === undefined)) {
    throw new Error('--records 与 --docs 必须且只能给一个');
  }

  const chunkSize = num(args, 'chunk-size', 512);
  const chunkOverlap = num(args, 'chunk-overlap', 64);
  const embed = {
    model: str(args, 'embed-model', 'BAAI/bge-small-zh-v1.5'),
    version: str(args, 'embed-version', 'v1.5'),
    quant: str(args, 'embed-quant', 'fp32'),
    dim: num(args, 'embed-dim', 512),
    norm: str(args, 'embed-norm', 'l2'),
  };
  const limit = num(args, 'limit', 0);
  const modelDir = typeof args['model-dir'] === 'string' ? args['model-dir'] : undefined;

  let records: ImportRecord[];
  let chunkingApplied: boolean;
  if (recordsPath !== undefined) {
    records = await readRecordsFile(recordsPath);
    chunkingApplied = false;
    console.log(`[import] 读取记录文件 ${recordsPath}：${records.length} 条`);
  } else {
    records = await readDocsDir(docsDir!, chunkSize, chunkOverlap);
    chunkingApplied = true;
    console.log(
      `[import] 读取文档目录 ${docsDir}：切块后 ${records.length} 块（chunk_size=${chunkSize} overlap=${chunkOverlap}）`,
    );
  }

  // docs 模式：用本地模型补向量（records 模式的向量由导入方自带）
  if (chunkingApplied && modelDir) {
    console.log(`[import] 加载本地嵌入模型 ${modelDir}…`);
    const embedder = await Embedder.load({ modelDir, dim: embed.dim });
    const texts = records.map((r) => r.text);
    const vectors = await embedder.embed(texts);
    for (let i = 0; i < records.length; i += 1) {
      records[i]!.vector = vectors[i];
    }
    console.log(`[import] 已为 ${records.length} 块生成向量`);
  } else if (chunkingApplied) {
    console.warn(
      '[import][warning] 没有给 --model-dir：产出的快照不含向量，节点虽然能启动，' +
        '但任何检索请求都会被显式拒答（no_vectors）',
    );
  }

  const result = buildSnapshot(records, {
    domain,
    embed,
    chunkSize,
    chunkOverlap,
    chunkingApplied,
    limit: limit > 0 ? limit : undefined,
    source: recordsPath !== undefined ? { input: 'records', input_path: recordsPath } : { input: 'docs', input_path: docsDir },
  });

  await writeSnapshot(out, result.manifest, result.records);

  // 自检：写完立刻按「服务端加载路径」重新读一遍并校验。
  // 不自检就交付 = 把一份可能不自洽的快照推给别人去踩坑。
  const corpus = await loadCorpus(out);
  const report = corpus.verify();
  const ok =
    report.mismatches.length === 0 &&
    report.embedFpMismatch === 0 &&
    !report.chunkerFpMismatch &&
    report.manifestMismatches.length === 0;
  if (!ok) {
    console.error('[import][error] 导入后的快照自检不通过：');
    for (const m of report.mismatches.slice(0, 10)) {
      console.error(`  mismatch: stored=${m.actual} recomputed=${m.expected}`);
    }
    for (const m of report.manifestMismatches) console.error(`  manifest mismatch: ${m}`);
    throw new Error('导入失败：快照不自洽（已保留输出目录供排查）');
  }

  console.log(
    `[ok] ${out}  domain=${domain} chunks=${report.checked} vectors=${result.manifest.vector_count} ` +
      `embed_fp=${result.manifest.embed_fp} chunker_fp=${result.manifest.chunker_fp ?? ''}`,
  );
  console.log(
    `[import] 下一步：node packages/node/src/cli.ts serve --corpus ${domain}=${out} --port <port>`,
  );
  for (const w of result.warnings) console.log(`[import][warning] ${w}`);
  console.log(
    `[import] 查询方必须用**同一个嵌入口径**（embed_fp=${result.manifest.embed_fp}）：` +
      '客户端挂本地语料时，其 embed_fp 集合会过滤掉异指纹持有者的公告（--embed-fp 绕不过）',
  );
}

async function cmdServe(args: Args): Promise<void> {
  const corpora = await loadCorpora(list(args, 'corpus'));
  const port = num(args, 'port', 0);
  const announceInterval = num(args, 'announce-interval', DEFAULT_NODE_ANNOUNCE_INTERVAL_MS);
  const node = await RagNode.create({
    corpora,
    listen: [`/ip4/127.0.0.1/tcp/${port}`],
    bootstrap: list(args, 'bootstrap'),
    announceIntervalMs: announceInterval,
    // 副本组标识（Phase 2）：持有**完全相同内容**的节点用同一个标识
    // （内容组，不是副本序号：同一分片的 R 份副本都填 `s00`），
    // 客户端据此做跨副本交叉比对（分数一致性 + 少报检测）。
    replicaGroup: str(args, 'replica-group', ''),
    // gossipsub IP 共址惩罚：默认关闭（同机多副本 / 同一 NAT 出口的合法节点
    // 会被默认惩罚打成负分 → 被踢出 mesh → 公告发不出去）。
    ipColocationPenalty:
      str(args, 'ip-colocation-penalty', 'off') === 'default' ? 'default' : 'off',
    // 投毒实测模式：跳过语料入库自检（模拟一个**不做自检的恶意持有者**）。
    // 生产环境绝不可开：它等于允许节点端出自相矛盾的语料。
    allowInconsistentCorpus: args['allow-inconsistent-corpus'] !== undefined,
    log: (m) => console.log(m),
  });
  await node.start();
  console.log(`[node] peer=${node.peerId}`);
  for (const m of node.multiaddrs) console.log(`[node] listen ${m}`);
  console.log(`[node] 持有域：${[...node.corpora.keys()].join(', ')}`);
  console.log(`[node] 公告周期=${announceInterval}ms（客户端会据此推导等待窗口）`);
  console.log(
    `[node] gossipsub IP 共址惩罚=${
      str(args, 'ip-colocation-penalty', 'off') === 'default' ? 'default' : 'off'
    }`,
  );
  console.log('[node] 按 Ctrl+C 退出');
  const bye = async (): Promise<void> => {
    await node.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void bye());
  await new Promise(() => {});
}

async function cmdGenVector(args: Args): Promise<void> {
  const corpusDir = str(args, 'corpus');
  const topic = num(args, 'topic', 0);
  const out = str(args, 'out');
  const jitter = num(args, 'jitter', 0.05);
  const seed = num(args, 'seed', 7);
  const vectorPath = join(corpusDir, 'query-vectors.json');
  let raw: { embed_fp: string; dim: number; topic_vectors: number[][] };
  try {
    raw = JSON.parse(await readFile(vectorPath, 'utf8')) as typeof raw;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      // 真实语料（yanbao 导出）没有查询向量素材：缺文件本身不是故障，
      // 但必须说清楚「这个命令只适用于 gen-corpus 生成的合成语料」。
      throw new Error(
        `语料目录 ${corpusDir} 里没有 query-vectors.json —— ` +
          'gen-vector 只适用于 `gen-corpus` 生成的合成语料' +
          '（真实研报语料没有内置的查询向量素材，请自行提供查询向量文件）',
      );
    }
    throw new Error(`读取 ${vectorPath} 失败：${(err as Error).message}`);
  }
  if (!Array.isArray(raw.topic_vectors) || raw.topic_vectors.length === 0) {
    throw new Error(`${vectorPath} 里没有 topic_vectors，无法生成查询向量`);
  }
  const vector = topicQueryVector(raw.topic_vectors, topic, jitter, seed);
  await writeFile(
    out,
    `${JSON.stringify({ vector, embed_fp: raw.embed_fp, dim: raw.dim }, null, 2)}\n`,
    'utf8',
  );
  console.log(`[ok] ${out}  dim=${raw.dim} embed_fp=${raw.embed_fp} topic=${topic}`);
}

async function cmdQuery(args: Args): Promise<void> {
  const domain = str(args, 'domain');
  const k = num(args, 'k', 5);
  // 响应模式：缺省 full（回原文）。非法值必须显式报错，不能静默回落。
  const responseMode = parseResponseMode(args['response-mode']);
  const vectorFile = str(args, 'vector');
  const raw = JSON.parse(await readFile(vectorFile, 'utf8')) as {
    vector?: number[];
    q?: number[];
    embed_fp?: string;
  };
  const vector = raw.vector ?? raw.q;
  if (!Array.isArray(vector)) {
    throw new Error(`${vectorFile} 里没有 vector 字段`);
  }
  const corpora = await loadCorpora(list(args, 'corpus'));
  // fail-closed（默认开）：检出即剔除命中。`--fail-open` 退回改造前的口径
  // （只报不改，冲突命中仍留在结果里），用于对照测量。
  const failClosed = args['fail-open'] === undefined;
  const selfMatchThreshold = num(args, 'self-match-threshold', DEFAULT_SELF_MATCH_THRESHOLD);
  const failClosedOnDivergence = args['fail-closed-on-divergence'] !== undefined;
  const node = await RagNode.create({
    corpora,
    listen: [`/ip4/127.0.0.1/tcp/${num(args, 'port', 0)}`],
    bootstrap: list(args, 'bootstrap'),
    // 纯客户端（不持语料）必须显式给出查询侧的嵌入指纹，
    // 否则请求里的 embed_fp 为空 → 服务端以 embed_fp_mismatch 拒答。
    // 优先级：--embed-fp > 向量文件里带的 embed_fp > 本地语料的指纹。
    localEmbedFp:
      (typeof args['embed-fp'] === 'string' ? args['embed-fp'] : undefined) ??
      raw.embed_fp,
    log: (m) => console.log(m),
  });
  await node.start();
  const metrics = createClientMetrics();
  const result = await queryDomain(node, domain, vector, k, {
    timeoutMs: num(args, 'timeout', 8_000),
    topicWaitMs: num(args, 'topic-wait', 3_000),
    settleMs: num(args, 'settle', 1_500),
    responseMode,
    failClosed,
    selfMatchThreshold,
    failClosedOnDivergence,
    // 热路径缓存 TTL：>0 复用域 → peer 地址缓存（默认 5000ms）；
    // 传 0 即退化为「每次都重新发现」= 冷启动口径（用于测冷发现 p95）。
    hotCacheTtlMs: num(args, 'hot-cache-ttl', DEFAULT_HOT_CACHE_TTL_MS),
    // ── 客户端韧性三件套（第 29 轮定案：默认开启推荐值）──
    // 这是**测量口径变更**：第 29 轮之前的 Gate 数字是「不重试 / 不限流」口径下测的。
    // 重试：只对超时/通信失败重试；显式拒答（rejected）是确定答案，不重试。
    maxRetries: num(args, 'max-retries', DEFAULT_MAX_RETRIES),
    retryBaseDelayMs: num(args, 'retry-delay-ms', DEFAULT_RETRY_BASE_DELAY_MS),
    // 每 peer 限流：保护 peer 不被本机压垮；队列满时显式报错。
    maxConcurrentPerPeer: num(args, 'max-concurrent-per-peer', DEFAULT_MAX_CONCURRENT_PER_PEER),
    minIntervalPerPeerMs: num(args, 'min-interval-per-peer-ms', DEFAULT_MIN_INTERVAL_PER_PEER_MS),
    // 注意：结果缓存与请求合并**不在 CLI 里暴露** —— `query` 是一次性进程，
    // 缓存（跨请求）与合并（并发同 key）在单次查询里永远不会命中，
    // 暴露一个用不上的开关等于给用户一个假旋钮。它们只在库 API
    // （QueryOptions.resultCacheTtlMs / QueryOptions.coalesce）里有意义。
    metrics,
  });
  console.log(`[query] domain=${domain} domain_h=${domainHash(domain)} response_mode=${responseMode}`);
  console.log(
    `[fail-closed] ${failClosed ? '开（检出即剔除）' : '关（fail-open：只报不改）'}` +
      ` 自我匹配阈值=${selfMatchThreshold} 集合分歧剔除=${failClosedOnDivergence ? '开' : '关'}`,
  );
  console.log(
    `[resilience] 重试上限=${num(args, 'max-retries', DEFAULT_MAX_RETRIES)} 退避基数=${num(args, 'retry-delay-ms', DEFAULT_RETRY_BASE_DELAY_MS)}ms ` +
      `每peer并发上限=${num(args, 'max-concurrent-per-peer', DEFAULT_MAX_CONCURRENT_PER_PEER)} 每peer最小间隔=${num(args, 'min-interval-per-peer-ms', DEFAULT_MIN_INTERVAL_PER_PEER_MS)}ms ` +
      '（结果缓存/请求合并是库 API 能力，一次性 query 进程用不上，故不在 CLI 暴露）',
  );
  console.log(
    `[discovery] routePeers=${result.discovery.routePeers.length} dhtPeers=${result.discovery.dhtPeers.length} candidates=${result.discovery.candidates.length}`,
  );
  console.log(
    `[discovery] 观察到的公告周期=${result.discovery.announceIntervalMs}ms 等待窗口=${result.discovery.settleMs}ms 路由表已静默=${result.discovery.settled}`,
  );
  for (const p of result.discovery.routePeers) console.log(`  [route] ${p}`);
  for (const p of result.discovery.dhtPeers) console.log(`  [dht] ${p}`);
  for (const p of result.peers) {
    console.log(`[peer] ${p.peer} ${p.status} hits=${p.hits} ${p.detail ?? ''}`);
  }
  for (const e of result.errors) console.log(`[error] ${e}`);
  for (const w of result.warnings) console.log(`[warning] ${w}`);
  console.log(`[unanswered] ${result.unanswered}`);
  console.log(
    `[replica] 可比对组数=${result.replica.compared_groups} 多副本命中=${result.replica.replicated_hits} ` +
      `单副本命中=${result.replica.single_source_hits} 分数冲突=${result.replica.score_conflicts.length} ` +
      `集合分歧=${result.replica.set_divergence.length} 同分簇=${result.replica.duplicate_vector_clusters.length} ` +
      `降级=${result.degraded}`,
  );
  console.log(`[metrics] ${formatMetrics(summarizeMetrics(metrics))}`);
  if (result.filtered.length > 0) {
    console.log(`[filtered] 剔除可疑命中 ${result.filtered.length} 条：`);
    for (const f of result.filtered) {
      console.log(`  ${f.chunk_id} score=${f.score.toFixed(6)} reasons=${f.reasons.join(',')} — ${f.detail}`);
    }
  }
  if (result.rescored.length > 0) {
    console.log(`[rescored] 降权可疑命中 ${result.rescored.length} 条（剔除被篡改副本的假高分，保留诚实分数）：`);
    for (const r of result.rescored) {
      console.log(`  ${r.chunk_id} score=${r.score.toFixed(6)} dropped=${r.dropped_peers.map((p) => p.slice(0, 12)).join(',')} — ${r.detail}`);
    }
  }
  for (const [i, h] of result.hits.entries()) {
    console.log(
      `#${i + 1} score=${h.score.toFixed(4)} replicas=${h.replicas} replica_confirmed=${String(h.replica_confirmed)} receipt=${String(h.receipt_verified)} content_verified=${String(h.content_verified)} ${h.chunk_id}`,
    );
    if (h.text.length > 0) console.log(`    ${h.text.slice(0, 60)}`);
  }
  await node.stop();
}

async function cmdDemo(args: Args): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'p2p-rag-demo-'));
  const chunks = num(args, 'chunks', 200);
  const dim = num(args, 'dim', 512);

  // 三个域：alpha / beta / shared（shared 由两个节点各持有一份，内容完全相同）
  const alpha = await writeCorpus(join(base, 'alpha'), {
    domain: 'alpha',
    chunks,
    dim,
    seed: 11,
  });
  const beta = await writeCorpus(join(base, 'beta'), {
    domain: 'beta',
    chunks,
    dim,
    seed: 22,
  });
  const shared = await writeCorpus(join(base, 'shared'), {
    domain: 'shared',
    chunks,
    dim,
    seed: 33,
  });
  console.log(`[demo] 语料目录 ${base}`);

  const nodeA = await RagNode.create({
    corpora: [
      await loadCorpus(join(base, 'alpha')),
      await loadCorpus(join(base, 'shared')),
    ],
    announceIntervalMs: 1_000,
    log: (m) => console.log(`A ${m}`),
  });
  await nodeA.start();

  const nodeB = await RagNode.create({
    corpora: [
      await loadCorpus(join(base, 'beta')),
      await loadCorpus(join(base, 'shared')),
    ],
    bootstrap: nodeA.multiaddrs,
    announceIntervalMs: 1_000,
    log: (m) => console.log(`B ${m}`),
  });
  await nodeB.start();

  console.log(`[demo] A=${nodeA.peerId}`);
  console.log(`[demo] B=${nodeB.peerId}`);

  // A 查 B 独有的域
  const demoMetrics = createClientMetrics();
  const betaQuery = queryDomain(nodeA, 'beta', beta.topicVectors[2]!, 5, {
    topicWaitMs: 5_000,
    metrics: demoMetrics,
  });
  // B 查 A 独有的域
  const alphaQuery = queryDomain(nodeB, 'alpha', alpha.topicVectors[1]!, 5, {
    topicWaitMs: 5_000,
    metrics: demoMetrics,
  });
  const [rBeta, rAlpha] = await Promise.all([betaQuery, alphaQuery]);

  for (const [label, r] of [
    ['A→beta', rBeta],
    ['B→alpha', rAlpha],
  ] as const) {
    console.log(`\n[${label}] peers=${r.peers.length} hits=${r.hits.length} unanswered=${r.unanswered}`);
    for (const p of r.peers) console.log(`  peer ${p.peer.slice(0, 12)}… ${p.status} ${p.detail ?? ''}`);
    for (const e of r.errors) console.log(`  error ${e}`);
    for (const h of r.hits) {
      console.log(`  ${h.score.toFixed(4)} replicas=${h.peers.length} receipt=${String(h.receipt_verified)} ${h.chunk_id}`);
    }
  }
  console.log(`\n[demo][metrics] ${formatMetrics(summarizeMetrics(demoMetrics))}`);

  await nodeA.stop();
  await nodeB.stop();
  console.log(`[demo] 语料保留在 ${base}`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  switch (cmd) {
    case 'gen-corpus':
      await cmdGenCorpus(args);
      break;
    case 'gen-vector':
      await cmdGenVector(args);
      break;
    case 'import':
      await cmdImport(args);
      break;
    case 'serve':
      await cmdServe(args);
      break;
    case 'query':
      await cmdQuery(args);
      break;
    case 'demo':
      await cmdDemo(args);
      break;
    default:
      throw new Error(
        `未知命令：${String(cmd)}（可用：gen-corpus / gen-vector / import / serve / query / demo）`,
      );
  }
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
