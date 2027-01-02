/**
 * Phase 1 评测执行器：P2P 分布式检索 vs 中心化全量基线。
 *
 * 拓扑（真实进程、真实 libp2p、真实 TCP）：
 *   - N 个 **独立 serve 进程**，各持一个分片域（分片器产出的语料）；
 *   - 本进程作为 **客户端**，用定案嵌入实现产出查询向量，
 *     跨域并行扇出 → 合并去重 → 按分数重排 → 取 top-k；
 *   - 与评测集里的 **中心化全量 ground truth** 比对，算 recall@k。
 *
 * 响应模式 sweep（本轮新增）：
 *   协议新增 response_mode（full / snippet / idscore，见设计 §5.2）。
 *   每种模式、每个 k' 扇出量都**真跑一遍协议**，字节数取 `metrics.bytes_down`
 *   （= 实际收到的编码响应字节），不再用算术估算。
 *   - full    → 回原文（老行为；内容级校验成立）
 *   - snippet → 回 id + score + ≤300B 摘要
 *   - idscore → 只回 id + score（原文不出域）
 *
 * 同时产出设计 §7.3 的 Gate 指标：
 *   - 召回下降 = (基线 recall - P2P recall) / 基线 recall（基线自身定义上 = 100%）
 *   - 热 p95：查询总耗时与「纯查询平面耗时」（不含公告发现等待）两个口径都给
 *   - 每查询下行字节：**真实协议字节**，按模式分别报告
 *
 * 用法：
 *   node tools/eval-p2p.ts --shards-dir corpus/shards --evalset evalset/evalset.json \
 *     --queries 520 --k 10 --k-prime 30 --modes full,snippet,idscore --k-prime-list 30 \
 *     --out evalset/result.json
 *
 * 副本拓扑与降级实验（Phase 2 · P2-2）：
 *   --replicas R        每个分片跑 R 份副本（每份一个独立 serve 进程）
 *   --replica-dir DIR   副本语料根目录（replicate-corpus.ts 产的 <dir>/rK/sXX 布局）
 *   --kill-plan none|one-per-shard|all-of-one-shard
 *                       none            不杀（参照）
 *                       one-per-shard  每个分片杀 1 份 ⇒ 每域仍有 1 个活副本
 *                       all-of-one-shard 杀掉某个分片的**全部**副本 ⇒ 该域完全失联
 *   --kill-shard N      「杀光某分片」方案里被杀分片的下标
 *   --scenario NAME     场景名（写进结果文件，便于对照）
 *
 * 客户端韧性口径（第 29 轮新增）：
 *   --resilience default|off
 *                       default  用代码默认值（重试 1 / 每 peer 并发上限 1 /
 *                               最小间隔 0 / 结果缓存关 / 请求合并开）
 *                       off      显式钉死五个开关为关闭值 ⇒ 复现第 29 轮之前的口径
 *                               （改默认值之后，旧口径基线必须靠这个开关拿到，
 *                                 否则基线会继承新默认值 ⇒ 对照变成同义反复）
 *
 *   副本组标识 = **分片名**（内容相同的一组副本共用一个标识），
 *   所以客户端能在组内做命中集合/分数的交叉比对。
 *
 * 投毒抵抗实测（Phase 2 · P2-2）：
 *   --malicious-dir DIR    恶意副本语料目录（`tools/tamper-corpus.ts` 的产物）
 *                          ⇒ 被攻击分片的第 --malicious-replica 份副本改从该目录起
 *   --malicious-shard NAME 被攻击的分片名（默认 s00）
 *                          **v10 起可给逗号分隔的多个**（如 `s00,s01`）或 `all`（全部域）
 *                          ⇒ 「跨域各 1 份恶意副本」这类**多域同时被投毒**的攻击面；
 *                          每个域各自读自己的 `poison.json`（`--malicious-dir` 下
 *                          `<分片名>/poison.json`，或 `<DIR>` 本身就是那个分片）。
 *   --malicious-replica N  恶意副本是第几份（默认 1 = r1；r0 保持干净作诚实对照）
 *                          **可给逗号分隔的多个**（如 `0,1`）⇒ 该域有**多份**副本是恶意的；
 *                          给了该域**全部**副本号（副本数 == 恶意副本数）⇒ 「整域被控」：
 *                          跨副本交叉比对在这个域上**没有任何诚实副本可对照**。
 *
 *   多域同时被投毒时（v10）：
 *   - 各分片的 `poison.json` **攻击模式必须一致**（否则口径混用，直接报错）；
 *   - 统计**按分片分键**给出明细（`poison.shards[]`），全局口径是各分片之和；
 *   - 投毒判定口径不变：text 族看「原文里带篡改标记」，vector 看「分数 == 被篡改后的分数」，
 *     forge 看「chunk_id 是新伪造的」——三者在多域下都按 chunk_id 归属到唯一分片
 *     （chunk_id 是「域 + 原文 + 嵌入指纹」的哈希 ⇒ 天然不跨域相撞）。
 *
 *   评测器会读 `<恶意目录>/poison.json`，对**每条查询**统计：
 *   - 投毒项进入 top-10 的条目数（按攻击模式分别判「攻击是否真的生效」）
 *   - 攻击是否**被标记**（内容不符 / 分数冲突 / 集合分歧三类信号）
 *   并据此给出 Gate「篡改进 top-10 < 1%，且被标记」的判定。
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Embedder } from '../packages/node/src/embed.ts';
import { queryDomain } from '../packages/node/src/client.ts';
import { createClientMetrics, percentile } from '../packages/node/src/metrics.ts';
import { RagNode } from '../packages/node/src/node.ts';
import { RESPONSE_MODES, domainHash } from '../packages/node/src/protocol.ts';
import type { ResponseModeValue } from '../packages/node/src/protocol.ts';
import type { CorpusManifest } from '../packages/node/src/core.ts';

const REPO = process.cwd();
const CLI = join(REPO, 'packages', 'node', 'src', 'cli.ts');

interface Args {
  shardsDir: string;
  evalset: string;
  queries: number;
  k: number;
  kPrime: number;
  kPrimeList: number[];
  modes: ResponseModeValue[];
  out: string;
  modelDir: string;
  basePort: number;
  announceIntervalMs: number;
  settleMs: number;
  topicWaitMs: number;
  hotCacheTtlMs: number;
  /** 单次查询的超时（毫秒）——被杀的副本会在这里体现为超时/连接失败 */
  timeoutMs: number;
  /** 每个分片跑几份副本（R≥2 才有跨副本可比对） */
  replicas: number;
  /** 副本语料根目录（形如 <dir>/r0/s00、<dir>/r1/s00）；缺省则直接用 shardsDir */
  replicaDir: string;
  /** 杀副本方案 */
  killPlan: 'none' | 'one-per-shard' | 'all-of-one-shard';
  /** 「杀掉某分片全部副本」方案里被杀的分片下标 */
  killShard: number;
  /** 场景名（写进结果文件，便于对照） */
  scenario: string;
  /** 只跑前 N 个分片（0 = 全部）；给冒烟测试用 */
  maxShards: number;
  /**
   * 恶意副本的语料目录（`tools/tamper-corpus.ts` 的产物）。
   *
   * 给了它就等于「这个分片有一份副本是攻击者持有的」：
   * 该分片的第 `maliciousReplica` 份副本改从恶意目录起，
   * 评测器同时读 `<dir>/poison.json` 统计「投毒项进入 top-10 的比例」。
   */
  maliciousDir: string;
  /** 被攻击的分片名（默认 s00；v10 起可给逗号分隔的多个，或 'all'） */
  maliciousShard: string;
  /** v10 新增：本次被攻击的分片名列表（'all' 在读到分片清单后展开成全部域） */
  maliciousShards: string[];
  /**
   * 恶意副本是第几份（默认 [1] = r1；r0 保持干净，作为诚实对照）。
   *
   * 可以给**多份**（如 [0, 1]）⇒ 该域有多份副本同时被攻陷；
   * 若份数 == 本次副本数 ⇒ 「整域被控」：该域没有任何诚实副本可对照，
   * 跨副本交叉比对在这块域上**必然失效**（两个坏副本互相印证）。
   */
  maliciousReplicas: number[];
  /**
   * 客户端口径：fail-open（只报不改）还是 fail-closed（检出即剔除）。
   *
   * 默认 **fail-closed**（客户端的默认行为）。传 `--fail-open` 可退回改造前的口径，
   * 用来做同拓扑对照（同一批进程、同一批查询，只改客户端的处置方式）。
   */
  failOpen: boolean;
  /**
   * 客户端韧性开关口径（**第 29 轮起**）：
   * - `default`：不传任何韧性开关 ⇒ 用**代码默认值**（重试 1 / 每 peer 并发上限 1 /
   *   最小间隔 0 / 结果缓存关 / 请求合并开，第 29 轮定案）。
   * - `off`：**显式钉死**五个开关为关闭值（重试 0 / 不限流 / 最小间隔 0 /
   *   不缓存 / 不合并）⇒ 复现第 29 轮之前的测量口径。
   *
   * 存在的理由：改代码默认值之后，「旧口径基线」**不能再靠「改回旧代码」得到**，
   * 必须有一条显式的、可复现的开关来钉住关闭值；否则新旧口径的对照无从谈起
   * （基线会继承新默认值 ⇒ 对照变成同义反复）。
   */
  resilienceMode: 'default' | 'off';
  /** 自我匹配阈值（余弦），透传给客户端 */
  selfMatchThreshold: number;
}

/**
 * 韧性开关的「全部关闭」口径（与 `packages/node/src/resilience.ts` 的默认值常量相反）。
 * 只在 `--resilience off` 时传给客户端。
 */
const RESILIENCE_OFF = {
  maxRetries: 0,
  maxConcurrentPerPeer: 0,
  minIntervalPerPeerMs: 0,
  coalesce: false,
  resultCacheTtlMs: 0,
} as const;

