#!/usr/bin/env node
/**
 * 取模型：**唯一入口** —— 把 bge-small-zh-v1.5 的本地快照下载到 `models/`。
 *
 * 为什么需要这个脚本：
 *   模型权重 90 MB，不入库（`.gitignore` 里的 `models/`）。新人克隆仓库后
 *   没有模型就跑不了 `import-corpus --model-dir`，之前唯一的办法是手工去
 *   Hugging Face 网页下载、再自己摆成目录结构 —— 容易少文件、放错层级、
 *   或者拿了量化版（quantized）导致向量口径和语料对不上。
 *
 * 口径来源（重要）：
 *   - 上游模型仓库是 **Xenova/bge-small-zh-v1.5**（transformers.js 官方转换）。
 *     BAAI/bge-small-zh-v1.5 官方仓**没有 onnx/ 目录**，只有 safetensors /
 *     pytorch_model.bin，浏览器端和 transformers.js 都用不了。
 *   - 取的是 **fp32 全精度** `onnx/model.onnx`（94,851,877 B），**不是**
 *     quantized / fp16 / int8 变体 —— 后者的向量与语料快照对不上。
 *   - 每个文件都钉死 SHA256；下载后校验，对不上就报错并删掉临时文件。
 *     「看不见」不等于「0」：宁可失败，也不留一个看起来齐了其实错的快照。
 *
 * 网络回退顺序（国内直连 huggingface.co 常超时）：
 *   1. 环境变量 `HF_ENDPOINT`
 *   2. `https://huggingface.co`
 *   3. `https://hf-mirror.com`
 *
 * 端点回退是**逐文件**的：某个端点挂了就换下一个，全部端点都挂才报错。
 *
 * 自检（默认开）：
 *   下载完不只查哈希，还要**真的把模型跑起来**：
 *     - 用 packages/node/src/embed.ts 的定案口径（小写化 → CLS pooling → L2）
 *       嵌一句固定探针文本，比对基准哈希 `1dd8e420…`；
 *     - 重算 embed_fp，比对定案值 `7185f2b7763eacd3`。
 *   只有哈希对、但权重是量化版 / tokenizer 拿错的情况会被这里挡住。
 *
 * 用法：
 *   node tools/fetch-model.ts                       # 下到 models/bge-small-zh-v1.5
 *   node tools/fetch-model.ts --out D:\models\bge   # 下到别处
 *   node tools/fetch-model.ts --verify-only         # 只校验已有文件，不下载
 *   node tools/fetch-model.ts --force               # 已存在也重下
 *   node tools/fetch-model.ts --endpoint https://hf-mirror.com
 *   node tools/fetch-model.ts --no-self-check       # 跳过「真跑一遍」的自检
 */

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { embedFp } from '../packages/core/src/contract.ts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 上游模型仓库（transformers.js 官方转换版，含 onnx/） */
const UPSTREAM_REPO = 'Xenova/bge-small-zh-v1.5';

/** 上游分支 / 修订 */
const UPSTREAM_REVISION = 'main';

/**
 * 要下载的文件清单 + 钉死的 SHA256。
 *
 * 注意 `config.json` / `tokenizer*.json` / `vocab.txt` 在 BAAI 官方仓与
 * Xenova 仓之间**内容逐字相同**（已实测哈希一致），但 `config.json` 只在
 * Xenova 仓里是这份形态（`_name_or_path: BAAI/bge-small-zh-v1.5`）；
 * 这里统一按 Xenova 仓取，避免两个来源混出一个「半官方」的快照。
 */
const FILES: { path: string; sha256: string; bytes: number }[] = [
  {
    path: 'config.json',
    sha256: 'd4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f',
    bytes: 716,
  },
  {
    path: 'special_tokens_map.json',
    sha256: 'b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3',
    bytes: 125,
  },
  {
    path: 'tokenizer.json',
    sha256: '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
    bytes: 439125,
  },
  {
    path: 'tokenizer_config.json',
    sha256: 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a',
    bytes: 367,
  },
  {
    path: 'vocab.txt',
    sha256: '45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c',
    bytes: 109540,
  },
  {
    path: 'onnx/model.onnx',
    sha256: '69a0b846f4f116b5e6aabf9546ea6754d02264f3211a13a1bd69b31b8040749a',
    bytes: 94851877,
  },
];

