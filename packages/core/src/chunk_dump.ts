#!/usr/bin/env node
/**
 * 切块差分工具：把一批文本交给 TS 切块器，输出 JSON 供 Python 侧比对。
 *
 * 用法：
 *   node packages/core/src/chunk_dump.ts <input.json>
 *
 * input.json 形如：
 *   { "chunk_size": 512, "chunk_overlap": 64,
 *     "cases": [ { "name": "c0", "text": "..." } ] }
 *
 * stdout 输出：
 *   { "cases": [ { "name": "c0", "chunks": [ { "text": "...", "length": 12 } ] } ] }
 */

import { readFile } from 'node:fs/promises';

import { chunkText } from './chunking.ts';

interface Input {
  chunk_size?: number;
  chunk_overlap?: number;
  cases: { name: string; text: string }[];
}

async function main(): Promise<void> {
  const path = process.argv[2];
  if (!path) throw new Error('用法：node packages/core/src/chunk_dump.ts <input.json>');
  const input = JSON.parse(await readFile(path, 'utf8')) as Input;

  const size = input.chunk_size ?? 512;
  const overlap = input.chunk_overlap ?? 64;
  const out = {
    cases: input.cases.map((c) => ({
      name: c.name,
      chunks: chunkText(c.text, size, overlap).map((ch) => ({
        text: ch.text,
        length: ch.length,
      })),
    })),
  };
  process.stdout.write(JSON.stringify(out));
}

main().catch((err: unknown) => {
  console.error(`错误：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