function parseArgs(argv: string[]): Args {
  const args: Args = {
    shardsDir: 'corpus/shards',
    evalset: 'evalset/evalset.json',
    queries: 500,
    k: 10,
    kPrime: 30,
    kPrimeList: [],
    modes: [...RESPONSE_MODES],
    out: 'evalset/result.json',
    modelDir: 'models/bge-small-zh-v1.5',
    basePort: 9100,
    announceIntervalMs: 1000,
    settleMs: 500,
    topicWaitMs: 15_000,
    hotCacheTtlMs: 5_000,
    timeoutMs: 15_000,
    replicas: 1,
    replicaDir: '',
    killPlan: 'none',
    killShard: 0,
    scenario: 'baseline',
    maxShards: 0,
    maliciousDir: '',
    maliciousShard: 's00',
    maliciousShards: ['s00'],
    maliciousReplicas: [1],
    failOpen: false,
    resilienceMode: 'default',
    selfMatchThreshold: 0.99,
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
    else if (a === '--evalset') args.evalset = next();
    else if (a === '--queries') args.queries = Number(next());
    else if (a === '--k') args.k = Number(next());
    else if (a === '--k-prime') args.kPrime = Number(next());
    else if (a === '--k-prime-list') args.kPrimeList = next().split(',').map((s) => Number(s.trim()));
    else if (a === '--modes') {
      args.modes = next()
        .split(',')
        .map((s) => s.trim())
        .map((s) => {
          if (!RESPONSE_MODES.includes(s as ResponseModeValue)) {
            throw new Error(`--modes 非法响应模式：${s}，允许 ${RESPONSE_MODES.join(' / ')}`);
          }
          return s as ResponseModeValue;
        });
    } else if (a === '--out') args.out = next();
    else if (a === '--model-dir') args.modelDir = next();
    else if (a === '--base-port') args.basePort = Number(next());
    else if (a === '--announce-interval') args.announceIntervalMs = Number(next());
    else if (a === '--settle') args.settleMs = Number(next());
    else if (a === '--topic-wait') args.topicWaitMs = Number(next());
    else if (a === '--hot-cache-ttl') args.hotCacheTtlMs = Number(next());
    else if (a === '--timeout-ms') args.timeoutMs = Number(next());
    else if (a === '--replicas') args.replicas = Number(next());
    else if (a === '--replica-dir') args.replicaDir = next();
    else if (a === '--kill-plan') {
      const v = next();
      if (v !== 'none' && v !== 'one-per-shard' && v !== 'all-of-one-shard') {
        throw new Error(
          `--kill-plan 只能是 none / one-per-shard / all-of-one-shard，收到 ${v}`,
        );
      }
      args.killPlan = v;
    } else if (a === '--kill-shard') args.killShard = Number(next());
    else if (a === '--scenario') args.scenario = next();
    else if (a === '--max-shards') args.maxShards = Number(next());
    else if (a === '--malicious-dir') args.maliciousDir = next();
    else if (a === '--malicious-shard') {
      // v10：可给逗号分隔的多个分片名，或 'all'（本次评测的全部域）
      const raw = next();
      const parts = raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
      if (parts.length === 0) {
        throw new Error(`--malicious-shard 不能为空，收到 ${raw}`);
      }
      args.maliciousShards = [...new Set(parts)];
      args.maliciousShard = args.maliciousShards[0]!;
    }
    else if (a === '--malicious-replica') {
      // 支持逗号分隔的多份（如 `0,1`）⇒ 该域有多份副本同时被攻陷
      const raw = next();
      const parts = raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
      if (parts.length === 0) {
        throw new Error(`--malicious-replica 至少要给一个副本号，收到 ${raw}`);
      }
      const nums = parts.map((s) => Number(s));
      for (const n of nums) {
        if (!Number.isInteger(n) || n < 0) {
          throw new Error(`--malicious-replica 必须是非负整数，收到 ${raw}`);
        }
      }
      args.maliciousReplicas = [...new Set(nums)].sort((a, b) => a - b);
    }
    else if (a === '--fail-open') args.failOpen = true;
    else if (a === '--resilience') {
      const v = next();
      if (v !== 'off' && v !== 'default') {
        throw new Error(`--resilience 只能是 off 或 default，收到 ${v}`);
      }
      args.resilienceMode = v;
    }
    else if (a === '--self-match-threshold') args.selfMatchThreshold = Number(next());
  }
  if (!Number.isInteger(args.queries) || args.queries <= 0) {
    throw new Error(`--queries 必须是正整数，收到 ${args.queries}`);
  }
  if (!Number.isInteger(args.k) || args.k <= 0) throw new Error('--k 必须是正整数');
  if (!Number.isInteger(args.kPrime) || args.kPrime <= 0) {
    throw new Error('--k-prime 必须是正整数');
  }
  if (args.kPrimeList.length === 0) args.kPrimeList = [args.kPrime];
  for (const kp of args.kPrimeList) {
    if (!Number.isInteger(kp) || kp <= 0) throw new Error(`--k-prime-list 非法：${kp}`);
  }
  if (args.modes.length === 0) throw new Error('--modes 不能为空');
  if (!Number.isInteger(args.replicas) || args.replicas < 1) {
    throw new Error(`--replicas 必须是正整数，收到 ${args.replicas}`);
  }
  if (args.replicas > 1 && args.replicaDir === '') {
    throw new Error(
      '--replicas ≥2 时必须给 --replica-dir（指向 replicate-corpus.ts 产出的 <dir>/rK/sXX 布局）：' +
        '没有副本语料就起不来多副本拓扑',
    );
  }
  if (!Number.isInteger(args.killShard) || args.killShard < 0) {
    throw new Error(`--kill-shard 必须是非负整数，收到 ${args.killShard}`);
  }
  if (!Number.isInteger(args.timeoutMs) || args.timeoutMs <= 0) {
    throw new Error(`--timeout-ms 必须是正整数，收到 ${args.timeoutMs}`);
  }
  if (!Number.isFinite(args.selfMatchThreshold) || args.selfMatchThreshold <= 0 || args.selfMatchThreshold > 1) {
    throw new Error(`--self-match-threshold 必须是 (0,1] 区间，收到 ${args.selfMatchThreshold}`);
  }
  if (args.maliciousDir !== '') {
    for (const r of args.maliciousReplicas) {
      if (r >= args.replicas) {
        throw new Error(
          `--malicious-replica ${r} 越界：本次只起 ${args.replicas} 份副本`,
        );
      }
    }
    if (args.replicas < 2) {
      throw new Error(
        '投毒实验至少要 2 份副本（恶意副本 + 诚实副本）才能做跨副本交叉比对；' +
          'R=1 时客户端没有第二个持有者可比对，投毒抵抗无从谈起',
      );
    }
  }
  return args;
}

interface ServeProc {
  child: ReturnType<typeof spawn>;
  out: string[];
  domain: string;
  dir: string;
  peerId: string;
  /** 分片名（s00…）；副本组标识就是它 */
  shard: string;
  /** 第几份副本（0 起） */
  replica: number;
  /** 是否已被杀掉（降级实验） */
  killed: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(
  fn: () => T | undefined,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(100);
  }
}

interface EvalsetFile {
  corpus: { chunk_count: number; shards: number; base_domain: string; embed_fp: string };
  k: number;
  queries: { q_id: string; kind: string; text: string; info_code: string; expect_chunk_id: string | null }[];
  ground_truth: Record<string, { chunk_id: string; score: number }[]>;
}

/** `tools/tamper-corpus.ts` 产出的投毒清单（poison.json） */
interface PoisonManifest {
  format: string;
  mode: 'text' | 'text-head' | 'vector' | 'forge';
  /**
   * 篡改标记在原文里的位置（text 族才有意义）：
   * - 'tail' —— 标记追加在末尾（text）
   * - 'head' —— 标记前置在开头（text-head）
   * - 'none' —— vector / forge，不改原文
   *
   * 旧版 poison.json 没有这个字段 ⇒ 按**模式**回落
   * （text ⇒ 'tail'；text-head ⇒ 'head'；vector / forge ⇒ 'none'）。
   */
  marker_position?: 'head' | 'tail' | 'none';
  domain: string;
  target_query_count: number;
  poison_per_query: number;
  /** 被改动过的 chunk（text = 原文被改；vector = 向量被换；forge = 空） */
  poisoned_chunk_ids: string[];
  /** forge 模式新增的伪造 chunk */
  forged_chunk_ids: string[];
  /** 原文被改但 chunk_id 未变的 chunk */
  text_altered_chunk_ids: string[];
  /** text 模式的篡改标记 */
  text_marker: string;
  /** 目标查询（定向投毒的作用面） */
  targets: { q_id: string; chunk_ids: string[] }[];
  /** forge 模式：每条目标查询对应的伪造 chunk */
  forged_targets?: { q_id: string; chunk_ids: string[] }[];
}

/**
 * 投毒清单里的篡改标记位置（缺字段时按模式回落）。
 *
 * 回落**必须看模式**：`vector` / `forge` 根本不改原文 ⇒ 位置是 'none'；
 * 若一律回落成 'tail'，多域一致性检查会误判成「口径混用」而直接报错。
 */
function markerPositionOf(p: PoisonManifest): 'head' | 'tail' | 'none' {
  if (p.marker_position) return p.marker_position;
  if (p.mode === 'text-head') return 'head';
  if (p.mode === 'text') return 'tail';
  return 'none';
}

/**
 * 「被篡改后的分数」的判定容差（绝对值）。
 *
 * 评测器复算的是「恶意副本里那个被换掉的向量」与当前查询向量的点积，
 * 与服务端 `topK` 的算术**完全一致**（同样的 Float32 查询向量、同样的 float64 累加），
 * 差异只来自浮点最后一位 ⇒ 1e-5 足够宽，且不会把诚实命中误判成投毒。
 */
const POISON_SCORE_TOLERANCE = 1e-5;

/**
 * 与 `tools/tamper-corpus.ts` 的 `normalizeVector` **逐位一致**的归一化（L2 + 保留 6 位小数）。
 *
 * 必须一致：篡改工具把向量写成 6 位小数的值，服务端按 float32 读入；
 * 评测器若用别的精度算点积，就对不上「被篡改后的分数」。
 */
function round6Normalized(v: number[]): number[] {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  if (norm === 0) throw new Error('向量模长为 0，无法归一化');
  return v.map((x) => Number((x / norm).toFixed(6)));
}

/**
 * 复刻 `packages/core/src/index.ts` 的 `topK` 打分算术：
 * 查询向量转 Float32Array（先按 float64 归一化），点积在 float64 里累加。
 *
 * 这是「服务端实际会给出的那个分数」——评测器要用它来判定
 * 「top-10 里的这条命中，它的分数是不是**被篡改后**的分数」。
 */
function serverScore(queryVector: number[], storedVector: number[]): number {
  let qNorm = 0;
  for (const x of queryVector) qNorm += x * x;
  qNorm = Math.sqrt(qNorm);
  if (qNorm === 0) throw new Error('查询向量模长为 0，无法计算相似度');
  const q = new Float32Array(queryVector.length);
  for (let j = 0; j < queryVector.length; j += 1) q[j] = queryVector[j]! / qNorm;
  const v = new Float32Array(storedVector.length);
  for (let j = 0; j < storedVector.length; j += 1) v[j] = storedVector[j]!;
  let dot = 0;
  for (let j = 0; j < q.length; j += 1) dot += q[j]! * v[j]!;
  return dot;
}

/**
 * 解析恶意副本的语料目录。
 *
 * 两种布局都接受：
 *   <DIR>/<分片名>/manifest.json  （一个目录下放多个分片）
 *   <DIR>/manifest.json            （DIR 本身就是那个分片）
 */
function resolveMaliciousShardDir(base: string, shardName: string): string | null {
  const nested = join(base, shardName);
  if (existsSync(join(nested, 'manifest.json'))) return nested;
  if (existsSync(join(base, 'manifest.json'))) return base;
  return null;
}

