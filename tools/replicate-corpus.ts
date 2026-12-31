/**
 * 语料复制器（Phase 2 · P2-1）：把分片语料复制成 R 份**副本**，交给不同的节点持有。
 *
 * 为什么要它：
 * - 设计 §5.4 的「投毒抵抗」与 §7.3 的「降级能力」都依赖 **R≥2 复制**：
 *   R=1 时没有第二份副本可比对，「篡改文本」「少报」都无从发现。
 * - `chunk_id` 是内容寻址（`H(domain ‖ text ‖ embed_fp)`），**域参与哈希、不含副本信息**，
 *   所以同一段内容复制到多个节点后 `chunk_id` **完全相同**
 *   → 跨节点去重仍精确 → 客户端才能把它们识别成「同一内容的多个副本」。
 *
 * 目录布局：
 *   <out>/r0/s00/…   ← 第 0 份（通常是原样复制）
 *   <out>/r1/s00/…   ← 第 1 份副本
 *   …
 * 每个 `rK` 是一套完整的分片集，可以整体交给一个 `serve` 进程。
 *
 * **副本组标识的口径（容易搞反，务必看清）**：
 * `replica_group` 标识的是「**内容相同的一组副本**」，不是「副本的序号」。
 * 同一段内容复制到 R 个节点后，这 R 个节点必须声明**同一个** `replica_group`
 * （例如 `s00`）；客户端正是按这个标识把 peer 分组，再组内比对命中集合。
 * 若给每个副本一个不同标识（`s00@r0` / `s00@r1`），组内就只剩 1 个成员，
 * 跨副本比对永远不触发 —— 复制等于白做。
 *
 * 用法：
 *   node tools/replicate-corpus.ts --shards-dir corpus/shards --out corpus/shards-r2 --replicas 2
 *   node tools/replicate-corpus.ts --shards-dir corpus/shards --out corpus/shards-r2 --replicas 2 --mode copy
 *
 * `--mode link`（默认）：用**硬链接**生成副本 → 不占额外磁盘、秒级完成。
 *   代价：副本与原文件共享同一份数据，**改一个会改所有**——
 *   所以做「篡改副本」这类实验时必须用 `--mode copy`。
 * `--mode copy`：真正复制一份，改副本不影响原件。
 */

import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

interface Args {
  shardsDir: string;
  out: string;
  replicas: number;
  mode: 'link' | 'copy';
  domains: string[] | null;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    shardsDir: 'corpus/shards',
    out: 'corpus/shards-r2',
    replicas: 2,
    mode: 'link',
    domains: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    const next = argv[i + 1];
    if (a === '--shards-dir' && next) {
      args.shardsDir = next;
      i += 1;
    } else if (a === '--out' && next) {
      args.out = next;
      i += 1;
    } else if (a === '--replicas' && next) {
      args.replicas = Number(next);
      i += 1;
    } else if (a === '--mode' && next) {
      if (next !== 'link' && next !== 'copy') {
        throw new Error(`--mode 只能是 link 或 copy，收到 ${next}`);
      }
      args.mode = next;
      i += 1;
    } else if (a === '--domains' && next) {
      args.domains = next.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
      i += 1;
    }
  }
  if (!Number.isInteger(args.replicas) || args.replicas < 2) {
    throw new Error(`--replicas 必须是 ≥2 的整数（复制一份没有副本可比对），收到 ${args.replicas}`);
  }
  return args;
}

async function fileSize(path: string): Promise<number> {
  const s = await stat(path);
  return s.size;
}

/** 复制一个文件：link 优先（零拷贝），失败回落 copy */
async function replicateFile(src: string, dest: string, mode: 'link' | 'copy'): Promise<'link' | 'copy'> {
  if (mode === 'link') {
    try {
      await link(src, dest);
      return 'link';
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return 'link';
      // 跨卷 / 不支持硬链接 → 回落复制（不能因此失败：复制语义仍然正确）
    }
  }
  await mkdir(join(dest, '..'), { recursive: true });
  await pipeline(createReadStream(src), createWriteStream(dest));
  return 'copy';
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const entries = await readdir(args.shardsDir, { withFileTypes: true });
  const shardDirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((name) => args.domains === null || args.domains.includes(name))
    .sort();
  if (shardDirs.length === 0) {
    throw new Error(`${args.shardsDir} 下没有找到分片目录`);
  }

  console.log(
    `[replicate] 源 ${args.shardsDir}：${shardDirs.length} 个分片 × ${args.replicas} 份副本，模式 ${args.mode}`,
  );

  const groupPlan: { replica: number; shard: string; domain: string; group: string }[] = [];

  for (const shard of shardDirs) {
    const srcDir = join(args.shardsDir, shard);
    const manifestRaw = await readFile(join(srcDir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as { domain?: string };
    const domain = manifest.domain ?? shard;
    /**
     * 副本组标识 = **内容组**，不是副本序号。
     * 同一分片的 R 份副本内容完全相同 ⇒ 必须共用同一个标识（如 `s00`）。
     */
    const group = shard;

    for (let r = 0; r < args.replicas; r += 1) {
      const destDir = join(args.out, `r${r}`, shard);
      await mkdir(destDir, { recursive: true });
      const mode = await replicateFile(
        join(srcDir, 'chunks.jsonl'),
        join(destDir, 'chunks.jsonl'),
        args.mode,
      );
      // manifest 原样复制：domain / chunk_id / embed_fp 都不变
      await writeFile(join(destDir, 'manifest.json'), manifestRaw, 'utf8');
      groupPlan.push({
        replica: r,
        shard,
        domain,
        group,
      });
      const size = await fileSize(join(destDir, 'chunks.jsonl'));
      console.log(
        `[replicate] ${shard}（域 ${domain}）→ ${destDir}  ${mode}  ${(size / 1024 / 1024).toFixed(1)}MB  组=${group}`,
      );
    }
  }

  await writeFile(
    join(args.out, 'replica-groups.json'),
    `${JSON.stringify(groupPlan, null, 2)}\n`,
    'utf8',
  );

  console.log(`[replicate] 完成 → ${args.out}`);
  console.log(
    '[replicate] 启动时给每个节点传**同一个副本组标识**（内容相同的一组副本共用一个标识）：',
  );
  for (const shard of shardDirs) {
    const group = groupPlan.find((g) => g.shard === shard)!.group;
    console.log(`  --corpus ${shard}=${join(args.out, 'r0', shard)} --replica-group ${group}`);
  }
  console.log(
    '[replicate] 注意：同一分片的 R 份副本**必须用同一个组标识**（如 s00），' +
      '不同分片用不同标识 —— 标识错了会让跨副本比对失去意义（详见 docs/p2p-rag-design.md §5.4）。',
  );
}

main().catch((err: unknown) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exitCode = 1;
});
