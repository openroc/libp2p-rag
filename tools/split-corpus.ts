/**
 * 语料分片器：把一份真实语料快照按 **研报（info_code）** 切成 N 个域。
 *
 * 为什么要切：Phase 1 的 P2P 评测需要「多个节点各持一片、客户端跨域扇出」
 * 的真实拓扑（设计 §4.5）；中心化基线则跑在同一份切分后的语料上，
 * 两边比对才公平。
 *
 * ⚠️ 域参与 chunk_id 的哈希（契约 §4）→ 换域就换 id。
 *    所以分片后的快照是**新语料**：ground truth、评测集都必须用同一份分片结果。
 *
 * 用法：
 *   node tools/split-corpus.ts --corpus corpus/yanbao-reports --out corpus/shards --shards 8
 *   node tools/split-corpus.ts --corpus corpus/yanbao-head --out corpus/shards-head --shards 4 --limit 20000
 */

import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

import { chunkId } from '../packages/core/src/contract.ts';
import { shardDomain, shardIndexOf } from '../packages/core/src/shard.ts';
import type { ChunkRecord, CorpusManifest } from '../packages/core/src/types.ts';

interface Args {
  corpus: string;
  out: string;
  shards: number;
  limit: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { corpus: 'corpus/yanbao-reports', out: 'corpus/shards', shards: 8, limit: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--corpus' && argv[i + 1]) {
      args.corpus = argv[i + 1]!;
      i += 1;
    } else if (a === '--out' && argv[i + 1]) {
      args.out = argv[i + 1]!;
      i += 1;
    } else if (a === '--shards' && argv[i + 1]) {
      args.shards = Number(argv[i + 1]);
      i += 1;
    } else if (a === '--limit' && argv[i + 1]) {
      args.limit = Number(argv[i + 1]);
      i += 1;
    }
  }
  if (!Number.isInteger(args.shards) || args.shards <= 0) {
    throw new Error(`--shards 必须是正整数，收到 ${args.shards}`);
  }
  if (!Number.isFinite(args.limit) || args.limit < 0) {
    throw new Error(`--limit 必须是非负整数，收到 ${args.limit}`);
  }
  return args;
}

interface ShardState {
  index: number;
  domain: string;
  dir: string;
  count: number;
  vectors: number;
  handle: Awaited<ReturnType<typeof open>> | null;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const manifest = JSON.parse(
    await readFile(join(args.corpus, 'manifest.json'), 'utf8'),
  ) as CorpusManifest;
  const embedFp = manifest.embed_fp;
  const baseDomain = manifest.domain;

  console.log(
    `[split] 源语料 ${args.corpus}：${manifest.chunk_count} 段，域 ${baseDomain}，embed_fp=${embedFp}`,
  );

  const shards: ShardState[] = [];
  for (let i = 0; i < args.shards; i += 1) {
    const domain = shardDomain(baseDomain, i, args.shards);
    const dir = join(args.out, `s${String(i).padStart(2, '0')}`);
    await mkdir(dir, { recursive: true });
    shards.push({
      index: i,
      domain,
      dir,
      count: 0,
      vectors: 0,
      handle: await open(join(dir, 'chunks.jsonl'), 'w'),
    });
  }

  const lines = createInterface({
    input: createReadStream(join(args.corpus, 'chunks.jsonl'), { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  let processed = 0;
  let missingInfoCode = 0;
  const infoCodes = new Set<string>();
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line) as ChunkRecord;
      const infoCode = (rec.source as { info_code?: string } | undefined)?.info_code;
      if (!infoCode) {
        missingInfoCode += 1;
        continue;
      }
      infoCodes.add(infoCode);
      const shard = shards[shardIndexOf(infoCode, args.shards)]!;
      // 域变了 → chunk_id 必须重算，否则内容寻址校验会失败
      const out: ChunkRecord = {
        chunk_id: chunkId(shard.domain, rec.text, embedFp),
        domain: shard.domain,
        embed_fp: embedFp,
        text: rec.text,
        source: rec.source,
      };
      if (Array.isArray(rec.vector)) {
        out.vector = rec.vector;
        shard.vectors += 1;
      }
      await shard.handle!.write(Buffer.from(`${JSON.stringify(out)}\n`, 'utf8'));
      shard.count += 1;
      processed += 1;
      if (processed % 100_000 === 0) {
        console.log(`[split] 已处理 ${processed} 段…`);
      }
      if (args.limit > 0 && processed >= args.limit) break;
    }
  } finally {
    for (const s of shards) await s.handle?.close();
  }

  if (missingInfoCode > 0) {
    throw new Error(
      `有 ${missingInfoCode} 段记录缺少 source.info_code，无法确定分片归属 —— ` +
        '已跳过（分片语料必须完整，不能默默丢数据）',
    );
  }

  for (const s of shards) {
    const shardManifest: CorpusManifest = {
      ...manifest,
      domain: s.domain,
      chunk_count: s.count,
      vector_count: s.vectors,
      has_vectors: s.vectors > 0,
      source: {
        ...manifest.source,
        kind: `${manifest.source.kind}-sharded`,
        generated_at: new Date().toISOString(),
        sharded_from: args.corpus,
        shard_index: s.index,
        shard_count: args.shards,
      },
    };
    await writeFile(
      join(s.dir, 'manifest.json'),
      `${JSON.stringify(shardManifest, null, 2)}\n`,
      'utf8',
    );
    console.log(`[split] ${s.domain} → ${s.dir}：${s.count} 段（向量 ${s.vectors}）`);
  }

  console.log(
    `[split] 完成：${processed} 段 / ${infoCodes.size} 篇研报 → ${args.shards} 个域，输出 ${args.out}`,
  );
  console.log(
    '[split] 注意：域参与 chunk_id 哈希 → 这份分片语料与源语料的 chunk_id 不同，' +
      'ground truth 必须用这份分片语料生成',
  );
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