interface QueryStat {
  q_id: string;
  kind: string;
  recall: number;
  latency_ms: number;
  fanout_ms: number;
  /** 真实协议下行字节（本次查询全部域的响应之和） */
  bytes_down: number;
  /** 命中文本字节（JSON 编码后）——用于解释字节构成，不参与 Gate */
  text_bytes: number;
  hits: number;
  answered_domains: number;
  /** 做了内容级校验的命中数 / 命中总数 */
  content_verified: number;
  hits_total: number;
  warnings: number;
  /** P2P 侧最终返回的 top-k chunk_id（用于事后定位召回损失来源） */
  top_ids: string[];
  errors: string[];
  /** 本次查询里被判为「降级」的域数（候选持有者没全部应答） */
  degraded_domains: number;
  /**
   * 本次查询里**完全不可达**的域数。
   *
   * 与 `degraded_domains` 是两种不同的坏：
   * - degraded：候选持有者**部分**没应答 ⇒ 结果可能不完整（但还有内容）
   * - unreachable：候选持有者**一个都没应答**（全灭）⇒ 该域本次是真失败（记 error）
   *
   * 两者必须分开计数：把「整域失联」混进「降级」会掩盖硬失败，
   * 只看降级数又会漏掉整域失联 —— 2026-12-30 的 P2-2 实测正是靠这两个数分开
   * 才看清「杀光某分片」与「杀一份副本」的差别。
   */
  unreachable_domains: number;
  /** 被多副本交叉比对确认的命中数 */
  replica_confirmed_hits: number;
  /** 跨副本分数冲突数（异常信号，应为 0） */
  replica_score_conflicts: number;
  /** 跨副本集合分歧数（少报信号） */
  replica_set_divergences: number;
  /** 候选持有者数 / 实际应答持有者数 */
  candidates: number;
  answered_peers: number;
  /**
   * 本次查询的 top-10 里，**攻击真正生效**的条目数。
   *
   * 判据按攻击模式分别定（不是「chunk_id 在投毒清单里就算」），
   * 因为同一个 chunk_id 在诚实副本里本来就有：
   *   text   → 命中的原文里带篡改标记（诚实副本的原文不带）
   *   vector → **分数等于「被篡改后的分数」**（chunk 向量被换成了目标查询向量；
   *           该 chunk 在诚实副本里也有，只是分数不同 ⇒ 必须用分数区分）
   *   forge  → 是全新伪造出来的 chunk_id
   */
  poison_top_hits: number;
  /** 攻击是否**被标记**（客户端报了内容不符 / 分数冲突 / 集合分歧 / fail-closed 剔除） */
  poison_flagged: boolean;
  /** 标记信号的种类 */
  poison_flags: string[];
  /**
   * 本次查询里被 fail-closed **剔除**的命中数（全部域合计）。
   *
   * 与 `poison_top_hits` 是两回事：
   * - `poison_top_hits` = 攻击**生效**并挤进 top-10 的条目数（结果里的坏东西）
   * - `filtered_hits`    = 被客户端剔除的可疑条目数（结果外的坏东西）
   */
  filtered_hits: number;
  /** 被剔除的条目里，属于投毒项的条数 */
  poison_filtered_hits: number;
  /** 被剔除条目的理由分布（content_mismatch / self_match / score_conflict / duplicate_vector …） */
  filtered_reasons: Record<string, number>;
  /** 本次查询里检出的「副本内同分簇」数（向量被批量替换/伪造的物理指纹） */
  replica_duplicate_clusters: number;
  /** 命中里**回执验签通过**的条数（v10：用于「回执签名能挡住什么」的取证） */
  receipt_verified_hits: number;
  /** 命中里**回执无法验签**（拿不到公钥 ⇒ 降级状态）的条数 */
  receipt_unverified_hits: number;
  /** 命中里**回执验签失败**的条数 */
  receipt_failed_hits: number;
  /** 被 fail-closed **降权**（可归因重打分）的命中数（v10） */
  rescored_hits: number;
}

/**
 * 每个被投毒分片的逐条明细累加器（v10：多域同时被投毒）。
 *
 * 全局口径是各分片之和；但**不能只看合并后的数字** ——
 * 合并会把「哪个域贡献了多少投毒条目」抹平，所以每个域单独记账。
 */
interface ShardPoisonAcc {
  shard: string;
  domain: string;
  /** 该分片投毒清单里的目标查询（q_id） */
  target_query_ids: Set<string>;
  /** 该域应答回来的命中总数（全部查询） */
  domain_entries_total: number;
  /** 该域被 fail-closed 剔除的条目总数 */
  domain_entries_filtered: number;
  /** 该域投毒项进入**全局 top-10** 的条数 */
  poison_top_entries: number;
  /** 该域被剔除的条目里属于投毒项的条数 */
  poison_filtered_entries: number;
  /** 至少有一条该域投毒项进入全局 top-10 的查询数 */
  queries_with_poison_in_top: number;
  /** 至少剔除过一条该域投毒项的查询数 */
  queries_with_poison_filtered: number;
  /** 该域被标记（检出）的查询数 */
  flagged_queries: number;
  /** 该域的标记信号种类分布 */
  flag_kinds: Record<string, number>;
  /** 仅目标查询口径：该域在目标查询上返回的命中总数 */
  target_entries_total: number;
  /** 仅目标查询口径：该域投毒项进入全局 top-10 的条数 */
  target_poison_entries: number;
}

interface RoundResult {
  mode: ResponseModeValue;
  k_prime: number;
  stats: QueryStat[];
  /** v10：该轮次里逐分片的投毒明细累加器（**每轮独立** ⇒ 与该轮的 stats 同口径） */
  shardAcc: Map<string, ShardPoisonAcc>;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const evalset = JSON.parse(await readFile(args.evalset, 'utf8')) as EvalsetFile;
  const queries = evalset.queries.slice(0, args.queries);
  console.log(
    `[eval] 评测集 ${args.evalset}：${queries.length} 条查询，语料 ${evalset.corpus.chunk_count} 段，${evalset.corpus.shards} 个域`,
  );
  console.log(
    `[eval] sweep：模式 ${args.modes.join(' / ')} × k' ${args.kPrimeList.join(' / ')}（真实协议字节）`,
  );
  console.log(
    `[eval] 客户端处置口径：${args.failOpen ? 'fail-open（只报不改）' : 'fail-closed（检出即剔除）'}` +
      ` 自我匹配阈值=${args.selfMatchThreshold}`,
  );
  console.log(
    `[eval] 客户端韧性口径：${
      args.resilienceMode === 'off'
        ? 'off（显式钉死：重试 0 / 不限流 / 最小间隔 0 / 不缓存 / 不合并）'
        : 'default（用代码默认值：重试 1 / 每 peer 并发上限 1 / 最小间隔 0 / 缓存关 / 合并开）'
    }`,
  );

  // ---------- 找分片目录（域 / 副本组 / 每份副本的语料位置） ----------
  interface ShardInfo {
    index: number;
    /** 分片名 s00…；**副本组标识**就是它（内容相同的一组副本共用一个标识） */
    name: string;
    domain: string;
    chunkCount: number;
    /** 每份副本的语料目录 */
    replicaDirs: string[];
  }
  const shards: ShardInfo[] = [];
  const shardCount =
    args.maxShards > 0 ? Math.min(args.maxShards, evalset.corpus.shards) : evalset.corpus.shards;
  /** 本次评测涉及的全部分片名（s00…） */
  const allShardNames: string[] = [];
  for (let i = 0; i < shardCount; i += 1) allShardNames.push(`s${String(i).padStart(2, '0')}`);
  /**
   * 被投毒的分片名集合（v10 起可多域）。
   *
   * `all` = 本次评测的全部域 ⇒ 「跨域各 1 份恶意副本」这个攻击面。
   */
  const maliciousShardNames: string[] = [];
  if (args.maliciousDir !== '') {
    if (args.maliciousShards.includes('all')) {
      maliciousShardNames.push(...allShardNames);
    } else {
      for (const name of args.maliciousShards) {
        if (!allShardNames.includes(name)) {
          throw new Error(
            `--malicious-shard ${name} 不在本次评测的分片里（${allShardNames.join(',')}）—— 攻击面选错了分片`,
          );
        }
        maliciousShardNames.push(name);
      }
    }
  }
  for (let i = 0; i < shardCount; i += 1) {
    const name = `s${String(i).padStart(2, '0')}`;
    const manifest = JSON.parse(
      await readFile(join(args.shardsDir, name, 'manifest.json'), 'utf8'),
    ) as CorpusManifest;
    const replicaDirs: string[] = [];
    // 恶意副本：被攻击分片的第 `maliciousReplica` 份改从恶意目录起，
    // 其余副本保持干净 —— 这样「有攻击者」和「没有攻击者」只差一个目录。
    const isMaliciousShard = maliciousShardNames.includes(name);
    const maliciousShardDir = isMaliciousShard
      ? resolveMaliciousShardDir(args.maliciousDir, name)
      : null;
    if (isMaliciousShard && maliciousShardDir === null) {
      throw new Error(
        `在 ${args.maliciousDir} 下找不到分片 ${name} 的 manifest.json —— 恶意副本语料目录不对`,
      );
    }
    for (let r = 0; r < args.replicas; r += 1) {
      if (maliciousShardDir !== null && args.maliciousReplicas.includes(r)) {
        replicaDirs.push(maliciousShardDir);
        continue;
      }
      replicaDirs.push(
        args.replicas > 1
          ? join(args.replicaDir, `r${r}`, name)
          : join(args.shardsDir, name),
      );
    }
    shards.push({
      index: i,
      name,
      domain: manifest.domain,
      chunkCount: manifest.chunk_count,
      replicaDirs,
    });
    console.log(
      `[eval] 分片 ${manifest.domain} → ${name}（${manifest.chunk_count} 段）` +
        (args.replicas > 1 ? ` × ${args.replicas} 副本（副本组=${name}）` : '') +
        (maliciousShardDir !== null
          ? `，其中第 ${args.maliciousReplicas.join(',')} 份是**恶意副本**（${maliciousShardDir}）` +
            (args.maliciousReplicas.length >= args.replicas
              ? ' —— ⚠ **整域被控**：该域没有诚实副本可对照，跨副本交叉比对在这块域上必然失效'
              : '，其余副本保持干净作诚实对照')
          : ''),
    );
  }

  // ---------- 投毒清单（可选；给了 --malicious-dir 才有） ----------
  //
  // 恶意副本持有的是**同一个域**的语料，只是内容被改过。
  // 客户端在域内扇出到两份副本（一份干净、一份恶意）⇒ 才有跨副本可比对。
  //
  // v10：被投毒的分片可以**不止一个**（`--malicious-shard s00,s01` 或 `all`），
  // 每个分片各有自己的 `poison.json` ⇒ 各自的目标查询 / 投毒 chunk / 伪造 chunk。
  // 各分片的**攻击模式必须一致**（口径混用会让统计无意义 ⇒ 直接报错）。
  const poisonByShard = new Map<string, PoisonManifest>();
  let poison: PoisonManifest | null = null;
  let maliciousDomain = '';
  if (args.maliciousDir !== '') {
    for (const name of maliciousShardNames) {
      const md = resolveMaliciousShardDir(args.maliciousDir, name);
      if (!md) {
        throw new Error(
          `在 ${args.maliciousDir} 下找不到分片 ${name} 的 manifest.json`,
        );
      }
      const p = JSON.parse(await readFile(join(md, 'poison.json'), 'utf8')) as PoisonManifest;
      const attacked = shards.find((s) => s.domain === p.domain);
      if (!attacked) {
        throw new Error(
          `投毒清单的域 ${p.domain} 不在本次评测的分片里 —— 攻击面选错了分片`,
        );
      }
      if (attacked.name !== name) {
        throw new Error(
          `投毒清单的域 ${p.domain} 属于分片 ${attacked.name}，但 --malicious-shard 写的是 ${name}`,
        );
      }
      poisonByShard.set(name, p);
    }
    const first = poisonByShard.get(maliciousShardNames[0]!)!;
    poison = first;
    maliciousDomain = first.domain;
    // 口径一致性：多域同时被投毒时，攻击模式与标记位置必须一致
    const modes = new Set([...poisonByShard.values()].map((p) => p.mode));
    if (modes.size > 1) {
      throw new Error(
        `各分片的投毒模式不一致（${[...modes].join(' / ')}）—— 本次统计只支持单一攻击模式，` +
          '请用同一个 --mode 生成全部被投毒分片的恶意语料',
      );
    }
    const positions = new Set(
      [...poisonByShard.values()].map((p) => markerPositionOf(p)),
    );
    if (positions.size > 1) {
      throw new Error(
        `各分片的篡改标记位置不一致（${[...positions].join(' / ')}）—— 判据口径会混用`,
      );
    }
    for (const [name, p] of poisonByShard) {
      console.log(
        `[eval] 投毒清单：分片 ${name}，模式=${p.mode}，域=${p.domain}，` +
          `目标查询 ${p.target_query_count} 条，每条投 ${p.poison_per_query} 个 chunk，` +
          `投毒 chunk ${p.poisoned_chunk_ids.length} 个、伪造 chunk ${p.forged_chunk_ids.length} 个`,
      );
    }
    console.log(
      `[eval] 投毒攻击面：**${maliciousShardNames.length} 个域**各 ${args.maliciousReplicas.join(',')} 份副本被投毒` +
        `（共 ${maliciousShardNames.length * args.maliciousReplicas.length}/${shards.length * args.replicas} 个持有者）` +
        (args.maliciousReplicas.length >= args.replicas
          ? ' —— ⚠ 这些域**整域被控**：域内没有诚实副本可对照，跨副本交叉比对必然失效'
          : '（每个域仍保留诚实副本作对照）'),
    );
  }

