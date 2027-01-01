---
name: p2p-rag-peer
description: 在 libp2p-rag 项目里以 peer 节点身份接入 P2P 分布式 RAG 网络——持有语料对外提供检索（serve）、或作为客户端发起查询并读懂校验/副本/降级语义（query）。当需要「起一个节点」「让 Agent 接入这个 P2P 网络」「查某个域」「排查发现失败、embed_fp 不匹配、副本比对异常」时使用。
agent_created: true
---

> **本文件是本手册在仓库里的唯一一份**（位于 `docs/skill/p2p-rag-peer/`，便于与 `docs/` 其余文档一起评审）。
> 此前仓库里另有一份项目级 skill 原件 `.minimax/skills/p2p-rag-peer/`，已于第 25 轮删除，**不再维护第二份副本**。
> 命令行示例里的脚本路径按**本文件**的位置写（`docs/skill/p2p-rag-peer/scripts/embed-query.ts`）。

# 作为 peer 的 Agent 如何使用 p2p-rag

## 0. 先读这一节：能力边界

- **唯一入口是 CLI**：`node packages/node/src/cli.ts <子命令>`。本项目**没有 Web UI，也没有 MCP server 封装**（Phase 3 才规划，未实现）。不要去找 GUI 或 MCP 工具。
- **两个角色，进程形态不同**：
  - **持有者**：`serve` —— 常驻进程，持有若干「域」，被别的节点查询。
  - **查询者**：`query` —— **一次性进程**，跑完即退出；不是常驻服务。
- **另一套 CLI 是本地工具**：`node packages/core/src/cli.ts <verify|topk|id|chunk>`，用于语料自洽性校验、本地 top-k、算 chunk_id，与 P2P 网络无关。
- **失败必须显式**：`errors`（真失败）与 `warnings`（口径限制）分开打印；不存在「hits=[] 且 errors=[]」的静默空结果。`unanswered=true` 表示**没有任何 peer 应答**（含显式拒答），与「查到了但内容为空」是两回事。

| 子命令 | 作用 |
|---|---|
| `gen-corpus` | 生成合成语料（含 `query-vectors.json` 素材） |
| `gen-vector` | 从合成语料的素材导出查询向量文件 |
| `import` | **把第三方自带的 RAG 语料导入成合规快照**（records / docs 两种输入），见 §9 |
| `serve` | 启动节点：持有域、发公告、应答查询 |
| `query` | 查询某个域：发现持有者 → 扇出 → 合并 → 校验 |
| `demo` | 一条命令跑通本机双节点闭环（无需预置语料） |

## 1. 决策表：我想做什么 → 跑什么

| 目标 | 命令 | 前置 |
|---|---|---|
| 先看看整件事长什么样 | `node packages/node/src/cli.ts demo` | 无（自带临时语料） |
| 起一个持有语料的节点 | `serve --corpus 域名=目录 ...` | 语料目录（含 `manifest.json` + `chunks.jsonl`） |
| **把我自己的 RAG 语料挂上来** | `import --domain D --out 目录 --records f.jsonl`（或 `--docs 目录`） | 见 §9 |
| 查一个域 | `query --domain D --vector v.json ...` | 查询向量文件（带 `embed_fp`） |
| 造练习用语料 | `gen-corpus` → `gen-vector` | 无 |
| 校验语料自洽性 | `node packages/core/src/cli.ts verify <目录>` | 语料目录 |
| 排查副本/投毒行为 | `tools/replica-demo.ts`、`tools/poison-report.ts` | 见 `docs/p2p-rag-design.md` §5.4 |

## 2. 角色 A：作为持有者接入（serve）

### 2.1 选语料来源

| 来源 | 目录 | 域名 | embed_fp | 适用 |
|---|---|---|---|---|
| 合成（最快） | `gen-corpus --domain alpha --out .demo-run/alpha` | alpha | `989c6ed374d31491` | 练习、连通性验证 |
| 真实研报（592,354 段 / 512 维） | `corpus/yanbao-reports` | yanbao-reports | `7185f2b7763eacd3` | 生产语料；加载慢、内存大 |
| 分片（评测用） | `corpus/shards/s00..s07` | s00..s07 | 同上口径 | 复制/投毒实验 |
| **第三方自带语料** | `import --domain D --out 目录 --records/--docs` | 自定 | 由嵌入规格推导 | 外部 peer 接入，见 §9 |