/** 默认落盘目录（相对仓库根） */
const DEFAULT_OUT = 'models/bge-small-zh-v1.5';

/** 候选端点，按顺序尝试 */
function endpoints(explicit?: string): string[] {
  const list: string[] = [];
  if (explicit) list.push(explicit);
  if (process.env['HF_ENDPOINT']) list.push(process.env['HF_ENDPOINT']);
  list.push('https://huggingface.co', 'https://hf-mirror.com');
  // 去重（保留首次出现顺序）
  return [...new Set(list.map((e) => e.replace(/\/+$/, '')))];
}

/**
 * 单文件下载超时。
 *
 * 小文件 45s：国内直连 huggingface.co 常常是**连不上**（不是慢），
 * 45s 足够判定该端点不可用，不必每个文件都先空等一轮。
 * 大文件 300s：镜像站首次拉 90 MB 可能偏慢。
 */
function timeoutFor(bytes: number): number {
  return bytes > 10 * 1024 * 1024 ? 300_000 : 45_000;
}

interface Args {
  out: string;
  force: boolean;
  verifyOnly: boolean;
  selfCheck: boolean;
  endpoint?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    out: DEFAULT_OUT,
    force: false,
    verifyOnly: false,
    selfCheck: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out' && argv[i + 1]) {
      args.out = argv[i + 1]!;
      i += 1;
    } else if (a === '--endpoint' && argv[i + 1]) {
      args.endpoint = argv[i + 1]!;
      i += 1;
    } else if (a === '--force') {
      args.force = true;
    } else if (a === '--verify-only') {
      args.verifyOnly = true;
    } else if (a === '--no-self-check') {
      args.selfCheck = false;
    } else if (a === '--help' || a === '-h') {
      console.log(
        '用法：node tools/fetch-model.ts [--out <dir>] [--force] [--verify-only] ' +
          '[--no-self-check] [--endpoint <url>]',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  return args;
}

/** 算文件 SHA256 */
async function sha256File(path: string): Promise<string> {
  const buf = await readFile(path);
  return createHash('sha256').update(buf).digest('hex');
}

/** 人类可读的字节数 */
function human(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 端点 × 文件的下载尝试；全部失败则抛错（带每个端点的失败原因） */
async function downloadOne(
  endpoint: string,
  relPath: string,
  destPath: string,
  timeoutMs: number,
): Promise<void> {
  const url = `${endpoint}/${UPSTREAM_REPO}/resolve/${UPSTREAM_REVISION}/${relPath}`;
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
  if (!res.body) {
    throw new Error('响应没有 body');
  }
  await mkdir(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.part`;
  await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(tmp));
  await rename(tmp, destPath);
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const outDir = resolve(REPO_ROOT, args.out);
  const eps = endpoints(args.endpoint);

  console.log(`[fetch-model] 上游仓库 ${UPSTREAM_REPO}@${UPSTREAM_REVISION}`);
  console.log(`[fetch-model] 落盘目录 ${outDir}`);
  console.log(`[fetch-model] 候选端点 ${eps.join(' → ')}`);

  const failures: string[] = [];
  /**
   * 已成功的端点（粘性）。
   *
   * 国内直连 huggingface.co 常常连不上，若每个文件都从它先试一遍，
   * 6 个文件就是 6 轮空等。记住上一次成功的端点，后续文件直接从它开始。
   */
  let sticky: string | undefined;

  for (const file of FILES) {
    const dest = join(outDir, file.path);

    if (existsSync(dest) && !args.force) {
      const actual = await sha256File(dest);
      if (actual === file.sha256) {
        console.log(`[ok]     ${file.path} 已存在且哈希一致（${human(file.bytes)}）`);
        continue;
      }
      console.log(`[stale]  ${file.path} 哈希不一致，将重新下载`);
    }

    if (args.verifyOnly) {
      failures.push(`${file.path}：本地文件缺失或哈希不符（--verify-only 模式不下载）`);
      continue;
    }

    let done = false;
    const errs: string[] = [];
    const ordered = sticky ? [sticky, ...eps.filter((e) => e !== sticky)] : eps;
    for (const ep of ordered) {
      try {
        process.stdout.write(`[get]    ${file.path} ← ${ep} … `);
        const t0 = Date.now();
        await downloadOne(ep, file.path, dest, timeoutFor(file.bytes));
        const actual = await sha256File(dest);
        if (actual !== file.sha256) {
          await rm(dest, { force: true });
          throw new Error(`SHA256 不符：期望 ${file.sha256}，实际 ${actual}`);
        }
        const size = (await stat(dest)).size;
        console.log(`完成 ${human(size)}，${Math.round((Date.now() - t0) / 1000)}s`);
        sticky = ep;
        done = true;
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errs.push(`${ep} → ${msg}`);
        console.log(`失败（${msg}）`);
      }
    }
    if (!done) {
      failures.push(`${file.path}：所有端点均失败 —— ${errs.join('；')}`);
    }
  }

  if (failures.length > 0) {
    console.error('\n[fail] 以下文件未能就位：');
    for (const f of failures) console.error(`  - ${f}`);
    console.error(
      '\n[fail] 模型快照不完整。**不要**在此状态下跑 import-corpus —— ' +
        '缺 tokenizer.json 会让嵌入加载失败，缺权重会产出错误的向量。',
    );
    return 1;
  }

  console.log('\n[ok] 文件齐全且哈希全部一致。');

  if (!args.selfCheck) {
    console.log('[skip] 已跳过自检（--no-self-check）—— 未验证模型真的能跑。');
    return 0;
  }

  // ---- 自检：真的把模型跑起来 ----
  console.log('\n[self-check] 加载模型并跑定案口径探针…');
  const { Embedder } = await import('../packages/node/src/embed.ts');
  const embedder = await Embedder.load({ modelDir: outDir });
  const probe = await embedder.embedOne('p2p-rag 模型自检探针 2026');
  const rounded = probe.map((x) => Math.round(x * 1e6) / 1e6);
  const probeSha = createHash('sha256')
    .update(JSON.stringify(rounded), 'utf8')
    .digest('hex');
  const EXPECT_PROBE_SHA = '1dd8e420b8ed01692b06339be0c051e276bba743718562223f0b6a91da838046';
  if (probeSha !== EXPECT_PROBE_SHA) {
    console.error(
      `[fail] 探针向量哈希不符：期望 ${EXPECT_PROBE_SHA}，实际 ${probeSha}\n` +
        '       → 权重或 tokenizer 与定案口径不一致（常见原因：拿到了量化版 onnx）。',
    );
    return 1;
  }
  console.log(`[ok]     探针向量一致（dim=${probe.length}，sha256=${probeSha.slice(0, 16)}…）`);

  const fp = embedFp({
    model: 'BAAI/bge-small-zh-v1.5',
    version: 'v1.5',
    quant: 'fp32',
    dim: 512,
    norm: 'l2',
  });
  const EXPECT_FP = '7185f2b7763eacd3';
  if (fp !== EXPECT_FP) {
    console.error(`[fail] embed_fp 不符：期望 ${EXPECT_FP}，实际 ${fp}`);
    return 1;
  }
  console.log(`[ok]     embed_fp = ${fp}（与语料快照同口径）`);

  console.log(
    `\n[done] 模型快照就绪：${outDir}\n` +
      `       用法：node packages/node/src/cli.ts import-corpus <语料> --model-dir ${outDir}`,
  );
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    console.error(`[error] ${(err as Error).message}`);
    process.exitCode = 1;
  });