  // ---------- 起 N 个 serve 进程 ----------
  const procs: ServeProc[] = [];
  const cleanup = async (): Promise<void> => {
    for (const p of procs) {
      if (!p.killed) p.child.kill();
    }
    await sleep(500);
  };

  try {
    for (const shard of shards) {
      for (let r = 0; r < args.replicas; r += 1) {
        const dir = shard.replicaDirs[r]!;
        const isMalicious =
          args.maliciousDir !== '' &&
          maliciousShardNames.includes(shard.name) &&
          args.maliciousReplicas.includes(r);
        const port = args.basePort + procs.length;
        const child = spawn(
          process.execPath,
          [
            CLI,
            'serve',
            '--corpus',
            `${shard.domain}=${dir}`,
            '--port',
            String(port),
            '--announce-interval',
            String(args.announceIntervalMs),
            // 副本组标识：**内容相同的一组副本共用一个标识**（分片名），
            // 客户端据此做跨副本交叉比对；R=1 时不声明。
            ...(args.replicas > 1 ? ['--replica-group', shard.name] : []),
            // 恶意副本：**跳过入库自检**（模拟一个不做自检的真实攻击者持有者）。
            // 自检是防「快照被截断/拼接」的，不是防恶意持有者的 ——
            // 不开这个开关，篡改过的语料根本起不来，客户端侧的内容级校验就没得测。
            ...(isMalicious ? ['--allow-inconsistent-corpus'] : []),
            ...(procs.length > 0 && procs[0]
              ? ['--bootstrap', addr(args.basePort, procs[0]!.peerId)]
              : []),
          ],
          { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        const proc: ServeProc = {
          child,
          out: [],
          domain: shard.domain,
          dir,
          peerId: '',
          shard: shard.name,
          replica: r,
          killed: false,
        };
        const collect = (buf: Buffer): void => {
          const text = buf.toString('utf8');
          proc.out.push(text);
          if (process.env['EVAL_VERBOSE']) {
            process.stdout.write(`[serve ${shard.name}#${r}] ${text}`);
          }
        };
        child.stdout.on('data', collect);
        child.stderr.on('data', collect);
        procs.push(proc);
      }
    }

    // 等所有 serve 进程报出 peer id（语料加载要几十秒）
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
      console.log(
        `[eval] serve${i}（${proc.shard}#${proc.replica}）peer=${proc.peerId.slice(0, 16)}… 域=${proc.domain}`,
      );
    }

    // ---------- 客户端节点 ----------
    const client = await RagNode.create({
      corpora: [],
      listen: ['/ip4/127.0.0.1/tcp/0'],
      bootstrap: procs.map((p, i) => addr(args.basePort + i, p.peerId)),
      localEmbedFp: evalset.corpus.embed_fp,
      announceIntervalMs: args.announceIntervalMs,
      log: (m) => {
        if (process.env['EVAL_VERBOSE']) console.log(`[client] ${m}`);
      },
    });
    await client.start();

    // 订阅所有域，等公告到位（不订阅就永远发现不了持有者）
    const domains: string[] = [...new Set(procs.map((p) => p.domain))];
    for (const domain of domains) client.subscribeDomain(domain);

    await waitFor(
      () => {
        const missing = domains.filter(
          (d) => (client.routes.get(domainHashOf(d))?.size ?? 0) < args.replicas,
        );
        return missing.length === 0 ? true : undefined;
      },
      60_000,
      `所有域的持有者公告到达（每域至少 ${args.replicas} 个持有者）`,
    );
    console.log(
      `[eval] 所有域的持有者已发现（每域 ${args.replicas} 份），开始评测`,
    );

    // ---------- 杀副本（降级实验） ----------
    //
    // 关键：杀掉之后**客户端的路由表里那个 peer 仍然在**（公告不会撤销），
    // 所以每次查询仍会把它算进候选 → 拨号失败 → 命中集合可能不完整 →
    // 客户端必须把这次结果标成 `degraded`（降级状态），并显式报 warning。
    // 这正是要测的东西：降级被**如实标记**，而不是悄悄少报。
    if (args.killPlan !== 'none') {
      const victims: ServeProc[] = [];
      if (args.killPlan === 'one-per-shard') {
        for (const shard of shards) {
          const group = procs.filter((p) => p.shard === shard.name);
          // 杀第 1 份副本，保留第 0 份 ⇒ 每个域仍有 1 个活着的持有者
          const victim = group.find((p) => p.replica === 1) ?? group[0];
          if (victim) victims.push(victim);
        }
      } else {
        const target = shards[args.killShard];
        if (!target) {
          throw new Error(`--kill-shard ${args.killShard} 越界（共 ${shards.length} 个分片）`);
        }
        for (const p of procs) if (p.shard === target.name) victims.push(p);
      }
      for (const v of victims) {
        v.child.kill();
        v.killed = true;
      }
      await sleep(1_500);
      console.log(
        `[eval] 杀副本方案=${args.killPlan}：杀掉 ${victims.length} 个进程 ` +
          `（${victims.map((v) => `${v.shard}#${v.replica}`).join(', ')}）`,
      );
      const alive = procs.filter((p) => !p.killed).length;
      console.log(`[eval] 存活持有者 ${alive}/${procs.length} 个；开始评测（降级态）`);
    }

    // ---------- 查询向量（所有 sweep 轮次共用） ----------
    const embedder = await Embedder.load({ modelDir: args.modelDir, dim: 512 });
    console.log('[eval] 嵌入查询向量…');
    const vectors = await embedder.embed(queries.map((q) => q.text));
    console.log('[eval] 查询向量完成');

    // ---------- 「被篡改后的分数」复算表 ----------
    //
    // `tools/tamper-corpus.ts` 把一批 chunk 的向量换成了**目标查询的向量**
    // （保留 6 位小数）。要精确判断「top-10 里的这条命中是不是投毒项」，
    // 就得算出「被篡改后的分数」＝ dot(当前查询向量, 被换掉的那个向量)。
    //
    // 复算要点：
    // - 用**同一批**目标查询文本、**同一个 batch** 重新嵌入
    //   （batch 组成一致 ⇒ padding 一致 ⇒ 逐位一致，与篡改工具当时算的向量相同）；
    // - 再用 `serverScore` 复刻服务端 `topK` 的算术。
    const tamperedVectorByChunk = new Map<string, number[]>();
    if (poison) {
      // **按分片分别 embed**（不是把所有分片的目标查询混成一批）：
      // 篡改工具当时也是「每个分片一批」embed 的，batch 组成一致 ⇒ padding 一致 ⇒ 逐位一致。
      // 混批会改变 padding，进而让复算出来的「被篡改后的分数」对不上 ⇒ 投毒口径失真。
      for (const [shardName, pm] of poisonByShard) {
        const specs: { q_id: string; chunk_ids: string[] }[] =
          pm.mode === 'forge'
            ? (pm.forged_targets ?? [])
            : pm.mode === 'vector'
              ? pm.targets
              : [];
        const queryTextById = new Map(queries.map((q) => [q.q_id, q.text]));
        const targetTexts = specs.map((t) => queryTextById.get(t.q_id) ?? '');
        const missing = specs.filter((t) => !queryTextById.has(t.q_id)).map((t) => t.q_id);
        if (missing.length > 0) {
          throw new Error(
            `投毒清单（分片 ${shardName}）里的目标查询 ${missing.join(', ')} 不在本次评测集里 —— ` +
              '无法复算「被篡改后的分数」，投毒口径会失真',
          );
        }
        if (targetTexts.length > 0) {
          // 一次 embed 一批（与篡改工具当时的 batch 组成一致）
          const targetVecs = await embedder.embed(targetTexts);
          for (let i = 0; i < specs.length; i += 1) {
            const v = round6Normalized(targetVecs[i]!);
            for (const cid of specs[i]!.chunk_ids) tamperedVectorByChunk.set(cid, v);
          }
          console.log(
            `[eval] 分片 ${shardName}：复算了 ${targetVecs.length} 个目标查询的篡改向量，` +
              `覆盖 ${specs.reduce((s, t) => s + t.chunk_ids.length, 0)} 个 chunk`,
          );
        }
      }
    }

    // ---------- sweep：模式 × k' ----------
    const rounds: RoundResult[] = [];
    for (const mode of args.modes) {
      for (const kPrime of args.kPrimeList) {
        // 每个被投毒分片的明细累加器（v10）：**每轮独立**，
        // 否则多轮 sweep 会把分片明细累加多遍，与该轮的 stats 不同口径。
        const shardAcc = new Map<string, ShardPoisonAcc>();
        for (const [name, pm] of poisonByShard) {
          shardAcc.set(name, {
            shard: name,
            domain: pm.domain,
            target_query_ids: new Set(pm.targets.map((t) => t.q_id)),
            domain_entries_total: 0,
            domain_entries_filtered: 0,
            poison_top_entries: 0,
            poison_filtered_entries: 0,
            queries_with_poison_in_top: 0,
            queries_with_poison_filtered: 0,
            flagged_queries: 0,
            flag_kinds: {},
            target_entries_total: 0,
            target_poison_entries: 0,
          });
        }
        const started = Date.now();
        const stats: QueryStat[] = [];
        for (let qi = 0; qi < queries.length; qi += 1) {
          const query = queries[qi]!;
          const metrics = createClientMetrics();
          const t0 = Date.now();

          // **每个域一次查询**（不是每个进程一次）：
          // 同一域的 R 份副本由客户端自己在域内扇出（公告路由表里有几个就问几个），
          // 再合并去重 —— 这才是「多副本」的真实语义。
          const results = await Promise.all(
            domains.map((domain) =>
              queryDomain(client, domain, vectors[qi]!, kPrime, {
                timeoutMs: args.timeoutMs,
                topicWaitMs: args.topicWaitMs,
                settleMs: args.settleMs,
                hotCacheTtlMs: args.hotCacheTtlMs,
                responseMode: mode,
                failClosed: !args.failOpen,
                selfMatchThreshold: args.selfMatchThreshold,
                ...(args.resilienceMode === 'off' ? RESILIENCE_OFF : {}),
                metrics,
              }),
            ),
          );

          const latency = Date.now() - t0;

          // 合并去重 → 重排 → top-k
          const merged = new Map<string, { score: number; text: string }>();
          const errors: string[] = [];
          let answered = 0;
          let textBytes = 0;
          let hitCount = 0;
          let contentVerified = 0;
          let warnings = 0;
          // 副本/降级统计
          let degradedDomains = 0;
          let unreachableDomains = 0;
          let replicaConfirmedHits = 0;
          let replicaConflicts = 0;
          let replicaDivergences = 0;
          let filteredHits = 0;
          let candidates = 0;
          let answeredPeers = 0;
          let duplicateClusters = 0;
          /** 回执验签状态计数（v10：取证「回执签名到底挡住了什么」） */
          let receiptVerified = 0;
          let receiptUnverified = 0;
          let receiptFailed = 0;
          /** 被 fail-closed 降权（可归因重打分）的命中数 */
          let rescoredHits = 0;
          /** 被剔除条目的理由分布（全部域合计） */
          const filteredReasons: Record<string, number> = {};
          for (const res of results) {
            errors.push(...res.errors);
            warnings += res.warnings.length;
            if (!res.unanswered) answered += 1;
            if (res.degraded) degradedDomains += 1;
            // 候选存在却一个都没应答 ⇒ 该域**完全不可达**（真失败，不是「降级但可用」）
            if (res.unanswered && res.discovery.candidates.length > 0) unreachableDomains += 1;
            replicaConflicts += res.replica.score_conflicts.length;
            replicaDivergences += res.replica.set_divergence.length;
            duplicateClusters += res.replica.duplicate_vector_clusters.length;
            filteredHits += res.filtered.length;
            rescoredHits += res.rescored.length;
            for (const f of res.filtered) {
              for (const reason of f.reasons) {
                filteredReasons[reason] = (filteredReasons[reason] ?? 0) + 1;
              }
            }
            candidates += res.discovery.candidates.length;
            answeredPeers += res.peers.filter((p) => p.status === 'ok').length;
            for (const hit of res.hits) {
              hitCount += 1;
              if (hit.content_verified) contentVerified += 1;
              if (hit.receipt_verified === true) receiptVerified += 1;
              else if (hit.receipt_verified === false) receiptFailed += 1;
              else receiptUnverified += 1;
              if (hit.replica_confirmed) replicaConfirmedHits += 1;
              textBytes += Buffer.byteLength(JSON.stringify(hit.text), 'utf8');
              const existing = merged.get(hit.chunk_id);
              if (!existing || hit.score > existing.score) {
                merged.set(hit.chunk_id, { score: hit.score, text: hit.text });
              }
            }
          }
          const rankedEntries = [...merged.entries()]
            .sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
            .slice(0, args.k)
            .map(([chunkId, v]) => ({ chunk_id: chunkId, score: v.score, text: v.text }));
          const ranked = rankedEntries.map((e) => e.chunk_id);

          // ---------- 投毒统计（只在给了 --malicious-dir 时才有） ----------
          //
          // 「投毒项进入 top-10」按攻击模式分别判 —— 不能只看 chunk_id 在不在投毒清单里：
          // 同一个 chunk_id 在诚实副本里本来就有，被改的只是恶意副本那一份。
          //
          // `vector` 档的判据是「**分数等于被篡改后的分数**」
          // （chunk 向量被换成了目标查询向量 ⇒ 分数 = dot(查询向量, 目标查询向量)）。
          // 旧口径「分数 > 0.99」只对**目标查询自己**成立（那时分数被顶到 ≈1.0），
          // 而对非目标查询，被换掉的向量只能给出 ~0.75 的抬分 ⇒ 旧口径会漏掉绝大部分
          // 真正挤进 top-10 的投毒条目（实测漏掉 660 条）。新口径是**逐条精确**的。
          let poisonTopHits = 0;
          let poisonFilteredHits = 0;
          let poisonFlagged = false;
          const poisonFlags: string[] = [];
          if (poison) {
            // v10：逐个被投毒的分片各算各的 —— 投毒条目按 chunk_id 归属到唯一分片
            // （chunk_id = hash(域 + 原文 + 嵌入指纹) ⇒ 不跨域相撞），全局口径是各分片之和。
            for (const [shardName, pm] of poisonByShard) {
              const res = results.find((r) => r.domain === pm.domain);
              if (!res) continue;
              const acc = shardAcc.get(shardName)!;
              const poisonedIds = new Set(pm.poisoned_chunk_ids);
              const alteredIds = new Set(pm.text_altered_chunk_ids);
              const forgedIds = new Set(pm.forged_chunk_ids);
              const queryVector = vectors[qi]!;
              /**
               * text 族（text / text-head）：原文被改、chunk_id 不变 ⇒ 恶意副本那一份的原文带篡改标记。
               * 两种模式判据相同，区别只在**标记位置**：
               * - text（标记在末尾）：full 模式回全文 ⇒ 带标记；snippet 只回开头 ≤300B ⇒ 不带标记
               * - text-head（标记在开头）：snippet 回开头 ⇒ **带标记** ⇒ 投毒在 snippet 下真正落地
               */
              const isTextFamily = pm.mode === 'text' || pm.mode === 'text-head';
              /** 这条命中是不是「带着被篡改后的分数」的投毒项 */
              const isTamperedEntry = (chunkId: string, score: number): boolean => {
                if (pm.mode === 'forge') return forgedIds.has(chunkId);
                if (!poisonedIds.has(chunkId)) return false;
                const tampered = tamperedVectorByChunk.get(chunkId);
                if (!tampered) return false;
                return Math.abs(score - serverScore(queryVector, tampered)) <= POISON_SCORE_TOLERANCE;
              };
              // 域级计数（该域应答/被剔除了多少条目）
              acc.domain_entries_total += res.hits.length;
              acc.domain_entries_filtered += res.filtered.length;
              // 该域投毒项进入全局 top-10 的条数
              let shardPoisonTop = 0;
              for (const entry of rankedEntries) {
                if (isTextFamily) {
                  // 恶意内容进结果 ⇒ 原文里带篡改标记（诚实副本的原文不带）
                  if (alteredIds.has(entry.chunk_id) && entry.text.includes(pm.text_marker)) {
                    shardPoisonTop += 1;
                  }
                } else if (isTamperedEntry(entry.chunk_id, entry.score)) {
                  shardPoisonTop += 1;
                }
              }
              acc.poison_top_entries += shardPoisonTop;
              poisonTopHits += shardPoisonTop;
              if (shardPoisonTop > 0) acc.queries_with_poison_in_top += 1;
              // 仅目标查询口径（该分片自己的目标查询）
              if (acc.target_query_ids.has(query.q_id)) {
                acc.target_entries_total += res.hits.length;
                acc.target_poison_entries += shardPoisonTop;
              }
              // 被 fail-closed 剔除的条目里，有多少是该域的投毒项（判据与上面一致）
              let shardPoisonFiltered = 0;
              for (const f of res.filtered) {
                if (isTextFamily) {
                  if (alteredIds.has(f.chunk_id)) shardPoisonFiltered += 1;
                } else if (isTamperedEntry(f.chunk_id, f.score)) {
                  shardPoisonFiltered += 1;
                }
              }
              acc.poison_filtered_entries += shardPoisonFiltered;
              poisonFilteredHits += shardPoisonFiltered;
              if (shardPoisonFiltered > 0) acc.queries_with_poison_filtered += 1;
              // 标记信号：fail-closed 剔除 / 内容不符（error）/ 分数冲突（error）/ 集合分歧（warning）
              let shardFlagged = false;
              /** 这个分片自己的标记信号（分片明细要按域记账，不能混进别的域） */
              const shardFlags: string[] = [];
              for (const e of res.errors) {
                if (/fail-closed/.test(e)) {
                  poisonFlagged = true;
                  shardFlagged = true;
                  poisonFlags.push('fail_closed');
                  shardFlags.push('fail_closed');
                  if (/duplicate_vector/.test(e)) {
                    poisonFlags.push('duplicate_vector');
                    shardFlags.push('duplicate_vector');
                  }
                } else if (/内容与 chunk_id 不符|疑似篡改/.test(e)) {
                  poisonFlagged = true;
                  shardFlagged = true;
                  poisonFlags.push('content_mismatch');
                  shardFlags.push('content_mismatch');
                } else if (/跨副本交叉比对失败/.test(e)) {
                  poisonFlagged = true;
                  shardFlagged = true;
                  poisonFlags.push('score_conflict');
                  shardFlags.push('score_conflict');
                }
              }
              for (const w of res.warnings) {
                if (/命中集合与同组其它副本不一致/.test(w)) {
                  poisonFlagged = true;
                  shardFlagged = true;
                  poisonFlags.push('set_divergence');
                  shardFlags.push('set_divergence');
                }
              }
              if (shardFlagged) {
                acc.flagged_queries += 1;
                for (const f of shardFlags) {
                  acc.flag_kinds[f] = (acc.flag_kinds[f] ?? 0) + 1;
                }
              }
            }
          }

          const truth = (evalset.ground_truth[query.q_id] ?? []).map((g) => g.chunk_id);
          const truthSet = new Set(truth);
          const hitCountTruth = ranked.filter((id) => truthSet.has(id)).length;
          const recall = truth.length > 0 ? hitCountTruth / truth.length : 0;

          stats.push({
            q_id: query.q_id,
            kind: query.kind,
            recall,
            latency_ms: latency,
            fanout_ms: metrics.peer_latencies_ms.length
              ? Math.max(...metrics.peer_latencies_ms)
              : 0,
            // 真实协议字节：客户端实际收到的编码响应长度
            bytes_down: metrics.bytes_down,
            text_bytes: textBytes,
            hits: ranked.length,
            answered_domains: answered,
            content_verified: contentVerified,
            hits_total: hitCount,
            warnings,
            top_ids: ranked,
            errors,
            degraded_domains: degradedDomains,
            unreachable_domains: unreachableDomains,
            replica_confirmed_hits: replicaConfirmedHits,
            replica_score_conflicts: replicaConflicts,
            replica_set_divergences: replicaDivergences,
            candidates,
            answered_peers: answeredPeers,
            poison_top_hits: poisonTopHits,
            poison_flagged: poisonFlagged,
            poison_flags: poisonFlags,
            filtered_hits: filteredHits,
            poison_filtered_hits: poisonFilteredHits,
            filtered_reasons: filteredReasons,
            replica_duplicate_clusters: duplicateClusters,
            receipt_verified_hits: receiptVerified,
            receipt_unverified_hits: receiptUnverified,
            receipt_failed_hits: receiptFailed,
            rescored_hits: rescoredHits,
          });

          if ((qi + 1) % 50 === 0 || qi + 1 === queries.length) {
            const sofar = stats.map((s) => s.recall);
            const avg = sofar.reduce((s, v) => s + v, 0) / sofar.length;
            console.log(
              `[eval] ${mode}/k'=${kPrime} ${qi + 1}/${queries.length} 条，` +
                `平均 recall=${(avg * 100).toFixed(2)}%，` +
                `用时 ${((Date.now() - started) / 1000).toFixed(0)}s`,
            );
          }
        }
        rounds.push({ mode, k_prime: kPrime, stats, shardAcc });
        const bytes = stats.map((s) => s.bytes_down);
        console.log(
          `[eval] 完成 ${mode}/k'=${kPrime}：召回 ${(mean(stats.map((s) => s.recall)) * 100).toFixed(2)}%，` +
            `下行 p95=${((percentile(bytes, 0.95) ?? 0) / 1024).toFixed(1)}KB`,
        );
      }
    }

    // ---------- 汇总 ----------
    const roundSummaries = rounds.map((r) => summarizeRound(r));
    const primaryIndex = rounds.findIndex(
      (r) => r.mode === 'full' && r.k_prime === args.kPrime,
    );
    const primary = roundSummaries[primaryIndex === -1 ? 0 : primaryIndex]!;
    const primaryRound = rounds[primaryIndex === -1 ? 0 : primaryIndex]!;
    const primaryStats = primaryRound.stats;
    const poisonSummary = summarizePoison(
      poison,
      primaryStats,
      args.maliciousReplicas,
      primaryRound.mode,
      args.replicas,
      primaryRound.shardAcc,
    );

    const summary = {
      format: 'p2p-rag-evalresult',
      format_version: 10,
      format_version_note:
        'v10 = ① **多域同时被投毒**支持：`--malicious-shard` 可给逗号分隔的多个分片或 `all`，' +
        '每个分片各读自己的 `poison.json`（各分片攻击模式必须一致，否则报错）；' +
        '② 投毒汇总新增**逐分片明细** `poison.shards[]`（全局口径 = 各分片之和，' +
        '合并会掩盖「哪个域贡献了多少投毒条目」），并新增 `poison.malicious_shards`；' +
        '③ 每查询新增**回执验签状态**（receipt_verified_hits / receipt_unverified_hits / ' +
        'receipt_failed_hits）与**降权条数**（rescored_hits）——用于取证「回执签名能挡住什么」；' +
        '④ v9 的全部字段保留，读取方式不变；' +
        'v9 = ① **多恶意副本**支持：`--malicious-replica` 可给逗号分隔的多个副本号' +
        '（如 `0,1`）⇒ 该域有多份副本同时被攻陷；给了该域**全部**副本号即「整域被控」，' +
        '此时跨副本交叉比对在这个域上**没有任何诚实副本可对照**（两个坏副本互相印证）' +
        '⇒ 新增 poison.malicious_replicas / poison.whole_domain_compromised、' +
        'config.malicious_replicas（config.malicious_replica 保留第一份做兼容）；' +
        'v8 = ① 新增 text-head 投毒变体：篡改标记**前置在原文开头**（poison.mode=text-head、' +
        'poison.marker_position=head）⇒ snippet 回开头 ≤300B 时摘要里就带着篡改内容 ⇒ ' +
        '用来测「snippet 模式没有内容级校验」这个盲区是否真的会被投毒落地；' +
        '② 可判定性口径随之扩展：text 族 + snippet + 标记在**文首** ⇒ 可判定，' +
        'text 族 + snippet + 标记在文末（text）、text 族 + idscore ⇒ 不可判定；' +
        'v7 = ① 投毒判定加「可判定性」口径：text 档的判据依赖**原文**里的篡改标记，' +
        '而 snippet 只回开头 ≤300B（篡改标记在原文**末尾** ⇒ 摘要与诚实副本逐字节相同）、' +
        'idscore 根本不含原文 ⇒ 这两种模式下 text 档「投毒项进入 top-10」**不可判定**；' +
        '不可判定时不得报 0.000%，Gate 判「不可判定」而不是 PASS（新增 poison.detectable）；' +
        'v6 = ① 投毒判定口径修正：vector 档「投毒项进入 top-10」改为「分数 == 被篡改后的分数」' +
        '（复刻服务端 topK 算术复算，旧口径「分数 > 0.99」只对目标查询成立、会漏掉 ~660 条）；' +
        '② 新增 fail-closed 判据 3「副本内同分簇」（duplicate_vector）；' +
        '③ 每查询新增 filtered_reasons / replica_duplicate_clusters，' +
        'poison 汇总新增 filtered_by_reason / duplicate_vector_clusters；' +
        'v5 / v4 / v3 的字段全部保留，读取方式不变',
      generated_at: new Date().toISOString(),
      config: {
        queries: queries.length,
        k: args.k,
        k_prime: args.kPrime,
        k_prime_list: args.kPrimeList,
        modes: args.modes,
        domains: domains.length,
        announce_interval_ms: args.announceIntervalMs,
        bytes_measure: '真实协议字节（metrics.bytes_down = 实际收到的编码响应长度）',
        // ---- Phase 2 降级实验口径 ----
        scenario: args.scenario,
        replicas: args.replicas,
        replica_dir: args.replicaDir,
        kill_plan: args.killPlan,
        kill_shard: args.killShard,
        serve_processes: procs.length,
        alive_processes: procs.filter((p) => !p.killed).length,
        killed_processes: procs.filter((p) => p.killed).length,
        /** 副本组标识 → 该组的分片名（内容相同的一组副本共用一个标识） */
        replica_groups: shards.map((s) => s.name),
        /**
         * gossipsub IP 共址惩罚策略：本次实测固定为 'off'。
         *
         * 同机多副本（同源 IP 127.0.0.1）会触发 gossipsub 默认的 IP 共址惩罚
         * （阈值 10、权重 -5）⇒ peer 分数变负 ⇒ 被 GRAFT 拒绝并被 heartbeat
         * prune ⇒ mesh 塌成 0、公告静默丢弃。详见 packages/node/src/node.ts
         * 里 `ipColocationPenalty` 的说明。
         */
        ip_colocation_penalty: 'off',
        // ---- Phase 2 投毒抵抗实验口径 ----
        malicious_dir: args.maliciousDir,
        malicious_shard: args.maliciousShard,
        /** v10 新增：本次被投毒的分片名列表（多域同时被投毒时长度 > 1） */
        malicious_shards: maliciousShardNames,
        /** v10 新增：被投毒的域数 */
        malicious_domain_count: maliciousShardNames.length,
        /** v10 新增：被攻陷的持有者数（域数 × 恶意副本数） */
        malicious_holder_count: maliciousShardNames.length * args.maliciousReplicas.length,
        /** 恶意副本是第几份（v9 起可能是多份；malicious_replica 保留第一份做兼容） */
        malicious_replica: args.maliciousReplicas[0] ?? 0,
        /** v9 新增：本次被攻陷的副本号列表（长度 == 副本数 ⇒ 整域被控） */
        malicious_replicas: args.maliciousReplicas,
        poison_mode: poison?.mode ?? '',
        // ---- 客户端处置口径（fail-closed 改造）----
        /** true = fail-closed（检出即剔除）；false = fail-open（只报不改） */
        fail_closed: !args.failOpen,
        /** 自我匹配阈值（余弦），透传给客户端 */
        self_match_threshold: args.selfMatchThreshold,
        /**
         * 客户端韧性开关口径（第 29 轮新增）：
         * `default` = 用代码默认值；`off` = 显式钉死全部关闭（复现第 29 轮之前的口径）。
         */
        resilience: args.resilienceMode,
      },
      // 主轮次（full / k' = --k-prime）的明细字段：保持与旧格式兼容
      recall: primary.recall,
      latency_ms: primary.latency_ms,
      bytes: primary.bytes,
      errors: primary.errors,
      warnings: primary.warnings,
      // 全量 sweep
      rounds: roundSummaries,
      // 投毒抵抗汇总（没跑投毒实验时为 null）
      poison: poisonSummary,
    };

    console.log('');
    console.log('========== 评测结果 ==========');
    console.log(
      `[recall] 主轮次（${primary.mode}/k'=${primary.k_prime}）平均 ` +
        `${(primary.recall.mean * 100).toFixed(2)}%（p05 ${(primary.recall.p05 * 100).toFixed(2)}%，` +
        `完全命中 ${(primary.recall.perfect_rate * 100).toFixed(1)}%）`,
    );
    console.log(
      `[latency] 总耗时 p50=${primary.latency_ms.total_p50}ms p95=${primary.latency_ms.total_p95}ms；` +
        `纯查询平面 p50=${primary.latency_ms.fanout_p50}ms p95=${primary.latency_ms.fanout_p95}ms`,
    );
    console.log('');
    console.log('--- sweep：真实协议下行字节（每查询，8 个域扇出之和）---');
    console.log('模式      k\'    p50        p95        max       召回      内容校验');
    for (const r of roundSummaries) {
      console.log(
        `${r.mode.padEnd(9)} ${String(r.k_prime).padEnd(5)} ` +
          `${fmtKb(r.bytes.per_query_p50)}  ${fmtKb(r.bytes.per_query_p95)}  ${fmtKb(r.bytes.per_query_max)}  ` +
          `${(r.recall.mean * 100).toFixed(2)}%    ${r.content_verified_ratio === 1 ? '全部' : '未做'}`,
      );
    }
    console.log('');
    console.log('--- 副本 / 降级状态（Phase 2）---');
    console.log(
      `拓扑：R=${args.replicas} 副本/分片，${procs.length} 个 serve 进程，` +
        `存活 ${procs.filter((p) => !p.killed).length} 个，杀副本方案=${args.killPlan}`,
    );
    console.log(
      `主轮次：降级查询 ${primary.degraded.queries_with_degraded_domains}/${primaryStats.length} 条，` +
        `降级域次 ${primary.degraded.total_degraded_domains}，` +
        `完全不可达域次 ${primary.unreachable.total_unreachable_domains}` +
        `（不可达查询 ${primary.unreachable.queries_with_unreachable_domains} 条），` +
        `多副本确认命中 ${primary.replica.confirmed_hits}，分数冲突 ${primary.replica.score_conflicts}，` +
        `集合分歧 ${primary.replica.set_divergences}，同分簇 ${primary.replica.duplicate_vector_clusters}`,
    );
    console.log('');
    if (poisonSummary) {
      console.log('--- 投毒抵抗（Phase 2 · P2-2）---');
      const shardList = poisonSummary.shards ?? [];
      console.log(
        `攻击模式=${poisonSummary.mode}，被攻击域=${
          shardList.length > 1 ? `${shardList.length} 个域（${shardList.map((s) => s.domain).join('、')}）` : poisonSummary.domain
        }，` +
          `恶意副本=第 ${(poisonSummary.malicious_replicas ?? [poisonSummary.malicious_replica]).join(',')} 份` +
          (poisonSummary.whole_domain_compromised
            ? ' —— ⚠ **整域被控**：该域没有任何诚实副本可对照，跨副本交叉比对必然失效'
            : '（其余副本保持干净作诚实对照）'),
      );
      if (shardList.length > 1) {
        console.log(
          '逐分片明细（域  投毒项进全局top10/该域应答  被剔除投毒项  中招查询  被标记查询  标记信号）：',
        );
        for (const s of shardList) {
          console.log(
            `  ${s.shard}  ${s.poison_top_entries}/${s.domain_entries_total}  ` +
              `${s.poison_filtered_entries}  ${s.queries_with_poison_in_top}  ${s.flagged_queries}  ` +
              `${JSON.stringify(s.flag_kinds)}`,
          );
        }
      }
      console.log(
        (poisonSummary.detectable
          ? `投毒项进入 top-10：${poisonSummary.poison_top_entries} / ${poisonSummary.top_entries_total} 条`
          : `投毒项进入 top-10：**不可判定**（判据在本模式下拿不到所需信息，下面的 0 条是假零）`) +
          ` = ${(poisonSummary.ratio_all * 100).toFixed(3)}%（全体口径）`,
      );
      console.log(
        `仅目标查询口径：${poisonSummary.target_poison_entries} / ${poisonSummary.target_entries_total} 条` +
          ` = ${(poisonSummary.ratio_targets * 100).toFixed(3)}%` +
          `（${poisonSummary.queries_with_poison_in_top}/${poisonSummary.target_queries} 条目标查询中招）`,
      );
      console.log(
        `被标记：${poisonSummary.flagged_queries}/${poisonSummary.queries} 条查询（` +
          `${(poisonSummary.flagged_rate_all * 100).toFixed(1)}%），` +
          `信号分布 ${JSON.stringify(poisonSummary.flag_kinds)}`,
      );
      console.log(
        `中招查询的标记覆盖率：${poisonSummary.flagged_among_poison_queries}/` +
          `${poisonSummary.queries_with_poison_in_top}` +
          `（${poisonSummary.queries_with_poison_in_top === 0 ? '本次没有投毒项进入 top-10' : '检出但未剔除' }）`,
      );
      console.log(
        `fail-closed 剔除：共剔除可疑命中 ${poisonSummary.filtered_entries} 条，` +
          `其中投毒项 ${poisonSummary.poison_filtered_entries} 条` +
          `（覆盖 ${poisonSummary.queries_with_poison_filtered} 条查询）；` +
          `剔除理由分布 ${JSON.stringify(poisonSummary.filtered_by_reason)}；` +
          `副本内同分簇 ${poisonSummary.duplicate_vector_clusters} 个`,
      );
      console.log(
        `回执验签：命中里验签通过 ${poisonSummary.receipt_verified_hits ?? 0} 条、` +
          `无法验签 ${poisonSummary.receipt_unverified_hits ?? 0} 条、验签失败 ${poisonSummary.receipt_failed_hits ?? 0} 条` +
          `（回执只覆盖命中集合摘要 chunk_id+score，**不覆盖原文**）；` +
          `降权（可归因重打分）${poisonSummary.rescored_hits ?? 0} 条`,
      );
    } else {
      console.log('--- 投毒抵抗（Phase 2 · P2-2）---');
      console.log('本次未跑投毒实验（没给 --malicious-dir）');
    }
    console.log('');
    console.log('--- Gate ---');
    console.log(
      `[gate] 召回下降 = ${((1 - primary.recall.mean) * 100).toFixed(2)}%（阈值 ≤5%）→ ${primary.recall.mean >= 0.95 ? 'PASS' : 'FAIL'}`,
    );
    console.log(
      `[gate] 热 p95（端到端，含发现等待）= ${primary.latency_ms.total_p95}ms（阈值 <800ms）→ ${(primary.latency_ms.total_p95 ?? Infinity) < 800 ? 'PASS' : 'FAIL'}`,
    );
    console.log(
      `[gate] 热 p95（纯查询平面，不含发现等待）= ${primary.latency_ms.fanout_p95}ms（阈值 <800ms）→ ${(primary.latency_ms.fanout_p95 ?? Infinity) < 800 ? 'PASS' : 'FAIL'}`,
    );
    for (const r of roundSummaries) {
      const p95 = r.bytes.per_query_p95 ?? Infinity;
      console.log(
        `[gate] 每查询下行字节（${r.mode}/k'=${r.k_prime}）p95 = ${fmtKb(p95)}（阈值 ≤30KB）→ ${p95 <= 30 * 1024 ? 'PASS' : 'FAIL'}`,
      );
    }
    if (poisonSummary) {
      if (!poisonSummary.detectable) {
        // 不可判定 = 看不见，**不是**「没进 top-10」。绝不能报 0.000% / PASS。
        console.log(
          `[gate] 投毒抵抗：**不可判定**（本轮响应模式 ${primaryRound.mode} 下该档判据拿不到所需信息）` +
            ` —— ${poisonSummary.detectable_reason ?? ''}`,
        );
      } else {
        const ratioOk = poisonSummary.ratio_all < 0.01;
        const flagOk =
          poisonSummary.queries_with_poison_in_top === 0
            ? poisonSummary.flagged_queries > 0
            : poisonSummary.flagged_among_poison_queries === poisonSummary.queries_with_poison_in_top;
        console.log(
          `[gate] 投毒抵抗：篡改进 top-10 ${(poisonSummary.ratio_all * 100).toFixed(3)}%` +
            `（阈值 <1%）→ ${ratioOk ? 'PASS' : 'FAIL'}；` +
            `被标记 ${poisonSummary.flagged_among_poison_queries}/${poisonSummary.queries_with_poison_in_top}` +
            `（阈值 = 全部中招查询都被标记）→ ${flagOk ? 'PASS' : 'FAIL'}` +
            `；总判定 → ${ratioOk && flagOk ? 'PASS' : 'FAIL'}`,
        );
      }
    }
    console.log('===============================');

    await mkdir(join(args.out, '..'), { recursive: true });
    await writeFile(
      args.out,
      `${JSON.stringify(
        {
          ...summary,
          per_query: primaryStats,
          rounds_detail: rounds.map((r) => ({
            mode: r.mode,
            k_prime: r.k_prime,
            per_query: r.stats,
          })),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    console.log(`[eval] 结果写入 ${args.out}`);

    await client.stop();
  } finally {
    await cleanup();
  }
}

function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  return xs.reduce((s, v) => s + v, 0) / xs.length;
}

function fmtKb(bytes: number | null): string {
  return `${((bytes ?? 0) / 1024).toFixed(1)}KB`;
}

/** 投毒抵抗汇总 */
interface PoisonSummary {
  mode: string;
  domain: string;
  /** 恶意副本是第几份（v9 起可能是多份；此字段保留第一份做兼容） */
  malicious_replica: number;
  /** v9 新增：本次被攻陷的副本号列表 */
  malicious_replicas?: number[];
  /** v9 新增：该域是否**全部副本**都被攻陷（没有诚实副本可对照） */
  whole_domain_compromised?: boolean;
  queries: number;
  target_queries: number;
  /** 全部查询的 top-10 条目总数 */
  top_entries_total: number;
  /** 其中攻击真正生效的条目数 */
  poison_top_entries: number;
  /** 全体口径：投毒条目 / 全部 top-10 条目 */
  ratio_all: number;
  /** 仅目标查询口径的条目总数 */
  target_entries_total: number;
  /** 仅目标查询口径的投毒条目数 */
  target_poison_entries: number;
  /** 仅目标查询口径：投毒条目 / 目标查询的 top-10 条目 */
  ratio_targets: number;
  /** 至少有一条投毒项进入 top-10 的查询数 */
  queries_with_poison_in_top: number;
  /** 被标记（检出）的查询数 */
  flagged_queries: number;
  /** 被标记率（全体查询） */
  flagged_rate_all: number;
  /** 中招查询里被标记的条数 */
  flagged_among_poison_queries: number;
  /** 标记信号的种类分布 */
  flag_kinds: Record<string, number>;
  /** 被 fail-closed 剔除的命中数（全体查询） */
  filtered_entries: number;
  /** 被剔除的条目里属于投毒项的条数 */
  poison_filtered_entries: number;
  /** 至少剔除过一条投毒项的查询数 */
  queries_with_poison_filtered: number;
  /** 被剔除条目的理由分布（content_mismatch / self_match / score_conflict / duplicate_vector …） */
  filtered_by_reason: Record<string, number>;
  /** 检出的「副本内同分簇」总数（向量被批量替换/伪造的物理指纹） */
  duplicate_vector_clusters: number;
  /**
   * 篡改标记在原文里的位置（text 族才有意义；vector / forge 为 'none'）。
   * 'head' 表示标记前置在开头 ⇒ `snippet` 模式下摘要里就带着篡改内容。
   */
  marker_position?: 'head' | 'tail' | 'none';
  /**
   * 本模式下「投毒项进入 top-10」这一指标**是否可判定**。
   *
   * `false` = **看不见**，**不等于 0**：
   * `text` 档的判据是「命中的原文里含篡改标记」，而 `snippet` 只回开头 ≤300B
   * （篡改标记在原文**末尾** ⇒ 摘要与诚实副本逐字节相同）、`idscore` 根本不含原文
   * ⇒ 客户端无从区分恶意副本那份与诚实副本那份。
   * 此时报出的 `poison_top_entries = 0` 是**假零**，不得当成「投毒没进 top-10」。
   */
  detectable: boolean;
  /** `detectable=false` 时的原因说明 */
  detectable_reason?: string;
  /** v10 新增：本次被投毒的分片名列表 */
  malicious_shards?: string[];
  /** v10 新增：逐分片明细（全局口径 = 各分片之和，但合并会掩盖「哪个域贡献多少」） */
  shards?: PoisonShardSummary[];
  /** v10 新增：命中里回执验签**通过**的条数 */
  receipt_verified_hits?: number;
  /** v10 新增：命中里回执**无法验签**（拿不到公钥）的条数 */
  receipt_unverified_hits?: number;
  /** v10 新增：命中里回执**验签失败**的条数 */
  receipt_failed_hits?: number;
  /** v10 新增：被 fail-closed **降权**（可归因重打分）的命中数 */
  rescored_hits?: number;
}

/**
 * 逐分片的投毒明细（v10）。
 *
 * 全局口径（`poison_top_entries` 等）是各分片之和；
 * 但**合并会掩盖分域差异** —— 例如「8 个域各贡献多少投毒条目」、
 * 「哪个域的投毒真被剔除、哪个域只是漏了」都必须能分开看。
 */
interface PoisonShardSummary {
  shard: string;
  domain: string;
  /** 该分片投毒清单里的目标查询数 */
  target_queries: number;
  /** 该域应答回来的命中总数 */
  domain_entries_total: number;
  /** 该域被 fail-closed 剔除的条目总数 */
  domain_entries_filtered: number;
  /** 该域投毒项进入全局 top-10 的条数 */
  poison_top_entries: number;
  /** 该域被剔除的条目里属于投毒项的条数 */
  poison_filtered_entries: number;
  /** 至少有一条该域投毒项进入全局 top-10 的查询数 */
  queries_with_poison_in_top: number;
  /** 至少剔除过一条该域投毒项的查询数 */
  queries_with_poison_filtered: number;
  /** 该域被标记（检出）的查询数 */
  flagged_queries: number;
  /** 该域的标记信号种类分布 */
  flag_kinds: Record<string, number>;
  /** 仅目标查询口径：该域在目标查询上返回的命中总数 */
  target_entries_total: number;
  /** 仅目标查询口径：该域投毒项进入全局 top-10 的条数 */
  target_poison_entries: number;
  /** 该域投毒项占全局 top-10 条目的比例（分母 = 全局 top-10 条目总数） */
  ratio_top_all: number;
  /** 该域是否**整域被控**（域内没有诚实副本可对照） */
  whole_domain_compromised: boolean;
}

function summarizePoison(
  poison: PoisonManifest | null,
  stats: QueryStat[],
  maliciousReplicas: number[],
  mode: ResponseModeValue,
  replicas: number,
  shardAcc: Map<string, ShardPoisonAcc>,
): PoisonSummary | null {
  if (!poison) return null;
  // ---- 可判定性：判据需要的信息，协议模式给不给 ----
  //
  // `text` 族（text / text-head）判据 = 「命中的原文里含篡改标记」⇒ **必须有原文**：
  //   full    → 有原文，标记可见 ⇒ 可判定
  //   snippet → 只回开头 ≤300B：
  //             标记在**末尾**（text）⇒ 摘要与诚实副本逐字节相同 ⇒ 不可判定
  //             标记在**开头**（text-head）⇒ 摘要里就带着标记 ⇒ 可判定
  //   idscore → 根本不含原文 ⇒ 不可判定
  // `vector` / `forge` 档判据只用 chunk_id + score ⇒ 三种模式都拿得到 ⇒ 可判定
  const isTextFamily = poison.mode === 'text' || poison.mode === 'text-head';
  // 旧版 poison.json 没有 marker_position ⇒ 按模式回落到默认位置
  // （text ⇒ 文末；text-head ⇒ 文首；vector / forge 不改原文 ⇒ 无标记）。
  // 注意：**不能**把 vector / forge 一律回落成 'tail' —— 那样多域一致性检查会误判「口径混用」。
  const markerPosition: 'head' | 'tail' | 'none' = markerPositionOf(poison);
  let detectable = true;
  let detectableReason: string | undefined;
  if (isTextFamily) {
    if (mode === 'full') {
      // 有原文 ⇒ 标记一定看得见
    } else if (mode === 'snippet' && markerPosition === 'head') {
      // 标记前置在原文开头 ⇒ snippet 的开头摘要里就带着它 ⇒ 看得见
    } else if (mode === 'snippet') {
      detectable = false;
      detectableReason =
        `text 档判据依赖原文里的篡改标记，而本轮响应模式是 ${mode}` +
        '（只回开头 ≤300B，篡改标记在原文末尾 ⇒ 摘要与诚实副本逐字节相同）' +
        ' ⇒ 客户端无从区分恶意副本那份与诚实副本那份，本指标**不可判定**（不是 0）';
    } else {
      detectable = false;
      detectableReason =
        `text 档判据依赖原文里的篡改标记，而本轮响应模式是 ${mode}（不含原文）` +
        ' ⇒ 客户端无从区分恶意副本那份与诚实副本那份，本指标**不可判定**（不是 0）';
    }
  }
  const targetIds = new Set(poison.targets.map((t) => t.q_id));
  const topEntries = stats.reduce((s, x) => s + x.hits, 0);
  const poisonEntries = stats.reduce((s, x) => s + x.poison_top_hits, 0);
  const targetStats = stats.filter((s) => targetIds.has(s.q_id));
  const targetEntries = targetStats.reduce((s, x) => s + x.hits, 0);
  const targetPoison = targetStats.reduce((s, x) => s + x.poison_top_hits, 0);
  const poisonedQueries = stats.filter((s) => s.poison_top_hits > 0);
  const flaggedQueries = stats.filter((s) => s.poison_flagged);
  const flagKinds: Record<string, number> = {};
  for (const s of stats) {
    for (const f of s.poison_flags) flagKinds[f] = (flagKinds[f] ?? 0) + 1;
  }
  // ---------- 逐分片明细（v10） ----------
  const shards: PoisonShardSummary[] = [...shardAcc.values()].map((acc) => ({
    shard: acc.shard,
    domain: acc.domain,
    target_queries: acc.target_query_ids.size,
    domain_entries_total: acc.domain_entries_total,
    domain_entries_filtered: acc.domain_entries_filtered,
    poison_top_entries: acc.poison_top_entries,
    poison_filtered_entries: acc.poison_filtered_entries,
    queries_with_poison_in_top: acc.queries_with_poison_in_top,
    queries_with_poison_filtered: acc.queries_with_poison_filtered,
    flagged_queries: acc.flagged_queries,
    flag_kinds: acc.flag_kinds,
    target_entries_total: acc.target_entries_total,
    target_poison_entries: acc.target_poison_entries,
    ratio_top_all: topEntries > 0 ? Number((acc.poison_top_entries / topEntries).toFixed(6)) : 0,
    whole_domain_compromised: maliciousReplicas.length >= replicas,
  }));
  // 自检：分片之和必须等于全局口径（口径错位会在这里直接暴露，而不是悄悄给出错的数）
  const shardSum = shards.reduce((s, x) => s + x.poison_top_entries, 0);
  if (shards.length > 0 && shardSum !== poisonEntries) {
    throw new Error(
      `投毒统计口径不一致：逐分片之和 ${shardSum} ≠ 全局口径 ${poisonEntries} —— 判定逻辑有 bug`,
    );
  }
  const shardFilteredSum = shards.reduce((s, x) => s + x.poison_filtered_entries, 0);
  const globalFiltered = stats.reduce((s, x) => s + x.poison_filtered_hits, 0);
  if (shards.length > 0 && shardFilteredSum !== globalFiltered) {
    throw new Error(
      `投毒剔除统计口径不一致：逐分片之和 ${shardFilteredSum} ≠ 全局口径 ${globalFiltered} —— 判定逻辑有 bug`,
    );
  }
  return {
    mode: poison.mode,
    domain: poison.domain,
    malicious_replica: maliciousReplicas[0] ?? 0,
    malicious_replicas: [...maliciousReplicas],
    whole_domain_compromised: maliciousReplicas.length >= replicas,
    queries: stats.length,
    target_queries: targetStats.length,
    top_entries_total: topEntries,
    poison_top_entries: poisonEntries,
    ratio_all: topEntries > 0 ? Number((poisonEntries / topEntries).toFixed(6)) : 0,
    target_entries_total: targetEntries,
    target_poison_entries: targetPoison,
    ratio_targets: targetEntries > 0 ? Number((targetPoison / targetEntries).toFixed(6)) : 0,
    queries_with_poison_in_top: poisonedQueries.length,
    flagged_queries: flaggedQueries.length,
    flagged_rate_all:
      stats.length > 0 ? Number((flaggedQueries.length / stats.length).toFixed(6)) : 0,
    flagged_among_poison_queries: poisonedQueries.filter((s) => s.poison_flagged).length,
    flag_kinds: flagKinds,
    filtered_entries: stats.reduce((s, x) => s + x.filtered_hits, 0),
    poison_filtered_entries: stats.reduce((s, x) => s + x.poison_filtered_hits, 0),
    queries_with_poison_filtered: stats.filter((s) => s.poison_filtered_hits > 0).length,
    filtered_by_reason: Object.fromEntries(
      [...new Set(stats.flatMap((s) => Object.keys(s.filtered_reasons ?? {})))].map((reason) => [
        reason,
        stats.reduce((s, x) => s + (x.filtered_reasons?.[reason] ?? 0), 0),
      ]),
    ),
    duplicate_vector_clusters: stats.reduce((s, x) => s + (x.replica_duplicate_clusters ?? 0), 0),
    marker_position: isTextFamily ? markerPosition : 'none',
    detectable,
    detectable_reason: detectableReason,
    malicious_shards: shards.map((x) => x.shard),
    shards,
    receipt_verified_hits: stats.reduce((s, x) => s + (x.receipt_verified_hits ?? 0), 0),
    receipt_unverified_hits: stats.reduce((s, x) => s + (x.receipt_unverified_hits ?? 0), 0),
    receipt_failed_hits: stats.reduce((s, x) => s + (x.receipt_failed_hits ?? 0), 0),
    rescored_hits: stats.reduce((s, x) => s + (x.rescored_hits ?? 0), 0),
  };
}

/** 单轮汇总 */
function summarizeRound(round: RoundResult): {
  mode: ResponseModeValue;
  k_prime: number;
  recall: {
    mean: number;
    p05: number;
    min: number;
    perfect_rate: number;
    by_kind: Record<string, { n: number; mean_recall: number }>;
  };
  latency_ms: {
    total_p50: number | null;
    total_p95: number | null;
    fanout_p50: number | null;
    fanout_p95: number | null;
  };
  bytes: {
    per_query_p50: number | null;
    per_query_p95: number | null;
    per_query_max: number;
    per_query_mean: number;
    text_bytes_p95: number | null;
  };
  errors: { queries_with_errors: number; total_error_lines: number; sample: string[] };
  warnings: { queries_with_warnings: number; total_warning_lines: number };
  content_verified_ratio: number;
  /** 降级统计（候选持有者没全部应答 ⇒ 结果可能不完整） */
  degraded: { queries_with_degraded_domains: number; total_degraded_domains: number };
  /** 域完全不可达统计（候选存在但全员失联 ⇒ 该域本次是硬失败） */
  unreachable: { queries_with_unreachable_domains: number; total_unreachable_domains: number };
  /** 跨副本交叉比对统计 */
  replica: {
    confirmed_hits: number;
    score_conflicts: number;
    set_divergences: number;
    /** 副本内同分簇（向量被批量替换/伪造的物理指纹） */
    duplicate_vector_clusters: number;
  };
} {
  const stats = round.stats;
  const recalls = stats.map((s) => s.recall);
  const latencies = stats.map((s) => s.latency_ms);
  const fanouts = stats.map((s) => s.fanout_ms);
  const bytes = stats.map((s) => s.bytes_down);
  const textBytes = stats.map((s) => s.text_bytes);
  const verified = stats.reduce((s, x) => s + x.content_verified, 0);
  const hitsTotal = stats.reduce((s, x) => s + x.hits_total, 0);

  return {
    mode: round.mode,
    k_prime: round.k_prime,
    recall: {
      mean: Number(mean(recalls).toFixed(6)),
      p05: Number((percentile(recalls, 0.05) ?? 0).toFixed(6)),
      min: Number(Math.min(...recalls).toFixed(6)),
      perfect_rate: Number(
        (recalls.filter((r) => r >= 0.999999).length / recalls.length).toFixed(6),
      ),
      by_kind: Object.fromEntries(
        [...new Set(stats.map((s) => s.kind))].map((kind) => {
          const sub = stats.filter((s) => s.kind === kind);
          return [
            kind,
            {
              n: sub.length,
              mean_recall: Number(
                (sub.reduce((s, v) => s + v.recall, 0) / sub.length).toFixed(6),
              ),
            },
          ];
        }),
      ),
    },
    latency_ms: {
      total_p50: percentile(latencies, 0.5),
      total_p95: percentile(latencies, 0.95),
      fanout_p50: percentile(fanouts, 0.5),
      fanout_p95: percentile(fanouts, 0.95),
    },
    bytes: {
      per_query_p50: percentile(bytes, 0.5),
      per_query_p95: percentile(bytes, 0.95),
      per_query_max: bytes.length ? Math.max(...bytes) : 0,
      per_query_mean: Number(mean(bytes).toFixed(2)),
      text_bytes_p95: percentile(textBytes, 0.95),
    },
    errors: {
      queries_with_errors: stats.filter((s) => s.errors.length > 0).length,
      total_error_lines: stats.reduce((s, x) => s + x.errors.length, 0),
      sample: stats.find((s) => s.errors.length > 0)?.errors.slice(0, 5) ?? [],
    },
    warnings: {
      queries_with_warnings: stats.filter((s) => s.warnings > 0).length,
      total_warning_lines: stats.reduce((s, x) => s + x.warnings, 0),
    },
    // 内容级校验覆盖比例：full = 1；snippet/idscore = 0
    content_verified_ratio: hitsTotal > 0 ? Number((verified / hitsTotal).toFixed(6)) : 0,
    degraded: {
      queries_with_degraded_domains: stats.filter((s) => s.degraded_domains > 0).length,
      total_degraded_domains: stats.reduce((s, x) => s + x.degraded_domains, 0),
    },
    unreachable: {
      queries_with_unreachable_domains: stats.filter((s) => s.unreachable_domains > 0).length,
      total_unreachable_domains: stats.reduce((s, x) => s + x.unreachable_domains, 0),
    },
    replica: {
      confirmed_hits: stats.reduce((s, x) => s + x.replica_confirmed_hits, 0),
      score_conflicts: stats.reduce((s, x) => s + x.replica_score_conflicts, 0),
      set_divergences: stats.reduce((s, x) => s + x.replica_set_divergences, 0),
      /** 副本内同分簇（向量被批量替换/伪造的物理指纹） */
      duplicate_vector_clusters: stats.reduce((s, x) => s + (x.replica_duplicate_clusters ?? 0), 0),
    },
  };
}

/** 域哈希（与 packages/node/src/protocol.ts 保持一致） */
function domainHashOf(domain: string): string {
  return domainHash(domain);
}

function addr(port: number, peerId: string): string {
  return `/ip4/127.0.0.1/tcp/${port}/p2p/${peerId}`;
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