**`--corpus` 的域名必须与语料 manifest 里的 `domain` 一致**，否则 serve 直接报错拒绝启动（`--corpus 域名与快照不一致`）。

### 2.2 起节点

```powershell
# 节点 A：持有 alpha + shared，shared 声明为副本组 "shared"
node packages/node/src/cli.ts serve `
  --corpus alpha=.demo-run/alpha `
  --corpus shared=.demo-run/shared `
  --port 9101 `
  --announce-interval 2000 `
  --replica-group shared

# 节点 B：持有 beta + shared，bootstrap 到 A
node packages/node/src/cli.ts serve `
  --corpus beta=.demo-run/beta `
  --corpus shared=.demo-run/shared `
  --port 9102 `
  --announce-interval 2000 `
  --replica-group shared `
  --bootstrap /ip4/127.0.0.1/tcp/9101
```

> **bootstrap 怎么写**：`--bootstrap` 接受**不带 peer id 的 TCP multiaddr**（如 `/ip4/127.0.0.1/tcp/9101`），实测可正常拨号与发现。
> 需要精确寻址时用全量 multiaddr `/ip4/127.0.0.1/tcp/9101/p2p/<真实 peer id>`，peer id 取自节点启动日志的 `[node] peer=...` 行。
> **切勿照抄占位符**（如 `<A>`、`<A 的 peer id>`）：那是文档标记，不是可解析的 peer id，原样传入会报 `Please pass a multibase decoder for strings that do not start with "1" or "Q"`，表现为两个 bootstrap 全拨号失败 → `candidates=0` → `unanswered=true`。

参数语义：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--corpus 域名=目录` | 无（必需） | 可重复；一个节点可持多域 |
| `--port` | 0（随机） | TCP 监听端口 |
| `--announce-interval` | 1000 ms | 公告周期。**客户端据此推导等待窗口**，调小能加速发现。第 26.5 轮由 30000ms 下调为 1000ms（冷发现预算 3s 内可完成） |
| `--bootstrap` | 无 | 引导节点 multiaddr，可重复 |
| `--replica-group` | `''`（未声明） | **内容组标识**，见 §5 |
| `--ip-colocation-penalty` | `off` | 同机多副本必须保持 `off`，见 §7 |
| `--allow-inconsistent-corpus` | 关 | **生产绝不可开**，它等于允许节点端出自相矛盾的语料（仅投毒实测用） |

启动后应看到：peer id、listen 地址、持有域列表、公告周期、IP 共址惩罚状态。

### 2.3 自检（持有者视角）

- 看到 `[pubsub] 收到公告 … from <peer> epoch=… chunks=…` ⇒ 已进入同一 gossipsub 域。
- 看不到公告但进程都在：多半是 `--ip-colocation-penalty` 没关（同机多副本被 gossipsub 罚成负分踢出 mesh）。症状是「进程都在、连接都通、收不到公告」。
- `js-libp2p` 3.x 必须显式配 `streamMuxers: [yamux()]`（已在 `node.ts` 配好；若自行改代码删掉，会报 `MuxerUnavailableError`，表现为连接能建但开不了流）。

## 3. 角色 B：作为查询者发起查询（query）

### 3.1 准备查询向量文件

必须是 JSON：`{"vector": [...], "embed_fp": "..."}`（也接受 `q` 作为向量字段名）。

**`embed_fp` 必须与服务端语料完全一致**，否则服务端以 `embed_fp_mismatch` 显式拒答。优先级：`--embed-fp` > 向量文件里的 `embed_fp` > 本地语料的指纹。

- **合成语料**：`gen-vector --corpus <目录> --topic N --out q.json`（`gen-vector` 只认 `gen-corpus` 生成的合成语料；真实语料目录里没有 `query-vectors.json`，跑它会得到一句明确报错）。
- **真实语料**：用本 Skill 自带的 `scripts/embed-query.ts` 造——它从 `manifest.json` 取 `dim`/`embed_fp`，用本地 ONNX 模型嵌入你的文本，写出同样格式。

```powershell
node docs/skill/p2p-rag-peer/scripts/embed-query.ts `
  --corpus corpus/yanbao-reports `
  --text "你要检索的问题" `
  --out .demo-run/q-real.json
