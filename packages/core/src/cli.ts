#!/usr/bin/env node
/**
 * p2p-rag 本地命令行工具（Phase 0a 基线）。
 *
 *   p2p-rag verify <corpusDir>                 校验快照自洽性（重算 chunk_id）
 *   p2p-rag topk <corpusDir> --query <f.json>  本地 top-k 检索
 *   p2p-rag id --domain <d> --text <t> [--embed-fp <fp>]
 *   p2p-rag chunk --file <f.txt> [--size 512] [--overlap 64]
 *
 * 查询向量文件：JSON 数组 [..] 或 {"vector": [..]}。
 */

import { readFile } from 'node:fs/promises';

import { chunkId, embedFp, type EmbedSpec } from './contract.ts';
import { chunkText } from './chunking.ts';
import { loadCorpus } from './index.ts';

const DEFAULT_EMBED: EmbedSpec = {
  model: 'BAAI/bge-small-zh-v1.5',
  version: 'v1.5',
  quant: 'fp32',
  dim: 512,
  norm: 'l2',
};

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token.startsWith('-') && token.length > 1) {
      // 同时接受 --key 与 -key 两种写法
      const key = token.replace(/^-+/, '');
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith('-') && next.length > 1)) {
        flags[key] = 'true';
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

async function readQueryVector(path: string): Promise<number[]> {
  const raw = await readFile(path, 'utf8');
  const parsed = JSON.parse(raw);
  const vec = Array.isArray(parsed) ? parsed : parsed.vector;
  if (!Array.isArray(vec)) throw new Error('查询向量文件格式应为 [..] 或 {"vector":[..]}');
  return vec.map((v: unknown) => Number(v));
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const { positional, flags } = parseArgs(argv);
  const command = positional[0];

  switch (command) {
    case 'verify': {
      const dir = positional[1];
      if (!dir) throw new Error('用法：p2p-rag verify <corpusDir>');
      const corpus = await loadCorpus(dir);
      const report = corpus.verify();
      console.log(
        `chunks=${report.checked} embed_fp_mismatch=${report.embedFpMismatch} ` +
          `id_mismatch=${report.mismatches.length} chunker_fp_mismatch=${report.chunkerFpMismatch} ` +
          `manifest_mismatch=${report.manifestMismatches.length}`,
      );
      for (const m of report.mismatches.slice(0, 10)) {
        console.log(`  mismatch: stored=${m.actual} recomputed=${m.expected}`);
      }
      for (const m of report.manifestMismatches) {
        console.log(`  manifest mismatch: ${m}`);
      }
      const ok =
        report.mismatches.length === 0 &&
        report.embedFpMismatch === 0 &&
        !report.chunkerFpMismatch &&
        report.manifestMismatches.length === 0;
      return ok ? 0 : 1;
    }

    case 'topk': {
      const dir = positional[1];
      if (!dir) throw new Error('用法：p2p-rag topk <corpusDir> --query <f.json>');
      const queryPath = flags['query'];
      if (!queryPath) throw new Error('缺少 --query <f.json>');
      const k = Number(flags['k'] ?? '10');
      const corpus = await loadCorpus(dir);
      const hits = corpus.topK(await readQueryVector(queryPath), k);
      for (const [i, hit] of hits.entries()) {
        const snippet = hit.text.replace(/\s+/g, ' ').slice(0, 120);
        console.log(`${i + 1}. ${hit.chunk_id}  score=${hit.score.toFixed(4)}  ${snippet}`);
      }
      return 0;
    }

    case 'id': {
      const domain = flags['domain'] ?? 'yanbao-reports';
      const text = flags['text'];
      if (text === undefined) throw new Error('用法：p2p-rag id --domain <d> --text <t>');
      const fp = flags['embed-fp'] ?? embedFp(DEFAULT_EMBED);
      console.log(chunkId(domain, text, fp));
      return 0;
    }

    case 'chunk': {
      const file = flags['file'];
      if (!file) throw new Error('用法：p2p-rag chunk --file <f.txt>');
      const size = Number(flags['size'] ?? '512');
      const overlap = Number(flags['overlap'] ?? '64');
      const text = await readFile(file, 'utf8');
      const chunks = chunkText(text, size, overlap);
      for (const [i, c] of chunks.entries()) {
        console.log(`--- chunk ${i} (${c.length} code points) ---`);
        console.log(c.text);
      }
      return 0;
    }

    default:
      console.error('用法：p2p-rag <verify|topk|id|chunk> ...');
      return 2;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    console.error(`错误：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
