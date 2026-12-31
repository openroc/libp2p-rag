# 踩坑与排查清单（p2p-rag peer 侧）

全部条目都来自本仓库实测或源码注释，不是推测。

## A. 发现类：连不上 / 找不到持有者

### A1. 进程都在、连接都通，但**收不到公告**
- **原因**：同机多副本触发 gossipsub 的 IP 共址惩罚 → 权重被罚成负分 → 节点被踢出 mesh。
- **症状特点**：不是「连不上」，而是「连上了但 gossipsub 不传」。
- **解法**：同机部署必须 `--ip-colocation-penalty off`（**这已是默认值**，但显式写出来更保险）。同一 NAT 出口的合法节点同理。
- 相关代码：`packages/node/src/node.ts`（`ipColocationPenalty` → `scoreParams: { IPColocationFactorWeight: 0 }`）。

### A2. `MuxerUnavailableError: Connection is not multiplexed`
- **原因**：js-libp2p 3.x 不再自带默认流复用器。
- **解法**：显式配 `streamMuxers: [yamux()]`（已配在 `node.ts`）。
- **误导性**：连接能建立，但开不了流 ⇒ 表现为「节点在线却什么也做不了」。

### A3. `candidates=0`（`[discovery]` 行）
按顺序排查：
1. 查询进程有没有 `--bootstrap`？纯 gossipsub 场景至少要有引导节点。
2. 持有方的 `--announce-interval` 是不是太大（默认 30000 ms）？调小能显著加速发现。
3. `--topic-wait` 够不够（默认 3000 ms）？不够会显式告警「路由表未静默」。
4. 是不是 A1 的共址惩罚？

### A3b. `[bootstrap] 拨号失败 … Please pass a multibase decoder for strings that do not start with "1" or "Q"`
- **症状**：所有 bootstrap 都拨号失败 → `routePeers=0 dhtPeers=0 candidates=0` → `[error] 域 X 没有可用 peer` + `unanswered=true`。
- **原因**：把文档里的**占位符**（`<A>`、`<B>`、`<A 的 peer id>`）原样当 peer id 传进去了。尖括号内容不是合法 peer id，multibase 解不开。
- **解法**：**bootstrap 不用带 peer id**——写 `/ip4/127.0.0.1/tcp/9101` 即可（实测 `candidates=2`、命中正常）。要精确寻址就补 `/p2p/<真实 peer id>`，peer id 从节点启动日志的 `[node] peer=...` 行复制。
- 顺带：这正是 fail-closed 的正确表现——没有静默返回 `hits=[]`，而是明确报「没有可用 peer」并置 `unanswered=true`。

### A4. 「一收到第一条公告就返回」导致漏掉持有者
- **规则**：客户端必须等到路由表静默一个完整公告周期（`max(--settle, 公告周期)`）。
- **为什么**：各持有者按自己的周期重发公告，到达时刻不同。过早返回 ⇒ 只问到一个 peer ⇒ 去重/多副本场景漏掉其余持有者。
- **症状**：`[discovery] routePeers=1` 而你明明起了两个节点。

### A5. `路由表已静默=false`
- 预算内没等到静默窗口 ⇒ **可能漏掉尚未公告的持有者**。客户端会显式告警，不会静默当「找齐了」。
- **解法**：调大 `--topic-wait`（例如 12000）。

## B. 口径类：结果看起来不对

### B1. peer 全部 `rejected` + `embed_fp_mismatch`
- **原因**：查询侧指纹与服务端语料指纹不同。**这是头号静默故障源**（名义相同、实际口径不同）。
- **解法**：
  - 合成语料：用 `gen-vector` 产出的向量文件（自带 `embed_fp`）。
  - 真实语料：用本 Skill 的 `scripts/embed-query.ts`（从 manifest 取 `embed_fp`，不自己编）。
  - 兜底：显式 `--embed-fp <值>`。
- **注意**：`embed_fp` 名义相同但实际口径不同（不显式小写化、mean pooling）时，服务端**不会**拒答，但结果全是错的 —— 这就是为什么口径必须逐条对齐 `references/protocol.md` §7。

### B2. `tokenizer_config.json was not found`
- **原因**：transformers.js 只在本地目录里找 `tokenizer.json`；传相对路径会当模型名去远程解析，报的却是这个极具误导性的错。
- **解法**：`--model-dir` 给**绝对路径**。

### B2b. 模型目录不存在 / 目录里没有 `tokenizer.json`
- **症状**：`本地模型目录不存在或不是目录：…` 或 `模型目录 … 里没有 tokenizer.json`。
- **原因**：模型（约 90 MB）**不入库**，克隆仓库后还没取下来。
- **解法**：仓库根目录跑 `node tools/fetch-model.ts`（唯一入口，校验 SHA256 并自检向量口径），
  再把 `<仓库绝对路径>\models\bge-small-zh-v1.5` 给 `--model-dir`。