```

嵌入口径是定案口径，别改：BAAI/bge-small-zh-v1.5 fp32 ONNX 本地目录、**先小写化再 NFD 去变音**（顺序不能换）、max_length=512、**CLS pooling**、L2 归一化、dim=512。模型目录**必须绝对路径**（transformers.js 会把相对路径当模型名去远程解析，报的却是 `tokenizer_config.json was not found`，极具误导性）。

### 3.2 发查询

```powershell
node packages/node/src/cli.ts query `
  --domain shared `
  --vector .demo-run/q-shared.json `
  --k 5 `
  --topic-wait 12000 `
  --timeout 10000 `
  --bootstrap /ip4/127.0.0.1/tcp/9101 `
  --bootstrap /ip4/127.0.0.1/tcp/9102
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `--domain` | 必需 | 目标域（明文域名，协议里走哈希） |
| `--vector` | 必需 | 查询向量文件 |
| `--k` | 5 | 期望条数（被 fail-closed 剔除后可能不足，见 §6） |
| `--response-mode` | `full` | `full` / `snippet` / `idscore`，见 §4 |
| `--topic-wait` | 3000 ms | 发现总预算；**超预算会显式告警**，不会静默当「找齐了」 |
| `--settle` | 1500 ms | 静默窗口下限；实际窗口 = `max(--settle, 观察到的公告周期)` |
| `--timeout` | 8000 ms | 单个 peer 的请求超时 |
| `--embed-fp` | — | 显式指定查询侧指纹（纯客户端必填或向量文件里带） |
| `--bootstrap` | 无 | 引导节点，可重复 |
| `--fail-open` | 关 | 退回改造前口径（只报不改），仅用于对照测量 |
| `--self-match-threshold` | 0.99 | 自我匹配阈值（fail-closed 判据之一） |
| `--fail-closed-on-divergence` | 关 | 集合分歧时是否也剔除（默认只告警） |
| `--corpus` | 无 | 查询进程也可本地持语料（用于回落 embed_fp） |

**发现必须等稳定窗口**：客户端不能「一收到第一条公告就返回」，必须等到路由表静默一个完整公告周期（`max(--settle, 公告周期)`）。过早返回只会问到一个 peer，去重/多副本场景必然漏掉其他持有者。

## 4. 响应模式怎么选

| 模式 | 线上内容 | 字节 | 内容级校验 | 何时用 |
|---|---|---|---|---|
| `full`（默认） | 完整原文 | 最大 | **有**（用原文重算 chunk_id） | 需要展示原文、需要最强校验 |
| `snippet` | 原文摘要（≤300 UTF-8 字节，按码点切、不劈代理对） | 中 | **无** | 要给用户看一点内容、能接受无法重算 chunk_id |
| `idscore` | 只回 id + score（原文不出域） | 最小 | **无** | 只做排序/去重，不出原文 |

降级模式**没有内容级防线**：命中集合的完整性只由**回执签名**覆盖。每个降级 peer 会产生一条 warning（`响应模式 … 未携带完整原文，N 条命中**未做**内容级校验`），命中行 `content_verified=false`。不要把 `content_verified=false` 的结果当成「已验证」。

`full` 是缺省值，且**缺字段时服务端维持旧行为**（回原文）——协议向后兼容，老客户端不受影响。

## 5. 副本组与副本交叉比对

`--replica-group` 标识的是**内容组**，不是副本序号：

- 持有**完全相同内容**的两个节点填**同一个**组标识（如都填 `shared`）。
- 填成 `s00@r0` / `s00@r1` 会让组内只剩 1 个成员 ⇒ **跨副本比对永远不触发**。
- 未声明（空）的 peer 只参与分数一致性比对，不参与集合一致性比对，**不报错**。

比对逻辑（同 `embed_fp`、同查询向量 ⇒ 同一 chunk 的余弦分必须一致）：

- **分数不一致** ⇒ 副本的向量/内容被改过 ⇒ 记 **error**。
- **命中集合不一致** ⇒ 少报信号（`root`/`chunk_count` 只是自述弱承诺）⇒ 记 **warning**。
- 命中行 `replicas=N` = 有几个 peer 返回了这条；`replica_confirmed=true` = 该 chunk 未参与分数冲突。

## 6. fail-closed 语义（检出即剔除）

默认开启：判为可疑的命中**直接剔除**，明细进 `[filtered]`；被篡改副本的「假高分」进 `[rescored]`（降权、保留诚实副本的分数）。

- 剔除后不足 k 条会**显式告警**（`fail-closed 剔除可疑命中后只剩 N 条（请求 k 条）`）——这是「宁可少召回、不可错召回」的代价，不是静默少报。
- `--fail-open` 退回旧口径，仅用于对照测量，不要在生产用。
- **重要边界（第 17 轮实测结论）**：整域被控（同一域所有副本都被篡改）时，fail-closed 的三条判据会逐条退化，**退化为 fail-open**。因此 peer 侧**不能假设「副本交叉比对一定有效」**；`root`/`chunk_count` 是作者自述的弱承诺，不能当完整性证明。

## 7. 输出逐行解读

| 行前缀 | 含义 | 异常时怎么办 |
|---|---|---|
| `[query]` | 域、域哈希、响应模式 | 模式与预期不符 → 检查 `--response-mode` |
| `[fail-closed]` | 剔除策略与阈值 | 显示「关」→ 有人加了 `--fail-open` |
| `[discovery] routePeers=… dhtPeers=… candidates=…` | 公告平面 / DHT 平面 / 候选并集 | `candidates=0` → 没发现持有者，见 §8 |
| `[discovery] 观察到的公告周期=… 等待窗口=… 路由表已静默=…` | 实际等待窗口 | `路由表已静默=false` → 预算不够，`--topic-wait` 调大 |
| `[route] / [dht]` | 具体发现的 peer | DHT 有而 route 没有 ⇒ 公告滞后/丢失 |
| `[peer] <peer> <status> hits=N` | 每 peer 结果；status ∈ ok/timeout/error/rejected | `rejected` ⇒ 显式拒答（带错误码），不是「没内容」 |
| `[error]` | **真失败**：拒答、超时、验签失败、篡改剔除、fail-closed 剔除 | 必须处理，不能忽略 |
| `[warning]` | **口径限制**：未做内容级校验、集合分歧、降级、未静默 | 读明白再决定是否可信 |
| `[unanswered]` | true = 没有任何 peer 应答 | true ⇒ 这次查询完全失败 |
| `[replica] 可比对组数=… 多副本命中=… 单副本命中=… 分数冲突=… 集合分歧=… 同分簇=… 降级=…` | 副本分析汇总 | `可比对组数=0` ⇒ 组标识没对齐（§5） |
| `[filtered]` | 被剔除的可疑命中及原因 | 原因 ∈ content_mismatch / score_conflict / self_match / set_divergence_extra |
| `[rescored]` | 被降权（假高分剔除、诚实分数保留）命中 | 同上 |
| `#N score=… replicas=… replica_confirmed=… receipt=… content_verified=… <chunk_id>` | 最终命中行 | `receipt=false` ⇒ 回执验签失败；`content_verified=false` ⇒ 该模式无法做内容级校验 |
| `[metrics]` | bytes_down/up、peer p50/p95、query p95、discovery p95 | `discovery_p95` 占比高 ⇒ 发现是瓶颈，不是检索 |

