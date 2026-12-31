#!/usr/bin/env node
/**
 * 为**真实语料**生成查询向量文件（`query --vector` 的输入）。
 *
 * 为什么需要这个脚本：
 *   - `gen-vector` 只适用于 `gen-corpus` 生成的合成语料（真实语料目录里没有
 *     `query-vectors.json`，跑它会得到一句明确报错）；
 *   - 真实语料（如 `corpus/yanbao-reports`）的向量是 Python 侧 sentence-transformers
 *     产出的，查询方必须用**同一口径**产出查询向量，否则服务端会以
 *     `embed_fp_mismatch` 显式拒答（这是本项目头号静默故障源，设计 §5.1）。
 *
 * 本脚本做三件事：
 *   1. 从语料 `manifest.json` 读 `embed.dim` 与 `embed_fp`（**不自己编**）；
 *   2. 用本地 ONNX 快照嵌入你的文本（定案口径，见 packages/node/src/embed.ts）；
 *   3. 写出 `{"vector": [...], "embed_fp": "...", "dim": N}`。
 *
 * 用法：
 *   node .minimax/skills/p2p-rag-peer/scripts/embed-query.ts \
 *     --corpus corpus/yanbao-reports \
 *     --text "你要检索的问题" \
 *     --out .demo-run/q-real.json
 *
 * 可选：
 *   --model-dir <目录>   本地模型快照（默认 <仓库根>/models/bge-small-zh-v1.5）
 *                        **必须是绝对路径** —— transformers.js 把相对路径当模型名
 *                        去远程解析，报的却是「tokenizer_config.json was not found」。
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Embedder } from '../../../../packages/node/src/embed.ts';

interface Args {
  corpus: string;
  text: string;
  out: string;
  modelDir: string;
}

function parseArgs(argv: string[]): Args {
  const repoRoot = resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
  const out: Args = {
    corpus: '',
    text: '',
    out: '',
    modelDir: join(repoRoot, 'models', 'bge-small-zh-v1.5'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    const next = argv[i + 1];
    if (a === '--corpus' && next !== undefined) {
      out.corpus = next;
      i += 1;
    } else if (a === '--text' && next !== undefined) {
      out.text = next;
      i += 1;
    } else if (a === '--out' && next !== undefined) {
      out.out = next;
      i += 1;
    } else if (a === '--model-dir' && next !== undefined) {
      out.modelDir = next;
      i += 1;
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  if (!out.corpus) throw new Error('缺少 --corpus <语料目录>');
  if (!out.text) throw new Error('缺少 --text <查询文本>');
  if (!out.out) throw new Error('缺少 --out <输出文件>');
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const manifestPath = join(args.corpus, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    domain: string;
    embed_fp: string;
    embed: { dim: number; norm?: string; model?: string };
    has_vectors?: boolean;
  };
  if (manifest.has_vectors === false) {
    throw new Error(`语料 ${args.corpus} 不含向量（has_vectors=false），无法用于检索`);
  }
  const dim = manifest.embed.dim;
  console.log(
    `[embed-query] 源语料 ${args.corpus}：domain=${manifest.domain} dim=${dim} embed_fp=${manifest.embed_fp}`,
  );

  // 模型目录必须是绝对路径（见文件头注释）。
  const modelDir = resolve(args.modelDir);
  const embedder = await Embedder.load({ modelDir, dim });
  const vector = await embedder.embedOne(args.text);
  if (vector.length !== dim) {
    throw new Error(`向量维度不符：得到 ${vector.length}，期望 ${dim}`);
  }

  await writeFile(
    args.out,
    `${JSON.stringify({ vector, embed_fp: manifest.embed_fp, dim }, null, 2)}\n`,
    'utf8',
  );
  console.log(`[embed-query] 已写出 ${args.out}  dim=${dim} embed_fp=${manifest.embed_fp}`);
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