### B3. `gen-vector` 在真实语料目录上报错
- **原因**：`gen-vector` 只认 `gen-corpus` 生成的合成语料（依赖目录里的 `query-vectors.json`）。
- 真实语料没有内置查询向量素材 —— 这不是故障，是缺素材。

### B4. `content_verified=false`
- **原因**：用了 `snippet` 或 `idscore`。这两种模式**没有内容级防线**（原文被截断 / 不返回）。
- **含义**：命中集合的完整性只由回执签名覆盖；要内容级校验必须切 `full`。

### B5. 命中不足 k 条
- **原因**：fail-closed 剔除/降权后剩余不足。
- **这是设计行为**，不是静默少报：客户端会显式告警 `fail-closed 剔除可疑命中后只剩 N 条（请求 k 条）`，明细在 `[filtered]` / `[rescored]`。

## C. 副本类：比对没触发

### C1. `[replica] 可比对组数=0`
- **原因**：`--replica-group` 填成了**副本序号**（如 `s00@r0` / `s00@r1`）⇒ 组内只剩 1 个成员。
- **口径**：`replica_group` 标识的是**内容组**。持有完全相同内容的所有节点填**同一个**值（如都填 `shared` / `s00`）。
- 老公告没有该字段 ⇒ 回落 `''`（未知）⇒ 未知 peer 只参与分数一致性比对，不参与集合一致性比对，**不报错**。

### C2. 同分副本的裁决
- 合并裁决是 `hit.score > existing.score` ⇒ **严格大于** ⇒ 同分时先到者胜。
- 该口径在设计文档中**仍未定案**（跨副本同分该保留哪份、还是保留多份）—— 遇到同分冲突不要自行假设已定。

### C3. 「副本内同分簇」的告警
- **来源**：语料自身存在重复向量（不同 chunk_id 分数逐位相同）。
- **口径限制**：若该簇**被其它副本佐证** ⇒ 只记 warning、**不剔除**（这是合法的语料现象）。未被佐证的簇由 fail-closed 处理。
- 统计坑：`analyzeReplicas` 对**每个 peer** 各报一个同分簇 ⇒ 两副本同分时 `duplicate_vector_clusters.length === 2`（约等于基线簇数的 2 倍），不是「发现了两倍的问题」。

## D. 安全边界

### D1. `--allow-inconsistent-corpus` 生产绝不可开
- 它跳过语料入库自检（重算 chunk_id），等于**允许节点端出自相矛盾的语料**。
- 仅供 P2-2 投毒实测模拟「恶意持有者」使用；打开时会打印一条明确警告。

### D2. 整域被控下 fail-closed 会退化为 fail-open
- 第 17 轮实测结论：同一域全部副本被篡改时，三条判据逐条失效。
- **因此**：peer 侧不能假设「副本交叉比对一定有效」；`root` / `chunk_count` 是作者自述的弱承诺，不是完整性证明。

### D3. 身份 ≠ 权限
- 协议层**没有**授权模型（设计 §5.3 未决）：能连上并通过 `domain_h` 查询，就能拿到该域的检索结果。
- 公告里的 `peer_id` 只是自报值，只用于冒名检测；路由以验签签发者为准。

## E. 环境与命令层面（本机 Windows / pwsh）

| 坑 | 说明 |
|---|---|
| `node --test` 必须用 glob | `node --test "packages/*/test/*.test.ts"`（`npm test` 即此）。别把单个文件路径直接传给 `--test` 而指望 Windows 展开 |
| `tools/eval-p2p.ts --help` 不支持 | 会**直接跑起全量评测**（曾经误触发）。要参数就直接看源码 |
| 管道会掩盖非零退出码 | `node ... | Select-String` 会吞掉 exit code；改用 `> $log 2>&1` 并检查 `$LASTEXITCODE`，或直接看日志里的 `[error]` 行 |
| `Get-ChildItem` 列目录可能返回空输出 | 优先用 glob 工具 |
| 正则/引号写在 `node -e` 里易被 PowerShell 吃掉 | 写成 `.probe/*.ts` 脚本再 `node` 执行 |
| 评测期间不要跑其它重 CPU 任务 | 会污染延迟 p95；多轮评测必须串行 |
| 评测改代码前先停掉后台评测任务 | 否则旧代码在跑、口径混乱 |
| 残留 node 进程 | 用 `Get-CimInstance Win32_Process` 按 ParentProcessId 递归找子进程后逐个 `Stop-Process`，**不要** `taskkill /IM node.exe`（会误杀无关进程） |

## F. 一次跑通的自检序列