## 8. 故障速查

| 症状 | 最可能原因 | 处置 |
|---|---|---|
| `candidates=0`，无 peer | 没 bootstrap / 公告周期太长 / `--ip-colocation-penalty` 没关 | 加 `--bootstrap`；调小 `--announce-interval`；确认同机多副本时惩罚为 off |
| peer 全部 `rejected` + `embed_fp_mismatch` | 查询侧与语料侧口径不同 | 对齐 `embed_fp`（`--embed-fp` 或向量文件里带）；真实语料用 `scripts/embed-query.ts` |
| `domain_not_served` | 该 peer 不持这个域 | 正常（候选来自并集），不是故障 |
| 收到公告但 `可比对组数=0` | `--replica-group` 填成了副本序号 | 两端填**同一个**内容组标识 |
| `content_verified=false` | 用了 snippet/idscore | 想要原文校验就切 `full` |
| 命中不足 k 条 | fail-closed 剔除 | 看 `[filtered]`/`[rescored]` 明细，这是设计行为 |
| `MuxerUnavailableError` | 丢了 `streamMuxers: [yamux()]` | 恢复该配置 |
| `tokenizer_config.json was not found` | 模型目录传了相对路径 | 传**绝对路径** |
| `本地模型目录不存在或不是目录` / 目录里没有 `tokenizer.json` | 模型还没取下来 | 仓库根目录跑 `node tools/fetch-model.ts`（唯一入口，会校验哈希并自检），再把绝对路径给 `--model-dir` |

