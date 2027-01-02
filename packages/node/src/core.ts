/**
 * `packages/core` 门面（seam）—— 全仓唯一允许直接引用 core 源码的位置（`packages/core` 自身除外）。
 *
 * 为什么要有这一层：`packages/node` 与 `tools/` 的模块此前各自用
 * `../../core/src/xxx.ts` 相对路径直连 core ⇒ core 的文件布局与导出名散落在
 * 十几个文件里，core 一改名就是十几处改动。现在**只有本文件**知道 core 的布局，
 * core 侧的变动收敛到这一个文件。
 *
 * 为什么不改成「包名解析」（给 core 加 package.json，靠 workspaces 软链进 node_modules）：
 * Node 的原生类型剥离**拒绝执行 `node_modules` 下的 `.ts`**
 * （实测 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`，Node v24.23.0，
 * 探针见 `.probe/nm-probe/`，不进交付物），而本仓坚持「不打包、直接 `node` 跑 `.ts`」
 * ⇒ 改包名解析就必须先引入编译产物，那是**改打包方式**，超出「解耦」范围。
 * 故：保持相对路径，但收敛到唯一一处。
 *
 * 纪律：新增 core 能力时，**先在这里导出**，其它模块一律从 `./core.ts` 取，
 * 不许再出现 `core/src` 的相对路径引用。
 */

// 语料索引（Corpus 类 + 载入器）
export { Corpus, loadCorpus } from '../../core/src/index.ts';

// 契约层：chunk_id / 切块指纹 / 嵌入指纹
export { chunkId, chunkerFp, embedFp } from '../../core/src/contract.ts';
export type { EmbedSpec } from '../../core/src/contract.ts';

// 切块
export { chunkText } from '../../core/src/chunking.ts';

// 语料快照类型
export type { ChunkRecord, CorpusManifest } from '../../core/src/types.ts';

// 分片
export { shardChunkId, shardDomain, shardIndexOf } from '../../core/src/shard.ts';

// 召回评测口径（tools 用）
export { loadChunkTexts, recallSummary } from '../../core/src/recall.ts';
export type { GroundTruth, RecallKindSummary, RecallRow, RowMetrics } from '../../core/src/recall.ts';
