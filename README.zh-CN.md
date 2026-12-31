# libp2p-rag

[![CI](https://github.com/openroc/libp2p-rag/actions/workflows/ci.yml/badge.svg)](https://github.com/openroc/libp2p-rag/actions/workflows/ci.yml)

> **中文（本文件） | [English (README.md)](README.md)**

**P2P 分布式 RAG 与私有知识共享**：多个 peer 各自持有私有语料，通过 libp2p 组网互相提供检索，
客户端跨域扇出查询、合并去重、逐条校验，全程**不经过中心服务器**。

> 想「作为 peer 把自己的语料挂上来」或「发起一次查询」，直接看
> **`.minimax/skills/p2p-rag-peer/SKILL.md`**（项目级 skill：决策表 + serve/query 全流程 + 输出解读 + 故障速查）。
> 同一份手册在仓库里的**可读副本**在 `docs/skill/p2p-rag-peer/`（原件与副本须同步维护）。

---

## 能做什么

| 能力 | 说明 |
|---|---|
| **持有并提供语料**（`serve`） | 一个节点可同时持多个域；语料快照入库前**逐条自检**，不自洽就拒绝启动 |
| **跨 peer 检索**（`query`） | 客户端跨域扇出到多个持有者，合并去重后本地重排取 top-k |
| **无中心发现** | gossipsub 签名公告 + LAN DHT 双平面，候选集 = 两平面并集 |
| **结果可校验** | 逐条重算 `chunk_id`（内容级校验）+ 回执签名（命中集合完整性），被篡改的命中丢弃并报错 |
| **副本冗余与交叉比对** | 同一语料多副本持有，客户端比对跨副本分数冲突 / 集合分歧 / 同分簇 |
| **fail-closed 投毒抵抗** | 检出可疑命中**直接剔除**（默认开），只认三类物理判据 |
| **三档响应模式** | `full`（回原文）/ `snippet`（≤300B 摘要）/ `idscore`（只回 id+score，原文不出域） |
| **自带语料接入**（`import`） | 把第三方 RAG 语料（自带向量或原始文档）变成合规快照 |
| **降级语义显式化** | `degraded`（部分应答）/ `unanswered`（无人应答）/ 显式拒答三者严格区分 |

**贯穿全项目的一条硬口径**：**不允许出现 `hits=[]` 且 `errors=[]` 的静默空结果**。
「看不见」≠「没有」—— 每个失败都有错误码，每条告警都单独暴露。

---

## 快速开始

### 环境要求

- Node.js **≥ 24**（推荐；`node file.ts` 直接跑 `.ts` 依赖**类型剥离默认开启**——
  22.6 需显式加 `--experimental-strip-types`；`package.json` 的 `engines` 写的是 `>=22.6.0`）
- 仓库根目录执行 `npm install`（`packages/node` 依赖 libp2p 与 `@huggingface/transformers`）
- Python **≥ 3.10**（只用于 Python 侧契约测试 `npm run test:py`）

### 取模型 —— 唯一入口

嵌入模型（约 90 MB）**不入库**（`models/` 在 `.gitignore` 里）。用这一条命令取：

```bash
node tools/fetch-model.ts
```

它把 `BAAI/bge-small-zh-v1.5` 的 fp32 ONNX 快照下到 `models/bge-small-zh-v1.5`，逐文件校验 SHA256，
然后**真的把模型跑起来**验一遍（探针向量哈希与 `embed_fp` 都有钉死的基准值）。
端点顺序是 `HF_ENDPOINT` → `https://huggingface.co` → `https://hf-mirror.com`，**逐文件回退** ——
国内直连 `huggingface.co` 经常超时。

常用参数：`--out <dir>`（下到别处）、`--verify-only`（只校验已有快照不下载）、
`--force`（强制重下）、`--no-self-check`（跳过「真跑一遍」）。

> **不要**自己去网页下模型。上游仓 `BAAI/bge-small-zh-v1.5` **根本没有 `onnx/` 目录**；
> 而 quantized / fp16 的 ONNX 变体产出的向量和语料快照对不上 ——
> 指纹名义相同、口径不同，正是本项目要防的头号静默故障。
> `tools/fetch-model.ts` 钉死 fp32 变体，哈希对不上就报错。

### 30 秒跑通一个闭环

```bash
# 一条命令跑通：公告 → 发现 → 查询 → 校验
node packages/node/src/cli.ts demo --chunks 200 --dim 64
```

### 手工起两个节点

```bash
# 造两份合成语料
node packages/node/src/cli.ts gen-corpus --domain alpha --out corpus/demo-alpha --chunks 500 --dim 512
node packages/node/src/cli.ts gen-corpus --domain beta  --out corpus/demo-beta  --chunks 500 --dim 512

# 起节点（先起 A，再让 B bootstrap 到 A）
node packages/node/src/cli.ts serve --corpus alpha=corpus/demo-alpha --port 9001 --announce-interval 2000
node packages/node/src/cli.ts serve --corpus beta=corpus/demo-beta  --port 9002 --bootstrap /ip4/127.0.0.1/tcp/9001
```

启动后应看到：`[node] peer=<peer id>`、`[node] listen /ip4/127.0.0.1/tcp/9001/p2p/<peer id>`、
`[node] 持有域：alpha`、公告周期与共址惩罚状态。

### 发一次查询

```bash
# 从语料目录导出查询向量（同时带出 embed_fp）
node packages/node/src/cli.ts gen-vector --corpus corpus/demo-alpha --topic 0 --out corpus/q.json

# 独立 query 进程
node packages/node/src/cli.ts query --domain alpha --vector corpus/q.json \
  --bootstrap /ip4/127.0.0.1/tcp/9001 --settle 1500 --topic-wait 5000
```

输出形如：

```
[discovery] routePeers=1 dhtPeers=1 candidates=1
[peer] 12D3Koo… ok hits=3
[unanswered] false
[metrics] queries_sent=1 ok=1 rejected=0 timeout=0 error=0 bytes_down=…
#1 score=0.98 receipt=true content_verified=true c48c2c7a…
```

> **`--bootstrap` 不必带 peer id**（`/ip4/127.0.0.1/tcp/9001` 即可）。
> 要精确寻址时补 `/p2p/<真实 peer id>`，peer id 取自 serve 日志的 `[node] peer=...` 行。
> **切勿照抄文档里的占位符**（`<A>`、`<peerId>`）—— 那不是合法 peer id，会导致拨号全失败。

### 把自己的 RAG 语料挂上来

第三方 peer 用**自己的** RAG 语料开一个 serve，两种输入形态：

```bash
# ① records 模式：自己切好块 + 自带向量（自家嵌入模型）
node packages/node/src/cli.ts import --domain acme-rag-v1 --out corpus/acme-rag-v1 \
  --records my-records.jsonl \
  --embed-model acme-embed-v1 --embed-version 1.0.0 --embed-quant fp32 --embed-dim 512 --embed-norm l2

# ①' docs 模式：只给原始文档（.md/.txt），工具切块并可用本地模型补向量
node packages/node/src/cli.ts import --domain acme-docs-v1 --out corpus/acme-docs-v1 \
  --docs ./my-docs --model-dir "$(pwd)/models/bge-small-zh-v1.5"

# ② 校验（可选但建议）
node packages/core/src/cli.ts verify corpus/acme-rag-v1

# ③ 开节点：域名必须与 manifest 里的 domain 一致
node packages/node/src/cli.ts serve --corpus acme-rag-v1=corpus/acme-rag-v1 --port 9105 --announce-interval 2000
```

导入工具的口径是**写死**的，不给「手工指定 id/fp」的口子：
`chunk_id` 一律重算、`embed_fp` 一律由嵌入规格推导、`chunker_fp` 一律由切块参数推导；
向量必须 L2 单位向量（超差显式归一化并留 warning）；写盘后**按服务端加载路径自检**，不自检就报错退出。

**三条硬约束**（实测确认）：

1. **快照必须自洽** —— 缺切块参数或 chunk_id 对不上 ⇒ 拒绝启动。
2. **跨 peer 检索的前提是 `embed_fp` 一致** —— 客户端挂异指纹本地语料会**直接丢弃**对方公告，
   `--embed-fp` 只进请求体，**绕不过**。
3. **无向量语料显式拒答**（`no_vectors`），不返回静默空命中。

查询方注意事项：**查询向量必须与服务端同一 `embed_fp`**；
客户端**不要挂异指纹的本地语料**。完整步骤见 SKILL.md **§9**。

---

## 命令行参考

### `packages/node/src/cli.ts`（节点侧）

| 子命令 | 作用 |
|---|---|
| `demo` | 一条命令跑通双节点闭环（合成语料 → 公告 → 发现 → 查询 → 校验） |
| `serve` | 起一个持有者节点：`--corpus 域名=目录`（可重复）`--port` `--announce-interval` `--replica-group` `--bootstrap` `--ip-colocation-penalty` `--allow-inconsistent-corpus` |
| `query` | 发一次查询：`--domain` `--vector` `--k` `--response-mode` `--bootstrap` `--settle` `--topic-wait` `--timeout` `--embed-fp` `--fail-open` `--self-match-threshold` `--fail-closed-on-divergence` |
| `import` | 把外部语料变成合规快照：`--records` 或 `--docs` 二选一 + `--embed-*` + `--chunk-size/--chunk-overlap` + `--model-dir` |
| `gen-corpus` | 造确定性合成语料（测试/演示用） |
| `gen-vector` | 从**合成**语料目录导出查询向量（真实语料不适用，见下） |

### `packages/core/src/cli.ts`（语料侧）

| 子命令 | 作用 |
|---|---|
| `verify` | 校验快照自洽（逐条重算 `chunk_id` + manifest 一致性），不自洽退出码 1 |
| `topk` | 本地检索 top-k（不需要网络） |
| `id` / `chunk` | 由 id / 位置取内容（调试用） |

### 关键参数语义

| 参数 | 属于 | 默认 | 含义 |
|---|---|---|---|
| `serve --announce-interval` | 节点侧 | 30000ms | 本节点的公告周期，写进公告 `announce_interval_ms`，客户端据此推导等待窗口 |
| `query --settle` | 客户端侧 | 1500ms | 路由表静默窗口**下限**（不是最终值） |
| `query --topic-wait` | 客户端侧 | 3000ms | 发现总预算（超时上限） |
| `query --response-mode` | 客户端侧 | `full` | `full` / `snippet` / `idscore`；非法值**显式报错退出**，不静默回落 |

实际等待窗口 = `max(--settle, 公告平面上观察到的最大公告周期)`。
所以调小 `--settle` 不会让查询变快；`--topic-wait` 不得小于公告周期，否则会被告警点名。

> `gen-vector` **只适用于 `gen-corpus` 生成的合成语料**（需要语料目录里的 `query-vectors.json`）。
> 真实研报语料请用 skill 自带的 `scripts/embed-query.ts`（从 manifest 取 `dim` + `embed_fp`，不自己编）；
> 对合成语料目录跑 `gen-vector` 会**带上下文地报错并退出码 1**。

---

## 嵌入口径（定案，不要改）

TS 侧跑**同一个模型** `BAAI/bge-small-zh-v1.5`（本地 fp32 ONNX，禁止联网），
口径 = **先小写化** → NFD 去变音符号 → `max_length=512` 截断 → **CLS pooling** → L2 归一化 → dim=512。

最容易踩的一步是**小写化**：sentence-transformers 读 `sentence_bert_config.json` 的 `do_lower_case: true`，
而官方 `tokenizer_config.json` 写的是 `false` —— 不显式小写化，向量对不上，而且**不报错**
（实测余弦仍有 0.94~0.99，看着像「差不多」）。小写化后 ≤512 token 的 chunk 余弦**精确等于 1.000000**。

模型目录**必须绝对路径**（transformers.js 会把相对路径当模型名去远程解析，
报的却是 `tokenizer_config.json was not found`，极具误导性）。

**跨 peer 检索的前提是 `embed_fp` 一致** —— 它由「型号 | 版本 | 量化 | 维度 | 归一化」派生，
光对齐维度不够。

---

## 目录结构

```
packages/core/                 语料与契约内核（零第三方依赖）
  src/contract.ts              归一化 / embed_fp / chunk_id / chunker_fp
  src/chunking.ts              切块（yanbao 切块器的等价移植，Unicode 码点语义）
  src/index.ts                 语料快照加载（流式）/ 自洽校验 / top-k
  src/shard.ts                 语料分片口径（info_code → 域，重算 chunk_id）
  src/recall.ts                三口径召回统计（严格 id / 分母修正 / 文本等价，共享纯函数）
  src/cli.ts                   verify | topk | id | chunk
packages/node/                 P2P 节点运行时
  src/protocol.ts              /p2p-rag/search/1.0.0 协议、消息编解码、错误码
  src/advert.ts                公告构造 / 解析 / 冒名检测
  src/node.ts                  节点运行时（gossipsub + LAN DHT + 查询协议）
  src/client.ts                扇出 / 合并 / 去重 / 回执与内容校验 / 热路径路由缓存
  src/replica.ts               跨副本交叉比对 + fail-closed 剔除判据（纯函数）
  src/embed.ts                 嵌入定案实现（bge-small-zh-v1.5 本地 ONNX）
  src/import_corpus.ts         通用语料导入（第三方自带语料 → 合规快照）
  src/metrics.ts               客户端埋点（请求数 / 上下行字节 / 各阶段耗时 / p95）
  src/cli.ts                   demo | serve | query | import | gen-corpus | gen-vector
tools/                         语料工厂、评测器、报告工具（见 docs/experiments.md）
  fetch-model.ts               取嵌入模型快照（唯一入口）+ 哈希校验 + 自检
fixtures/                      双侧共享的测试向量（test-vectors / chunk-parity / chunk-fuzz）
.minimax/skills/p2p-rag-peer/  **peer 侧接入手册原件**（SKILL.md + protocol.md + troubleshooting.md；模型侧自动加载）
docs/skill/p2p-rag-peer/       同一份手册的**仓库内副本**（与原件同步维护）
docs/                          设计、进度、实测、评测手册（见下）
libp2p-notes/                  上游 libp2p 文件的参考拷贝（见 NOTICE.md）
LICENSE / NOTICE.md            MIT 许可证 / 第三方出处声明
```

---

## 文档索引

> 下表列出的文档**均为中文**，英文版见 `README.md`（本文件是英文版的完整中文对照）。

| 文件 | 内容 |
|---|---|
| **`.minimax/skills/p2p-rag-peer/SKILL.md`** | **peer 侧接入手册（原件，模型侧自动加载）**：能力边界 → 决策表 → serve 流程 → query 流程 → 输出逐行解读 → 故障速查 |
| `docs/skill/p2p-rag-peer/` | 同一份手册的**仓库内副本**（SKILL.md + protocol.md + troubleshooting.md + embed-query.ts），便于与 `docs/` 一起评审；**与原件须同步维护** |
| `.minimax/skills/p2p-rag-peer/references/protocol.md` | 协议字段表、六个错误码、公告字段、指纹计算式 |
| `.minimax/skills/p2p-rag-peer/references/troubleshooting.md` | 发现类 / 口径类 / 副本类 / 安全边界 / Windows 命令层面的「症状 → 原因 → 处置」 |
| `docs/p2p-rag-design.md` | 主设计文档（方案 / 协议 / 路线图 / Kill Criteria） |
| `docs/contracts/retrieval-contract.md` | 跨语言共享契约（TS ↔ Python 的唯一对齐依据） |
| `docs/progress.md` | 开发进度跟踪表（每轮工作更新一次） |
| `docs/results.md` | 各阶段实测数字汇总（召回 / 延迟 / 字节 / 降级 / 投毒） |
| `docs/caveats.md` | **口径陷阱与重要提醒**（报数怎么带口径、fail-closed 的适用边界、红线） |
| `docs/experiments.md` | 评测与实验手册（开发者向：造语料 / 造评测集 / 跑评测 / 造攻击） |

---

## 开发

```bash
npm install
npm run check          # 类型检查 + 全量测试一条龙
npm test               # TS 全量测试（99/99）
npx tsc --noEmit       # 类型检查（0 错误）
npm run test:py        # Python 侧契约测试（9/9）
npm run fetch-model    # 取嵌入模型快照（见「取模型 —— 唯一入口」）
```

TS 侧以 Node 24 原生的**类型剥离**执行（`node file.ts`，不产编译产物），
因此 tsconfig 开了 `erasableSyntaxOnly: true` —— 禁止 enum / 参数属性 / namespace 等
Node 类型剥离跑不了的语法，保证「tsc 通过」= 「Node 真能跑」。

> 评测与实验流程（造语料、造评测集、跑投毒实验、汇总报告）见 **`docs/experiments.md`**。

---

## 已知边界

- **未做**：capability token 授权、跨 NAT / relay v2、Tier1 隐私层、≥50 节点规模化、审计流水、Phase 3 计量结算与 MCP 封装。
- **规模**：全量语料 592,354 chunk × 512 维在 TS 侧是**全量向量常驻内存**（≈1.2 GB），
  已超出 Tier0 舒适区；全量规模落地依赖 Tier1（IVF-PQ），目前建议先用 `--limit` 做子集验证。
- **安全边界**：投毒抵抗在 `full` 响应模式下成立；`snippet`/`idscore` 下原文不出域，
  内容级校验整条缺席，**「看不见」≠「没有」**。详见 `docs/caveats.md`。

---

## 社区

| 去处 | 用途 |
|---|---|
| [Discussions](https://github.com/openroc/libp2p-rag/discussions) | 提问、场景分享、协议级设计讨论 |
| [Issues](https://github.com/openroc/libp2p-rag/issues) | Bug 与功能建议（有模板） |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | 开发环境、PR 必过的检查、以及**不可让步**的几条硬规矩（英文） |
| [`SECURITY.md`](SECURITY.md) | 如何私下报告安全问题、以及明确不在范围内的事（英文） |
| [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) | 社区行为准则（英文） |

---

## 许可证

**MIT** —— 见 [`LICENSE`](LICENSE)。

`libp2p-notes/` 下是**上游 libp2p 文件的拷贝**（gossipsub 规范、gossipsub 源码、kad-dht README），
它们**保留各自上游的许可**（MIT OR Apache-2.0），本仓库代码**不引用**它们，
出处见 [`NOTICE.md`](NOTICE.md)。