## 9. 第三方 peer 自带语料接入（一步一步）

> 场景：别人要用**自己的 RAG 语料**（不是 yanbao）在这张 P2P 网上开一个 `serve`。
> 仓库原先只有 `export_corpus.py`（只吃 yanbao 的 SQLite）和 `gen-corpus`（合成语料），
> 外部 peer **没有任何受支持的路径**把自有语料变成合规快照 —— `import` 子命令补上了这一段。

### 9.1 三条硬约束（先记住，后面每一步都对应它们）

1. **快照必须自洽**：manifest 要有 `chunker_fp` + `chunk_size` + `chunk_overlap`；
   `chunk_id` 必须由 `chunkId(domain, normalize(text), embed_fp)` 重算。
   缺切块参数或 id 对不上 ⇒ **serve 拒绝启动**（不是"带着问题跑起来"）。
2. **跨 peer 检索的前提是 `embed_fp` 一致**：服务端指纹不符 ⇒ `embed_fp_mismatch` 显式拒答；
   客户端**本地语料的 embed_fp 集合会过滤掉异指纹持有者的公告**（`--embed-fp` 绕不过）。
3. **无向量必须显式拒答**：`has_vectors=false` 的快照允许节点启动，但任何检索都会被
   `no_vectors` 拒答 —— 不会静默返回空命中。

### 9.2 第 1 步：定域名与嵌入口径

- **域名**：自己定（例如 `acme-rag-v1`）。域参与 `chunk_id` 哈希 ⇒ **换域就换 id**，
  别拿一个域名的快照改 `domain` 字段去冒充另一个域。
- **嵌入口径**：`embed_fp = sha256("model|version|quant|dim|norm")` 前 16 位十六进制。
  `import` 会按你给的 `--embed-model/--embed-version/--embed-quant/--embed-dim/--embed-norm`
  自动推导，**不接受手工指定 `embed_fp`**（避免名义与实际口径脱节）。
  - 用仓库自带 bge 口径（`BAAI/bge-small-zh-v1.5` / `v1.5` / `fp32` / `512` / `l2`）
    ⇒ `embed_fp=7185f2b7763eacd3`，与 `corpus/yanbao-reports` **同一指纹** ⇒
    持有 yanbao 语料的客户端也能发现你这个 peer（实测过）。
  - 用自家模型 ⇒ 指纹必然不同，**查询方必须换用同一口径产查询向量**。

### 9.3 第 2 步：导入（两种输入形态，二选一）

**A. records 模式** —— 你自己切好块、自己有向量（自家嵌入模型）：

```powershell
# records.jsonl 每行：{"text": "...", "vector": [ ... ], "source": { ... }}
node packages/node/src/cli.ts import `
  --domain acme-rag-v1 `
  --out corpus/acme-rag-v1 `
  --records path/to/records.jsonl `
  --embed-model acme-embed-v1 --embed-version 1.0.0 --embed-quant fp32 --embed-dim 512 --embed-norm l2 `
  --chunk-size 512 --chunk-overlap 64
```

- `vector` 可选（`--embed-dim` 决定维度，维度不符会**显式报错并指出第几条**）。
- 向量未 L2 归一化 ⇒ 自动归一化，并在 `manifest.warnings` 里留下偏差记录。
- ⚠️ **诚实边界**：records 模式**不重新切块**，所以 `--chunk-size/--chunk-overlap`
  只是「声明值」，工具无法校验它与你的真实切块是否一致 —— 这条会被写进
  `manifest.warnings`，不要把声明当成已验证。

**B. docs 模式** —— 你只给原始文档（`.md` / `.txt`），工具切块：

```powershell
node packages/node/src/cli.ts import `
  --domain acme-docs-v1 `
  --out corpus/acme-docs-v1 `
  --docs path/to/docs `
  --model-dir <仓库绝对路径>\models\bge-small-zh-v1.5 `
  --embed-model BAAI/bge-small-zh-v1.5 --embed-version v1.5 --embed-quant fp32 --embed-dim 512 --embed-norm l2
```