```powershell
# 1) 合成语料 + 查询向量
node packages/node/src/cli.ts gen-corpus --domain alpha --out .demo-run/alpha --chunks 2000 --dim 512
node packages/node/src/cli.ts gen-corpus --domain shared --out .demo-run/shared --chunks 2000 --dim 512
node packages/node/src/cli.ts gen-vector --corpus .demo-run/shared --topic 3 --out .demo-run/q-shared.json

# 2) 起两个持有 shared 的节点（同一个副本组标识）
node packages/node/src/cli.ts serve --corpus shared=.demo-run/shared --port 9101 --announce-interval 2000 --replica-group shared
node packages/node/src/cli.ts serve --corpus shared=.demo-run/shared --port 9102 --announce-interval 2000 --replica-group shared --bootstrap /ip4/127.0.0.1/tcp/9101

# 3) 查询（同时 bootstrap 两个节点）
node packages/node/src/cli.ts query --domain shared --vector .demo-run/q-shared.json --k 5 --topic-wait 12000 --timeout 10000 --bootstrap /ip4/127.0.0.1/tcp/9101 --bootstrap /ip4/127.0.0.1/tcp/9102
```

> bootstrap **不必带 peer id**：`/ip4/127.0.0.1/tcp/9101` 即可（实测 `candidates=2`、命中正常）。要精确寻址就补全 `/p2p/<真实 peer id>`，peer id 从节点日志的 `[node] peer=...` 行取。

期望输出特征：`routePeers=2 dhtPeers=2 candidates=2`、`可比对组数=1 多副本命中=5`、命中行 `replicas=2 replica_confirmed=true receipt=true content_verified=true`。

若 `可比对组数=0` ⇒ 副本组标识没对齐（C1）；若 `routePeers=1` ⇒ 发现窗口太短或没 bootstrap（A3/A4）。

## G. 第三方自带语料接入（实测条目）

### G1. 手写 manifest 缺切块参数 ⇒ serve **拒绝启动**
- 症状：`语料 <域> 的 manifest 与实际内容不一致：manifest 缺少 chunker_fp / chunk_size / chunk_overlap，切块参数无法校验`，退出码 1。
- 原因：`Corpus.verify()` 把「缺切块参数」判为 manifest 不一致（无法校验 ≠ 通过）。
- 解法：用 `packages/node/src/cli.ts import` 生成快照，别手写 manifest/chunks.jsonl。

### G2. `chunk_id` 必须按「域 + 归一化正文 + embed_fp」重算
- 症状：serve 启动自检报 id 不一致（`--allow-inconsistent-corpus` 会跳过自检，**生产绝不可开**）。
- 原因：`chunk_id = 'c' + sha256(domain ‖ normalizeText(text) ‖ embed_fp)` 前 32 位；域参与哈希 ⇒ **换域就换 id**；`normalizeText` 走 NFKC + 去零宽 + 空白折叠 + 去首尾。
- 解法：导入工具统一重算，不接受外部给定。

### G3. 客户端挂**异指纹**本地语料 ⇒ 第三方 peer 的公告被直接丢弃
- 症状：`[pubsub] 丢弃公告：embed_fp 不匹配（<对方指纹>）` → `routePeers=0 candidates=0` → `[error] 域 <D> 没有可用 peer` → `[unanswered] true`。
- 关键：**`--embed-fp` 绕不过**。它只进请求体，公告过滤用的是「客户端**所有本地语料**的 embed_fp 集合」。
- 解法：查不同嵌入模型的域时，客户端**不挂本地语料**（或挂同指纹的语料）。同指纹时实测可正常发现并命中。

### G4. 服务端指纹不符 ⇒ 显式拒答（不是静默空结果）
- 症状：`[peer] <id> rejected hits=0 embed_fp_mismatch: embed_fp 不匹配：本地 <A>，请求 <B>` + `[error]`。
- 解法：查询向量必须与服务端**同一嵌入口径**（指纹由 型号|版本|量化|维度|归一化 派生，光对齐维度不够）。

### G5. 无向量语料：节点能起，检索被显式拒答
- 症状：`rejected hits=0 no_vectors: 本地语料不含向量，无法检索（has_vectors=false）` + `[error]`。
- 这是 fail-closed 的设计：**不返回 hits=[] 且 errors=[] 的静默空结果**。
- 解法：docs 模式导入时给 `--model-dir`（绝对路径）补向量。

### G6. 一个节点可以持**多个不同嵌入模型的域**
- 实测：同一节点同时持 `acme-rag-v1`（fp `9fa153d5ffcf8fc5`）与 `globex-rag-v1`（fp `aa899fcc4bbbef7e`），
  查任一域都只命中对应持有者，互不干扰。域与指纹是**逐域**判定的，不是逐节点。

### G7. docs 模式导入出来的指纹可以与仓库 bge 语料**完全相同**
- 实测：`import --docs ... --model-dir models/bge-small-zh-v1.5` 产出 `embed_fp=7185f2b7763eacd3`，
  与 `corpus/yanbao-reports` 一致 ⇒ 持有 yanbao 语料的客户端也能发现并查询这个第三方域。
- 反面：第三方用自家模型 ⇒ 指纹必然不同 ⇒ 客户端必须按 G3 处理。