- 切块用仓库的 chunker-v1（码点长度 512 / 重叠 64，标点优先断句）。
- `--model-dir` 必须是**绝对路径**（相对路径会被 transformers.js 当模型名去远程解析，
  报的却是 `tokenizer_config.json was not found`）。
- 省略 `--model-dir` ⇒ 产出**无向量**快照（节点能起，检索被显式拒答）。

两种模式都会：重算 `chunk_id` → 推导 `embed_fp`/`chunker_fp` → 写 `manifest.json` +
`chunks.jsonl` → **按服务端加载路径重新读一遍做自检**（不自检就交付 = 把可能不自洽的
快照推给别人踩坑）。

### 9.4 第 3 步：校验（可选但建议）

```powershell
node packages/core/src/cli.ts verify corpus/acme-rag-v1
# 期望：chunks=N embed_fp_mismatch=0 id_mismatch=0 chunker_fp_mismatch=false manifest_mismatch=0（exit 0）
```

### 9.5 第 4 步：开 `serve`

```powershell
node packages/node/src/cli.ts serve `
  --corpus acme-rag-v1=corpus/acme-rag-v1 `
  --port 9105 `
  --announce-interval 2000
```

`--corpus` 的域名必须与 manifest 里的 `domain` 一致，否则拒绝启动。
一个节点可以同时持多个域（**不同域可以用不同嵌入模型**，实测一个节点同时持
`acme-rag-v1` 与 `globex-rag-v1` 互不影响）。

### 9.6 第 5 步：查询方怎么查

```powershell
# 纯客户端（不挂本地语料）：向量文件里带 embed_fp 即可
node packages/node/src/cli.ts query `
  --domain acme-rag-v1 `
  --vector q.json `
  --k 3 --topic-wait 12000 --timeout 10000 `
  --bootstrap /ip4/127.0.0.1/tcp/9105
```

- **查询向量必须与服务端同口径**：仓库 bge 口径用 `scripts/embed-query.ts` 生成；
  自家模型用自己的嵌入器生成同格式 `{"vector": [...], "embed_fp": "..."}`。
- **客户端不要挂异指纹的本地语料**：客户端本地语料的 `embed_fp` 集合会把异指纹持有者的
  公告**直接丢弃**（日志：`[pubsub] 丢弃公告：embed_fp 不匹配`），
  结果是 `candidates=0` + `域 X 没有可用 peer` + `unanswered=true`。
  `--embed-fp` 只影响请求体，**不能解除这个过滤**。
- 实测过的三种结局：
  - 同指纹 ⇒ `ok hits=N`，命中行 `receipt=true content_verified=true`；
  - 指纹不符（服务端侧）⇒ `rejected hits=0 embed_fp_mismatch: ...` + `[error]`；
  - 无向量语料 ⇒ `rejected hits=0 no_vectors: ...` + `[error]`。

### 9.7 第三方接入常见故障

| 症状 | 原因 | 处置 |
|---|---|---|
| serve 报 `manifest 与实际内容不一致：缺少 chunker_fp / chunk_size / chunk_overlap` | 手写 manifest 漏了切块参数 | 用 `import` 重新生成，别手写 |
| serve 报 `id_mismatch` | `chunk_id` 没按 `chunkId(domain, normalize(text), embed_fp)` 重算 | 同上；域改了 id 就得重算 |
| `candidates=0` + `丢弃公告：embed_fp 不匹配` | 客户端挂了异指纹本地语料 | 客户端不挂本地语料，或挂同指纹的 |
| peer 全部 `rejected` + `embed_fp_mismatch` | 查询向量口径与语料不一致 | 对齐 `embed_fp`（不是对齐维度就够） |
| `rejected hits=0 no_vectors` | 快照没向量 | docs 模式补 `--model-dir` 重新导入 |
| `向量维度不一致` 导入报错 | `--embed-dim` 与实际向量维度不符 | 改 `--embed-dim` |



- `references/protocol.md` —— 协议字段、错误码、公告字段、chunk_id/embed_fp 计算。
- `references/troubleshooting.md` —— 逐条踩坑与实测过的解法。
- 仓库内 `docs/p2p-rag-design.md`（§4 架构 / §5.1 嵌入一致性 / §5.2 响应模式 / §5.4 投毒与少报 / §7.3 实测）与 `docs/progress.md`（逐轮台账）。
