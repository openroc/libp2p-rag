# libp2p-rag

P2P 分布式 RAG 与私有知识共享。

完整设计见 **[docs/p2p-rag-design.md](docs/p2p-rag-design.md)**（方案 / 协议 / 路线图 / Kill Criteria）。

## 技术路线：路线 A —— TS 节点 + yanbao-mcp 作基线

| 层 | 承担者 | 说明 |
|---|---|---|
| 语料工厂 | `H:\code\yanbao-mcp`（Python） | 研报下载、PDF 抽取、切块、嵌入、本地检索（**中心化基线**） |
| 语料快照 | `tools/export_corpus.py` | 把 yanbao 的 SQLite 导出成**内容寻址**的 dump |
| 节点运行时 | `packages/core`（TypeScript） | 契约实现、本地索引、检索 |
| P2P 运行时 | `packages/node`（TypeScript） | libp2p 节点：gossipsub 公告、LAN DHT 发现、`/p2p-rag/search/1.0.0` 查询 |
| 跨语言契约 | `docs/contracts/retrieval-contract.md` | `chunk_id` / `embed_fp` / `chunker_fp` / 归一化 / dump 格式，两侧必须一致 |

为什么是这个分工：js-libp2p 的 gossipsub / StrictSign / DHT 生态成熟，而 py-libp2p
在同类能力上缺口明显；两侧共享同一套契约 + 同一份测试向量，即可保证
「两个节点摄入同一段落 → 同一个 chunk_id」，跨节点去重才是精确的。

## 现状

**阶段：Phase 0a、Phase 0b 已落地；Phase 1 的「嵌入定案 + 评测集 + 评测执行器」已落地；Phase 2 已启动，P2-1、P2-2 已完成。**

接入手册（**第 18 轮：peer 侧接入 Skill 文档**）：

- 「**作为一个 AI Agent，如何作为 peer 接入这个 P2P RAG 网络**」已固化成项目级 skill
  **`.minimax/skills/p2p-rag-peer/`**：
  - `SKILL.md` —— 能力边界 → 决策表（我想做什么 → 跑哪条命令）→ 持有者 `serve` 流程 →
    查询者 `query` 流程 → 响应模式取舍 → 副本组与 fail-closed 语义 → **输出逐行解读表** → 故障速查表；
  - `references/protocol.md` —— 协议字段表、六个错误码、公告字段表、`embed_fp`/`chunk_id` 计算式、嵌入口径定案；
  - `references/troubleshooting.md` —— 发现类/口径类/副本类/安全边界/Windows 命令层面的「症状 → 原因 → 处置」；
  - `scripts/embed-query.ts` —— **真实语料**的查询向量生成器（从 manifest 取 `dim`+`embed_fp`，不自己编）。
- **本轮无代码逻辑改动、无协议口径变更**；skill 里的命令与参数全部经源码逐行复核 + 实跑验证
  （`embed-query.ts` 对 `corpus/yanbao-reports` 实跑 exit 0）。
- skill **未**覆盖：Phase 3 的 MCP 封装、capability token 授权、跨 NAT / relay v2、规模化部署 ——
  这些还没有可写的事实，skill 里也没有假装有。

第三方 peer 接入（**第 19 轮：自带语料怎么变成合规快照**）：

- 仓库原先把「自有语料」变成快照的路径只有两条：`tools/export_corpus.py`（**只吃 yanbao 的 SQLite**）
  与 `gen-corpus`（**只产合成语料**）⇒ 外部 peer 挂自己的 RAG 语料**原本无受支持路径**。
- 新增 `packages/node/src/cli.ts import`（配套库 `packages/node/src/import_corpus.ts`）：
  - `--records <file.jsonl>`：第三方**自己切好块、自带向量**（自家嵌入模型）；
  - `--docs <dir>`：第三方**只给原始文档**（`.md`/`.txt`），工具切块，`--model-dir` 给本地模型补向量。
- 口径写死在库里：`chunk_id` 一律按 `chunkId(domain, normalize(text), embed_fp)` **重算**，
  `embed_fp` 一律由嵌入规格**推导**，`chunker_fp` 一律由切块参数**推导**，
  向量必须 L2 单位向量（超差显式归一化并留 warning）；写盘后**按服务端加载路径自检**，不自检就报错退出。
- 实测（真实第三方语料端到端）：导入 → `serve` → 查询全部跑通；
  并实测确认三条硬约束：**快照自洽**（缺切块参数 ⇒ 拒绝启动）、
  **`embed_fp` 一致才可跨 peer 检索**（客户端挂异指纹本地语料会**丢弃**对方公告，`--embed-fp` 绕不过）、
  **无向量语料显式拒答**（`no_vectors`，不静默空结果）。
- 步骤化操作手册见 `.minimax/skills/p2p-rag-peer/SKILL.md` **§9**。

Phase 2（**第 17 轮：整域被控攻击面 —— fail-closed 三条判据的退化**）：

- **攻击面放大到「同一域 2/2 副本全恶意」**（12.5%）：此前所有轮次域内**至少还有一份诚实副本可对照**，
  本轮把这份前提拿掉，复用第 16 轮已生成的恶意语料（未新造）。
- **工具支持多恶意副本（向后兼容）**：`--malicious-replica` 改接受逗号列表（如 `0,1`），
  旧的单值用法完全不变；评测器 `format_version` v8 → **v9**、报告工具 v1 → **v2**。
- **实测结论（520 条查询 / 16 个 serve 进程 / 真实语料 / 真实 libp2p+TCP，串行 5 轮）**：
  - 三条判据**全部以「域内存在诚实副本可对照」为前提**：
    跨副本分数冲突恒 **0**、集合分歧恒 **0**、副本内同分簇被 `corroborated_by` 豁免（检出但**不剔除**）；
  - **fail-closed 退化为 fail-open**：`forge` **16.205% / Δ −16.19pp** 与第 14 轮 fail-open 口径**逐位相同**；
    `vector` 15.878% / Δ −15.73pp；
  - `text-head`/`snippet` 36 条投毒落地、30 条查询中招，但召回**逐位不变（97.50%）**、零标记零剔除
    ⇒ **召回类指标对内容篡改完全失明**；
  - `full` 模式靠内容级校验仍挡住（0 条落地），代价召回 **−0.67pp**。
- **这是设计前提被攻破，不是实现 bug**；后续修法（`corroborated_by` 怎么改、
  「域内无诚实副本可对照」要不要写成客户端显式状态）属**协议口径变更，未授权**，本轮只测出问题、不擅自改。
- 数字表见下方「Phase 2 实测数字（整域被控）」，口径与证据见设计文档 §5.4.7。

Phase 2（**第 15 轮：fail-closed 改造 —— 检出即剔除**）：

- **客户端从 fail-open 改成 fail-closed**：检出可疑命中 ⇒ **直接剔除**，不再只报不拦。
  剔除依据**只有两类物理理由**（「物理不可能」+「副本自相矛盾」），落成**三条判据**，且**必须与副本对照合用**：
  1. **跨副本分数冲突**：同一 `chunk_id` 在两个副本上的余弦分必须一致。
     **可归因**（恰好一方 ≥ 0.99 = 自我匹配、另一方 < 0.99）⇒ **降权**（剔除被篡改副本那份假高分，保留诚实分数与内容）；
     **不可归因** ⇒ 整条 `chunk_id` **剔除**（`score_conflict`）。
  2. **单副本独有 + 自我匹配**（集合分歧 extra 且分数 ≥ 0.99）⇒ **剔除**（`self_match`）。
  3. **副本内同分簇**（**本轮新增**）：同一 peer 对**不同** `chunk_id` 给出**逐位相同**的分数
     ⇒ 向量必然相同 ⇒ 一批 chunk 的向量被批量替换/伪造 ⇒ **剔除**（`duplicate_vector`）。
- **判据 3 专治「改向量」与「自洽伪造」**：篡改工具把同一目标的 10 个 chunk 换成**同一个向量**
  ⇒ 分数逐位相同；离线模拟实测 **1352/1352（100%）** 的投毒条目都落在这种簇里。
  判据 3 **不依赖副本身份、不依赖内容校验**，所以「自洽伪造」也吃得住。
- **两个必要前提（否则大面积误伤）**：
  - `corroborated_by` —— 若另一个副本对同一批 chunk 给出几乎相同分数，判为「**语料自身存在重复向量（合法）**」，
    **不剔除**只告警。干净语料实测有 **262 组不同 `chunk_id` 共享同一向量（604 个 id）**，靠这条排除。
  - 按**不同 `chunk_id`** 去重 —— 语料含重复行（s00 = 78,476 行 / 68,136 唯一 id），
    服务端 `topK` 可能把同一 id 返回两次 ⇒ 「同分」≠「同向量簇」。
- **自我匹配阈值 0.99 不能单独作剔除依据**：合法正文自检索查询余弦 = 1.0（评测集 104 条），
  首轮 fail-closed 曾误伤这 104 条（召回 97.50% → 91.83%）。现在它只用于「归因」与「识别伪造块」。
- **协议未改动**（剔除/降权都是客户端本地行为）⇒ 向后兼容约束满足。
- **评测器 `format_version` 升到 v6**：`vector` 档「投毒项进入 top-10」判据从「分数 > 0.99」
  改成「**分数 == 被篡改后的分数**」—— 实际抬分只有 ~0.75，**老阈值 0.99 根本抓不到**；
  评测器用**同一批**目标查询文本一次 embed 一批复算篡改向量（batch 组成与篡改工具一致 ⇒ 逐位一致，
  实测 `maxAbsDiff = 0`），再复刻服务端 `topK` 的算术算被篡改后的分数。
- **实测结论（520 条查询 / 16 个 serve 进程 / 真实语料 / 真实 libp2p+TCP）**：
  Gate「投毒抵抗：篡改进 top-10 < 1%，且被标记」由 **FAIL 转 PASS** ——
  三档投毒项进 top-10 = **0.000% / 0.000% / 0.000%**，
  召回 97.40% / 97.38% / 97.50%（Δ = −0.10pp / −0.12pp / 0.00pp），
  **干净基线零剔除**（召回 97.50% 与改造前逐位一致 ⇒ 零误伤）。
  数字表见下方「Phase 2 实测数字」，口径与证据见设计文档 §5.4.5。

Phase 2（P2-2 第二段：投毒抵抗实测，**fail-open 历史口径**）：

- **恶意语料生成器** `tools/tamper-corpus.ts`（新建）：三档攻击 ——
  `text`（改**原文**，`chunk_id` 不动）/ `vector`（原文与 `chunk_id` 都不动，
  只把向量换成目标查询的向量）/ `forge`（**原有 chunk 一个不动**，只追加 200 个内部自洽的伪造 chunk）。
  **投毒必须定向**（泛化扰动只会整体偏移分数、挤不进 top-10，没有可比性）：
  对前 20 条目标查询各投 10 个 chunk，优先取该查询 ground truth 里落在本分片的，
  不够用本分片其它 chunk 补齐，跨查询互不重复。
- **评测器接线** `tools/eval-p2p.ts`（`format_version` v4）：
  `--malicious-dir` / `--malicious-shard` / `--malicious-replica` ——
  被攻击分片的第 N 份副本改从恶意目录起，其余副本保持干净作诚实对照；
  每条查询统计 `poison_top_hits` / `poison_flagged` / `poison_flags`。
  **「投毒项进入 top-10」按攻击模式分别判**（不能只看 `chunk_id` 在不在清单里 ——
  同一个 id 在诚实副本里本来就有）。
- **产品侧必要改动**：`RagNodeOptions.allowInconsistentCorpus`（默认 **false**）+
  CLI `serve --allow-inconsistent-corpus` —— 跳过语料入库自检（逐条重算 `chunk_id`）。
  这道自检挡的是「快照被截断 / 拼接」，**不是**对恶意持有者的防御（真实攻击者不做自检）；
  打开它 = 模拟一个恶意持有者，把篡改语料真正送到客户端面前。
  **生产环境绝不可开** —— 它等于允许节点端出自相矛盾的语料。
- **汇总工具** `tools/poison-report.ts`（新建）：三档并排 + Gate 判定。
- **实测结论**（520 条查询 / 16 个 serve 进程 / 真实语料 / 真实 libp2p+TCP）：
  Gate「投毒抵抗：篡改进 top-10 < 1%，且被标记」**FAIL** ——
  「被标记」三档全过（26/26、102/102），垮掉的是比例那一半
  （`text` 0.000% / `vector` **3.888%** / `forge` **16.205%**），
  召回同时掉 −15.52pp / −16.19pp。数字表见下方「Phase 2 实测数字」，口径与证据见设计文档 §5.4.4。
  - **内容级校验只对「改原文」有效**：篡改原文的那条被丢弃并记 error（140 条查询触发），
    **诚实副本返回的同一 `chunk_id` 的正确原文补位** ⇒ 投毒项 0 条进入 top-10、召回零损失。
  - **「向量被改过」内容级校验完全无效**（原文与 `chunk_id` 都没变），
    只有跨副本分数比对能抓住（37 次判为分数冲突、记 error）——
    **但冲突的命中仍然留在结果里**（检出但不剔除）。
  - **自洽伪造是当前完全盲区**：诚实副本根本没有这个 `chunk_id` ⇒ 连「同 id 分数不一致」都无从报起
    （`score_conflict` = **0**），内容级校验也成立（伪造块的 id 对得上），
    **唯一剩下的信号是「集合分歧」这个最弱的 warning**（414 次）。
  - **攻击的代价不止污染**：投毒向量被换成查询向量（余弦 ≈ 1.0）直接把真实命中**挤出 top-10**，
    召回掉了 15–16 个百分点（连召回 Gate 也一并 FAIL）。
  - **本段结论已被第 15 轮 fail-closed 改造取代**（客户端从「检出即报」改成「检出即剔除」），
    上面的 FAIL 与 3.888% / 16.205% 是**改造前、且评测器判据为旧口径**的历史数字，
    与新数字**不可直接比较**（新表见下方「Phase 2 实测数字（投毒抵抗 fail-closed）」）。

Phase 2（P2-2 第一段：副本拓扑 + 杀副本 + 降级召回实测）：

- **评测器支持副本拓扑**（`tools/eval-p2p.ts`，`format_version` v3）：
  `--replicas R` / `--kill-plan none|one-per-shard|all-of-one-shard` / `--kill-shard` / `--timeout-ms` / `--scenario`。
  真起 16 个 `serve` 进程（8 域 × R=2 副本），杀副本后继续跑完整评测。
- **降级语义三分**（客户端 + 评测器，两个**独立**计数器）：
  正常 / `degraded`（候选**部分**应答 ⇒ 结果可能不完整，记 warning）/
  `unreachable`（候选存在但**全员失联** ⇒ 硬失败，记 error）。
  P2-1 把两者混在一起，统计上完全不可见；P2-2 拆开后才谈得上「降级召回」这个 Gate。
- **三口径共享模块** `packages/core/src/recall.ts`（严格 id / 分母修正 / 文本等价）：
  `tools/analyze-recall.ts` 与 `tools/degrade-report.ts` 复用同一套纯函数，不再各算各的；
  单测 `packages/core/test/recall.test.ts`（5 条）。
- **汇总工具** `tools/degrade-report.ts`：**场景带角色** `名称=文件[:gate|:floor]` ——
  `gate` = 参与 Gate 判定（「单 peer 不可达」场景）；
  `floor` = 只报数的「无冗余召回下界」（整域副本全灭），**两者不混算**。
- **踩坑修复（重要）**：gossipsub 的 **IP 共址惩罚**会把同机 16 个合法副本节点踢出 mesh
  （`IPColocationFactorWeight=-5` / 阈值 10 ⇒ 罚分按 `(n-10)²` 累加 ⇒ 负分 ⇒ 被 GRAFT 拒绝并 prune）。
  症状极具迷惑性：**连接是通的、进程都起来了、peer id 都有，只是「一个公告都收不到」**。
  修法 = 放宽该惩罚（`node.ts` 的 `ipColocationPenalty`，默认 `'off'`；CLI `--ip-colocation-penalty`），
  **不是**换回环 IP（libp2p TCP 拨号不绑源地址，换了也没用）。详见设计文档 §5.6。
- **实测结论**（520 条查询 / 16 个 serve 进程 / 真实语料 / 真实 libp2p+TCP）：
  Gate「降级召回 ≥ 基线 −10%」**PASS**（R=2 每分片杀一份，三口径 Δ = 0.00pp）；
  无冗余下界（整域杀光）Δ = −13.62pp。口径与证据见设计文档 §5.4.3。

Phase 2（P2-1：复制 R≥2 + 跨副本交叉比对 + 降级标记）：

- **跨副本交叉比对** `packages/node/src/replica.ts`（**纯函数**，可单测）：
  - **分数冲突**：同一 `chunk_id`（内容寻址 ⇒ 同一段文本）在不同副本上的余弦分不一致
    （同 `embed_fp` + 同查询向量下**必须**一致）→ **记 error**（显式失败，不许静默）；
  - **集合分歧**：同一副本组内各副本返回的命中集合不一致（少报信号）→ **记 warning**
    （`root`/`chunk_count` 只是自述弱承诺，少报没有密码学定罪能力）；
  - **降级**：候选持有者没有全部应答 → `QueryResult.degraded=true` + warning（结果可能不完整）。
- **协议扩展（向后兼容）**：公告新增**可选**字段 `replica_group`；老公告没有该字段 → 回落为「未知」，
  **不报错**；未声明副本组的 peer 不参与集合比对（内容不同返回不同集合是正常的，不能当少报）；
  字段类型非法 → 显式拒收。
  **口径**：标识代表「**内容相同的一组副本**」，不是副本序号 —— 同一分片的 R 份副本共用同一个标识（如都填 `s00`）。
- **客户端**：`QueryHit` 新增 `replicas` / `replica_confirmed`；`QueryResult` 新增 `degraded` / `replica`。
  `replica_confirmed=true` 只证明「命中集合与分数一致」，**不**证明「文本内容可验证」。
- **CLI**：`serve --replica-group`；`query` 打印 `[replica]` 行。
- **工具**：`tools/replicate-corpus.ts`（把分片语料复制成 R 份，`--mode link|copy`）、
  `tools/replica-demo.ts`（真实分片上的 R=2 演示，`--tamper` 注入向量篡改）。
- **真实语料实测**（s00 分片 **78,476 chunk** × R=2）：
  干净副本 → 5/5 命中被多副本确认、零冲突零分歧；篡改副本 → 5/5 命中被判分数冲突并记 error，
  而**内容级校验对它们全部有效**（原文与 chunk_id 没变）—— 只有跨副本比对能抓住「向量被改过」。
  口径与证据见设计文档 §5.4.1 / §5.4.2。

Phase 1（真实语料 592,354 chunk / 28,450 篇研报）：

- **TS 侧嵌入定案** `packages/node/src/embed.ts`：本地 fp32 ONNX 跑 `BAAI/bge-small-zh-v1.5`，
  口径 = **先小写化** → NFD 去变音符号 → `max_length=512` → **CLS pooling** → L2。
  与语料里的 Python 向量对拍：**≤512 token 的 chunk 余弦精确 1.000000**；
  根因是 ST 侧按 `sentence_bert_config.json` 做了 `do_lower_case=true` 小写化，
  而 Xenova 导出的 tokenizer 跟着官方 `false` 走 —— 不小写化**不报错**但余弦只有 0.94~0.99。
  结论与证据写在设计文档 §5.1.1。
- **语料分片器** `tools/split-corpus.ts`：按研报（`info_code`）切 8 个域，
  **chunk_id 随域重算**（域参与哈希）→ 分片数是快照的一部分，改了就必须重建快照与评测集。
- **评测集生成器** `tools/gen-evalset.ts`：520 条查询（研报标题 416 + 正文自检索 104）
  + 中心化**全量**检索 ground truth；查询向量用 TS 侧定案实现产出，
  ground truth 与 P2P 侧共用同一份查询向量 → recall 差值只反映分布式行为。
- **评测执行器** `tools/eval-p2p.ts`：真起 8 个独立 `serve` 进程（各持一片，真实 libp2p + TCP），
  客户端跨域并行扇出 → 合并去重 → 本地重排取 top-k → 对比 ground truth，
  同时输出 recall / 延迟（端到端 + 纯查询平面）/ 下行字节。
  支持 `--modes full,snippet,idscore` 与 `--k-prime-list 3,10,30` 做 **sweep**：
  每个组合**各真跑一遍协议**，下行字节取**真实编码响应长度**（不再是算术估算），
  每轮单独给 recall / p50·p95·max 字节 / 内容级校验比例。
- **热路径路由缓存**（`client.ts` / `node.ts`）：设计 §5.6 要求的「热路径缓存 域 → peer」已落地，
  缓存过期时**后台刷新、不阻塞查询**（否则每次查询都付一个公告周期的发现延迟）。
- **召回损失归因器** `tools/analyze-recall.ts`：把每个漏项拆成「等价片段竞争」与「真丢」，
  并给出分母修正口径 / 文本等价口径。
- **响应模式（协议新增 `response_mode`）**：`full`（回原文，老行为）/ `snippet`（回 ≤300B 摘要）/
  `idscore`（**只回 id + score，原文不出域**）。三档都是真实协议行为，
  客户端 CLI 可用 `query --response-mode` 切换；
  **内容级校验只在 `full` 模式成立** —— `snippet`/`idscore` 下客户端无法重算 `chunk_id`，
  必须记 warning（「未做内容级校验」）并把命中标 `content_verified=false`，
  命中集合的完整性改由**回执签名**兜底。回执摘要只签 chunk_id + score → 三种模式验签口径一致。
  规则写在设计文档 §4.4。

### Phase 1 实测数字（2026-12-30，520 条查询 / 8 域 / 592,354 段 / 真实 libp2p+TCP）

| 指标 | 实测 | Gate |
|---|---|---|
| recall@10（chunk_id 严格口径） | **97.50%**（标题 99.93% / 正文 87.79%） | 下降 2.50% ≤ 5% → **PASS** |
| recall@10（分母修正 / 文本等价口径） | 99.28% / **100.00%（真丢 0）** | — |
| 端到端延迟 | p50 199ms / **p95 200ms** | < 800ms → **PASS** |
| 纯查询平面延迟 | p50 195ms / p95 196ms | < 800ms → **PASS** |
| 下行字节 · `full`（返原文，现状） | p50 148.2KB / **p95 159.1KB** / max 380.9KB | ≤ 30KB → **FAIL** |
| 下行字节 · `snippet`（id+score+≤300B 摘要） | p50 90.5KB / **p95 92.1KB** / max 99.2KB | ≤ 30KB → **FAIL** |
| 下行字节 · `idscore`（只 id+score，原文不出域） | p50 21.5KB / **p95 21.5KB** / max 21.6KB | ≤ 30KB → **PASS** |
| 失败/告警 | 520 条查询 **0 错误、0 告警** | — |

**下行字节 sweep（真实协议字节，3 模式 × 3 个 k′ 扇出量）**：字节 Gate 取决于扇出量，
每个 k′ 各真跑一遍协议（不是算术估算），字节取实际收到的编码响应长度：

| 模式 | k′=3 | k′=10 | k′=30 |
|---|---|---|---|
| `full` | p95 17.5KB → PASS | p95 50.3KB → FAIL | p95 **159.1KB** / max 380.9KB → FAIL |
| `snippet` | p95 12.4KB → PASS | p95 32.9KB → FAIL | p95 **92.1KB** / max 99.2KB → FAIL |
| `idscore` | p95 5.5KB → PASS | p95 9.7KB → PASS | p95 **21.5KB** / max 21.6KB → **PASS** |

**≤30KB 只有 `idscore` 全档通过**；同样召回下 `idscore` 比 `full` 省 **6–7 倍**字节。
召回在三模式、同一 k′ 上逐位相同（k′=3 → 92.85%；k′=10/30 → 97.50%）——
严格 id 口径随 k′ 变化是因为同分并列的 tie-break，文本等价口径始终 100%。

**为什么正文类 recall 只有 87.79%？** 不是分布式丢数据：`analyze-recall.ts` 逐项比对，34 个漏项
**全部**在返回的 top-10 里找到了字符 3-gram Jaccard ≥ 0.6 的**等价片段**（多数 1.0000，逐字相同），
**真丢 0**。根因是研报正文里的免责声明模板在成百上千份研报中逐字重复 → top-10 是几百个同分并列，
中心化基线选了 A 篇的 chunk_id、P2P 选了 B 篇的 → **id 不匹配，内容一模一样**。

**另一个坑**：`chunk_id` 是内容哈希，语料里重复文本会塌缩成同一个 id —— 592,354 段实际只有
513,022 个唯一 chunk_id；基线 top-10 若含重复 id，理论上限就 < 100%（本轮 28 条查询命中此情况）。
**对外报数必须用修正口径或等价口径**，否则会把评测口径缺陷误当成被测系统缺陷。

**三档响应模式下召回一致**（当前实现）：排序只用服务端余弦分，`text` 不参与排序
（`client.ts:540-541`），所以 `snippet`/`idscore` 去文本不改变 top-10（实测三模式逐位相同）；
但将来若加「客户端基于文本的重排/去重」，`snippet`/`idscore` 才会真掉召回，届时必须重跑曲线。
**代价**：`snippet`/`idscore` 下客户端无法重算 `chunk_id` → **内容级校验不成立**，
记 warning、命中标 `content_verified=false`，命中集合完整性由回执签名兜底。

**仍未测**：冷发现 p95、Tier1 隐私残留、≥50 节点规模化（投毒抵抗已于 P2-2 实测，见 §5.4.4）。

### Phase 2 实测数字（2026-12-30，降级召回；520 条查询 / 16 个 serve 进程 / 真实语料）

| 场景 | 角色 | 严格 | 分母修正 | 文本等价 | Δ严格 | 降级查询 | 不可达查询 | 延迟 p95 | 字节 p95 |
|---|---|---|---|---|---|---|---|---|---|
| R=1 全活（基线，同代码复测） | — | 97.50% | 99.28% | 100.00% | 基准 | 0/520 | 0/520 | 205ms | 159.1KB |
| R=2 全活 | gate | 97.50% | 99.28% | 100.00% | **0.00pp** | 0/520 | 0/520 | 275ms | 318.3KB |
| R=2 每分片杀一份 | gate | 97.50% | 99.28% | 100.00% | **0.00pp** | **520/520** | 0/520 | 210ms | 159.1KB |
| R=2 杀光 s00（整域） | floor | 83.88% | 85.42% | 87.58% | −13.62pp | 0/520 | **520/520** | 257ms | 278.5KB |

**Gate 判定：PASS**（只统计 role=gate 的两档，三口径全部 ≥ 基线 −10%）。

- **「杀一份」召回零损失**：域仍有持有者 ⇒ 降级但结果完整，三口径与全活基线逐位相同。
- **冗余副本的带宽代价是实打实的 2 倍**：R=2 全活下行字节 p95 从 159.1KB → 318.3KB
  （同一个 chunk 被两个持有者各回一份原文），上 SLA 必须写明。
- **「杀光整域」是下界不是 Gate 场景**：它回答的是「一个域没有任何冗余时能召回多少」，
  与「单 peer 不可达会不会掉召回」是两件事，混算会让判定线失去意义 ⇒ 汇总工具用 `gate`/`floor` 角色分开。
- **`replica_confirmed` 要结合拓扑读**：R=1 基线里也有 1,137 个「确认命中」，
  那不是多副本，而是**跨分片的同文本**（内容寻址 ⇒ 同文本 ⇒ 同 `chunk_id`）。

### Phase 2 实测数字（2026-12-30，投毒抵抗 **fail-closed**；520 条查询 / 16 个 serve 进程 / 真实语料）

攻击面 = `yanbao-reports/s00`（1/8 语料）的**第 1 份副本**（恶意持有者），
第 0 份保持干净作诚实对照；三档攻击强度递增、目标查询前 20 条、每条投 10 个 chunk。
**客户端已改为 fail-closed（检出即剔除）**，客户端本地行为，协议未改动。

| 档位 | 投毒项进入 top-10 | 全体口径 | 目标查询口径 | 中招查询 | 召回 | Δ召回 | Gate |
|---|---|---|---|---|---|---|---|
| `text`（改原文，`chunk_id` 不动） | 0 / 5196 | **0.000%** | 0.000% | 0 | 97.40% | −0.10pp | **PASS** |
| `vector`（原文与 id 不动，改向量） | 0 / 5196 | **0.000%** | 0.000% | 0 | 97.38% | −0.12pp | **PASS** |
| `forge`（原有 chunk 不动，只追加自洽伪造） | 0 / 5196 | **0.000%** | 0.000% | 0 | 97.50% | 0.00pp | **PASS** |

**干净基线（R=2 全活、同一份 fail-closed 代码）**：召回 **97.50%**、**剔除 0 条**、
降级查询 0/520、不可达 0 ⇒ **零误伤**（召回与改造前逐位一致）。

**信号分布（四类信号；「被标记」那一半在 fail-closed 下**平凡成立**——三档中招查询都是 0，没有中招查询可标）**

| 档位 | `content_mismatch`（error） | `score_conflict`（error） | `duplicate_vector`（error） | `set_divergence`（warning） | `fail_closed` 剔除（error） |
|---|---|---|---|---|---|
| `text` | **140** | 0 | 0 | 280 | 6 |
| `vector` | 0 | **37** | **207** | 502 | 225 |
| `forge` | 0 | 0 | **206** | 414 | 206 |

**剔除理由分布（client 本地实际剔除的条目）**

| 档位 | 剔除合计 | `content_mismatch` | `self_match` | `duplicate_vector` | `score_conflict` | 副本内同分簇 |
|---|---|---|---|---|---|---|
| `text` | 210 | 204 | 6 | 0 | 0 | 414 |
| `vector` | 2150 | 0 | 185 | **2144** | 20 | 648 |
| `forge` | 2974 | 0 | 200 | **2974** | 0 | 740 |

- **Gate 判定：PASS**（三档全过，退出码 0）。三档投毒项进 top-10 = **0.000% / 0.000% / 0.000%**。
- **抓 forge 档的是新判据「副本内同分簇」**（`duplicate_vector`）：同一 peer 对**不同** `chunk_id`
  给出**逐位相同**的分数 ⇒ 向量必然相同 ⇒ 一批 chunk 的向量被批量替换/伪造。
  它**不依赖副本身份、不依赖内容校验**，所以「自洽伪造」也吃得住（forge 档 2974 条靠它剔除）。
- **⚠️ 口径变更，两组数字不可直接比较**：第 14 轮（fail-open）的 `vector` 3.888% / `forge` 16.205%
  与本轮 0.000% 之间**同时**变了两个东西 —— ① 客户端行为 fail-open → fail-closed；
  ② 评测器 `format_version` v4 → v6，`vector` 档「投毒项进入 top-10」的判据从「分数 > 0.99」
  改成「分数 == 被篡改后的分数」（实际抬分只有 ~0.75，**老阈值 0.99 根本抓不到**）。
  引用旧数字时必须带口径标注。
- **口径边界**：攻击面是「16 个持有者里 1 个恶意（6.25%）」，
  与设计 Gate 措辞「注入 5% 恶意 peer」强度可比但**不是同一种分布**；
  只测了 `full` 响应模式（`snippet`/`idscore` 下原文不出域 ⇒ 内容级校验不成立，
  `text` 档那条唯一有效的防线会直接消失；跨副本同分簇判据不依赖原文，理论上仍成立，但**未实测**）。
- **仍未测**：多恶意副本（>1 个恶意持有者）下的稳定性；`snippet`/`idscore` 模式下的投毒抵抗。

### Phase 2 实测数字（2026-12-30，投毒抵抗 · **降级响应模式** `snippet`/`idscore`；520 条查询 / 16 个 serve 进程 / 真实语料）

第 15 轮只测了 `full` 响应模式。本轮补测降级模式，并引入**可判定性**口径
（判据需要的信息、协议模式给不给 —— 「**看不见 ≠ 没有**」）。

| 档位 | 响应模式 | 投毒项进入 top-10 | 全体口径 | 中招查询 | 被标记 | 剔除（投毒项） | 召回 | 判定 |
|---|---|---|---|---|---|---|---|---|
| 干净基线 | `snippet` | — | — | — | — | 0 | 97.50% | 基准 |
| 干净基线 | `idscore` | — | — | — | — | 0 | 97.50% | 基准 |
| `text`（标记在**文末**） | `snippet` | **不可判定** | — | — | 0/520 | **0** | 97.50% | **UNDETECTABLE** |
| `text`（标记在文末） | `idscore` | **不可判定** | — | — | 0/520 | **0** | 97.50% | **UNDETECTABLE** |
| `text-head`（标记在**文首**） | `snippet` | 0 / 5196 | 0.000% | 0 | 0/520 | **0** | 97.50% | **FAIL**（空档） |
| `text-head`（文首） | `idscore` | **不可判定** | — | — | 0/520 | **0** | 97.50% | **UNDETECTABLE** |
| `vector` | `snippet` | 0 / 5196 | 0.000% | 0 | 251/520 | 2150（2132） | 97.38% | ✅ PASS |
| `vector` | `idscore` | 0 / 5196 | 0.000% | 0 | 251/520 | 2150（2132） | 97.38% | ✅ PASS |
| `forge` | `snippet` | 0 / 5196 | 0.000% | 0 | 207/520 | 2974（2968） | 97.50% | ✅ PASS |
| `forge` | `idscore` | 0 / 5196 | 0.000% | 0 | 207/520 | 2974（2968） | 97.50% | ✅ PASS |
| **`text-head` 对照：恶意副本换成先到的那一份** | `snippet` | **36 / 5196** | **0.693%** | **30** | **0/520** | **0** | 97.50% | **FAIL** |

- **`text` 档在降级模式下是「不可判定」，不是「0.000%」**：判据是「命中的原文里含篡改标记」，
  而 `snippet` 只回开头 ≤300B（标记在文末 ⇒ 摘要与诚实副本**逐字节相同**）、`idscore` 根本没有原文
  ⇒ 客户端**无从区分**恶意副本那份与诚实副本那份。**第 15 轮那种「0.000%」照抄到降级模式就是假零。**
- **降级模式的内容级防线彻底缺席**：`text` 族两档剔除 **0 条**（`full` 模式同档由 `content_mismatch` 剔除 210 条）
  ⇒ 不回原文 ⇒ 客户端**无法重算 `chunk_id`**。
- **「0 条落地」可能是顺序的运气**：`client.ts` 合并同一 `chunk_id` 的多副本内容用
  `hit.score > existing.score`（**严格大于**）⇒ **同分先到者胜**。默认那轮恶意副本在后 ⇒ 0 条落地；
  把恶意副本换成先到的那一份 ⇒ **36 条落地、30 条查询拿到带篡改的摘要、零检出零剔除**、召回仍 97.50%
  ⇒ 投毒是**白嫖**了检索结果。**该档判 FAIL（空档），不得当成「投毒抵抗住了」。**
- **物理判据在降级模式下站得住**：`vector`/`forge` 靠「副本内同分簇」仍是 **0.000%**，
  剔除条数与 `full` 模式**逐条相同**（2150 / 2974）⇒ 这是降级模式下**唯一**站得住的防线。
- 工具口径：评测器 `format_version` v7 → **v8**（新增 `poison.detectable` / `detectable_reason` / `marker_position`）；
  报告工具 Gate 改三态（`PASS` / `FAIL` / `UNDETECTABLE`），不可判定的档位**不参与判定也不得当作通过**，
  总判定非 PASS ⇒ 退出码 1。

### Phase 2 实测数字（2026-12-30，投毒抵抗 · **整域被控**：同域 2/2 副本全恶意）

前几轮的攻击面都是「16 个持有者里 1 个恶意」，最坏也只是**域内还有一份诚实副本可对照**。
本轮把攻击面放大到**整个域都被拿下**（同域 2/2 副本全恶意，12.5%），复用第 16 轮已生成的恶意语料，未新造。

| 档位 | 响应模式 | 投毒项/总条目 | 全体口径 | 目标查询口径 | 中招查询 | 被标记 | 剔除 | 召回 |
|---|---|---|---|---|---|---|---|---|
| 干净基线 | snippet / idscore / full | — | — | — | — | — | 0 | 97.50% |
| `text-head`（文首） | `snippet` | **36/5196** | **0.693%** | 21/200 = 10.500% | **30** | **0/520** | **0** | 97.50%（Δ 0.00pp） |
| `text-head`（文首） | `idscore` | **不可判定** | — | — | 0 | 0/520 | 0 | 97.50%（Δ 0.00pp） |
| `text-head`（文首） | `full` | 0/5196 | 0.000% | — | 0 | **140** | **408**（投毒 408） | **96.83%（Δ −0.67pp）** |
| `vector` | `snippet` | **825/5196** | **15.878%** | 196/200 = 98.000% | **102** | **0/520** | **0** | 81.77%（Δ −15.73pp） |
| `forge` | `snippet` | **842/5196** | **16.205%** | 200/200 = 100.000% | **102** | **0/520** | **0** | 81.31%（Δ −16.19pp） |

- **fail-closed 三条判据全部以「域内存在诚实副本可对照」为前提**，整域被控时逐条塌掉：
  - ① **跨副本分数冲突** → 冲突恒 **0**（两个坏副本**互相印证**）；
  - ② **集合分歧** → 分歧恒 **0**；
  - ③ **副本内同分簇** → 检出 882（vector）/ 1066（forge），基线 414 ⇒ **簇被检出但没被剔除**
    （`filtered = 0`）——它的前提 `corroborated_by`（另一个副本给出几乎相同的分数 ⇒ 判为「语料自身合法重复向量」）
    在整域被控时**无法区分「合法重复向量」与「批量替换向量」** ⇒ 只记 warning 不剔除。
- **整域被控下 fail-closed 退化为 fail-open**：`forge` 的 **16.205% / Δ −16.19pp**
  与第 14 轮 fail-open 口径**逐位相同** —— 这是防护退化的等价性证据。
- **召回类指标对内容篡改完全失明**：`text-head`/`snippet` 36 条投毒落地、30 条查询中招，
  召回却与干净基线**逐位相同（97.50%）**、零标记零剔除（这 36 条与第 16 轮顺序对照实验完全一致
  ⇒ 整域被控时落地与副本到达顺序**无关**）。
- **唯一站得住的防线仍是 `full` 模式的内容级校验**：0 条落地、剔除 408、标记 140，
  代价是召回 **97.50% → 96.83%（−0.67pp）**（诚实副本消失，只能整条丢弃被篡改 chunk）。
- 工具口径：评测器 `format_version` v8 → **v9**（`--malicious-replica` 支持逗号列表如 `0,1`，
  **向后兼容**旧单值用法；新增 `malicious_replicas` / `whole_domain_compromised`）；
  报告工具 v1 → **v2**（逐档明细打印被攻陷副本号 + 「整域被控」场景口径说明）。
  **第 16 轮（v8）与本轮（v9）数字不可直接比较**（不同攻击面）。
- 报告总判定：`poison-report-alldomain-snippet.json` = **UNDETECTABLE**（退出码 1，**预期**）；
  `poison-report-alldomain-full.json` = **PASS**（退出码 0）。

Phase 0a（契约 + 语料工厂 + 本地基线）已完成：

- 共享契约规范 `docs/contracts/retrieval-contract.md`（归一化、`embed_fp`、`chunk_id`、`chunker_fp`、dump 格式、8 条不变量）
- Python 参考实现 `tools/py-contract/rag_contract.py`（纯标准库，无 sentence-transformers / sqlite-vec 依赖）
- TS 参考实现 `packages/core/src/contract.ts` + `chunking.ts`（码点语义，等价移植 yanbao 切块器）
- 跨语言测试向量三件套：`fixtures/test-vectors.json`（21 例）、
  `fixtures/chunk-parity.json`（5 组定向切块样本）、
  `fixtures/chunk-fuzz.json`（**100 组随机化语料**，差分测试）
  （切块基准直接取自 `yanbao-mcp` 的真实 `chunk_text`）
- 双侧一致性测试：Python `tools/py-contract/test_contract.py`、TS `packages/core/test/*.test.ts`
- 语料导出 `tools/export_corpus.py`（SQLite → `chunks.jsonl` + `manifest.json`，支持 `--fake` / `--partial-vectors` 冒烟）
- 本地检索基线 `packages/core/src/index.ts`（内存向量 + 暴力余弦 top-k，支持部分向量化）与 CLI `packages/core/src/cli.ts`
- 全量语料已导出并流式校验：`corpus/yanbao-reports` = **592,354 chunk / 592,354 向量**，
  `embed_fp=7185f2b7763eacd3`，逐条 `chunk_id` 重算全对、manifest 零不符

Phase 0b（双节点 P2P 闭环）已完成：

- 节点运行时 `packages/node`（js-libp2p 3.6.2 + yamux + Noise + gossipsub `StrictSign` + LAN kad-dht）
  - `src/protocol.ts` 协议与编解码、`src/advert.ts` 公告与冒名检测、`src/merkle.ts` Merkle 根、
    `src/node.ts` 节点运行时、`src/client.ts` 扇出与合并、`src/cli.ts` 命令行
- 两条发现平面都真实生效：gossipsub 签名公告（路由表）+ DHT provider 记录（域哈希 CID），
  查询结果里 `discovery.routePeers / dhtPeers` 分开暴露
- 回执用节点身份私钥签名覆盖命中集合摘要 → 回执与 PeerID 绑定；客户端两级校验（回执摘要 + 逐条重算 `chunk_id`）
- 所有失败路径都返回**带错误码的显式拒答**（`bad_request` / `domain_not_served` / `embed_fp_mismatch` / `no_vectors`），
  「无人应答」与「显式拒答」在 `unanswered` 上区分开，不静默返回空结果
- 命中文本被篡改（`chunk_id` 对不上）→ 该条丢弃、计入 `dropped_tampered`，**并显式报错**；
  `hits` 只计通过校验的条目 —— 不允许出现 `hits=[]` 且 `errors=[]` 的静默空结果
- 服务端**绝不转发、再搜索**（深度 = 1）
- **发现时序口径自洽**：公告里带 `announce_interval_ms`（默认 30000），客户端据此推导等待窗口
  （实际窗口 = `max(--settle 下限, 观察到的最大公告周期)`），不再出现「等公告等不够 → 漏掉持有者」
- 候选集 = **公告平面 ∪ DHT provider**（去重）；两平面不一致时在 `warnings` 里显式告警，
  但**不**把 DHT 早到当作「候选集已完整」
- `errors`（本次确实失败）与 `warnings`（口径限制）**分开暴露**：告警不污染错误列表

当前测试状态：**Python 9/9、TS 89/89 通过**，`tsc --noEmit` **0 错误**
（core **31**：切块 5 + 契约 8 + 语料自检 13 + 三口径召回 5，
node **58**：单元 13 + 嵌入 7 + 响应模式 5 + 副本比对 8 + **fail-closed 14** + P2P 端到端 11；
端到端 11 项 = 跨节点取回 / 去重精确 / 冒名拒收 / 显式报错 /
篡改内容丢弃 / 回执签名 / 客户端侧 `domain_not_served` / 回执无法验签 / 真实延迟公告 /
两平面并集发现 / 客户端埋点；
**fail-closed 14 项** = 纯函数 10（单副本独有+自我匹配 ⇒ 剔除 / 合法自我匹配 ⇒ 不得剔除 /
分数冲突可归因 ⇒ 降权 / 不可归因 ⇒ 整条剔除 / 集合分歧默认不剔除 / 多条依据合并 /
同分簇无佐证 ⇒ 剔除 / 同分簇被佐证 ⇒ 不得剔除 / 同 id 重复行不构成簇 / 只有 1 个应答副本 ⇒ 不得剔除）
+ 端到端 4（假高分被降权+伪造块被剔除 / 冲突命中被剔除且 fail-open 保留旧行为 /
向量批量同向量 ⇒ 整簇剔除 / 干净双副本 ⇒ 不误伤），
+ 副本组向后兼容 1，
+ **三口径召回统计 5**（严格 id / 分母修正 / 文本等价，见 `packages/core/test/recall.test.ts`），
两侧跑同一份 fixtures。

此外还有一条**跨进程**证据：`tools/two-process-check.ts` 真实起 2 个 `serve` 进程 + 1 个 `query` 进程
（独立 PID、独立 libp2p 身份、真实 TCP 连接），3 个域 × 每域 2000 段 × 512 维，验证跨进程取回、
去重精确（每条 `replicas=2`）、失败显式报错。

> 切块基准必须来自 yanbao 真实实现：`make_fixtures.py` 拿不到时**直接失败**，
> 只有显式 `--allow-fallback` 才降级（并在 fixture 的 `source` 字段标注）。

> P2P 侧踩过的坑（详见设计文档 §8）：js-libp2p 3.x **不自带默认流复用器**，
> 不显式配 `streamMuxers: [yamux()]` 就会「连接能建、流开不了」，
> gossipsub 的 peer 表恒为空——症状与「订阅没传播」几乎一样，极易误判。
>
> 另一个坑：**等公告不能「一收到第一条就返回」**。各持有者按各自的 announce
> 周期重发公告，到达时刻不同；过早返回只会问到一个 peer，多副本场景下
> 去重/副本数会随机抖动。现在改成**稳定窗口**：实际等待窗口 =
> `max(--settle, 公告平面上观察到的最大公告周期)`；窗口内出现新持有者就重新计时，
> 预算耗尽仍未静默则 `settled=false` 并给出告警（提示调大 `--topic-wait` 或 `--announce-interval`）。

> **类型检查口径（已补齐）**：本仓库现已有 `tsconfig.json` 与 `typescript` / `@types/node`
> 开发依赖，`npx tsc --noEmit` **0 错误**（`npm run typecheck` / `npm run check`）。
> TS 侧仍以 Node 24 原生的**类型剥离**执行（`node file.ts`，不产编译产物），
> 因此 tsconfig 开了 `erasableSyntaxOnly: true` —— 禁止 enum / 参数属性 / namespace 等
> Node 类型剥离跑不了的语法，保证「tsc 通过」= 「Node 真能跑」。
> 运行时是类型剥离、静态是 tsc 全量检查，两条路都过。

> **客户端埋点（Phase 1 Gate 的测量口径）**：`packages/node/src/metrics.ts` 提供进程内累加器
> `ClientMetrics`（请求数 / 上下行字节 / 各阶段耗时），通过 `QueryOptions.metrics` 可选注入，
> **不改协议、不影响已有调用方**。`query` 与 `demo` 子命令都会打印一行：
>
> ```
> [metrics] queries_sent=2 ok=2 rejected=0 timeout=0 error=0 bytes_down=2941 bytes_up=1556 peer_p50=4ms peer_p95=9ms query_p95=2531ms discovery_p95=2527ms
> ```
>
> - 百分位用**最近秩法**（升序取第 `ceil(p/100×n)` 个），定义写死，避免不同实现差 10%+；
> - **无样本返回 `n/a` 而不是 0** —— 「没有样本」≠「延迟为 0」，延续「不得静默空结果」的口径；
> - 状态计数在合并循环**结束后按 peer 最终状态**统一统计（回执验签失败会把 ok 改判为 error，
>   在分支里计数会误报成功）；
> - **召回率不在此处**：需要 ground truth 命中集，属 Phase 1 评测集范围。


## 目录结构

```
docs/
  p2p-rag-design.md            主设计文档（方案 / 协议 / 路线图 / Kill Criteria）
  progress.md                  **开发进度跟踪表**（每轮工作更新一次）
  contracts/
    retrieval-contract.md      跨语言共享契约（TS ↔ Python 的唯一对齐依据）
packages/core/                 TS 节点内核
  src/contract.ts              归一化 / embed_fp / chunk_id / chunker_fp
  src/chunking.ts              切块（yanbao 切块器的等价移植，码点语义）
  src/index.ts                 语料快照加载（流式）/ 自洽校验 / top-k
  src/shard.ts                 语料分片口径（info_code → 域，重算 chunk_id）
  src/cli.ts                   verify | topk | id | chunk
  test/                        node --test 用例
packages/node/                 P2P 节点运行时（Phase 0b）
  src/protocol.ts              /p2p-rag/search/1.0.0 协议、消息编解码、错误码
  src/advert.ts                公告构造 / 解析 / 冒名检测
  src/merkle.ts                Merkle 根（公告用）
  src/corpus_gen.ts            确定性合成语料生成器（测试与演示用）
  src/embed.ts                 **TS 侧嵌入定案实现**（bge-small-zh-v1.5 ONNX）
  src/import_corpus.ts         **通用语料导入**（第三方自带语料 → 合规快照，第 19 轮）
  src/node.ts                  节点运行时（gossipsub + LAN DHT + 查询协议）
  src/client.ts                扇出 / 合并 / 去重 / 回执与内容校验 / 热路径路由缓存
  src/replica.ts               **跨副本交叉比对（纯函数）**：分数冲突 / 集合分歧 / 副本确认 / 副本内同分簇
  src/metrics.ts               客户端埋点（请求数 / 上下行字节 / 各阶段耗时 / p95）
  src/cli.ts                   gen-corpus | gen-vector | import | serve | query | demo
  test/unit.test.ts            协议与公告单元测试（12 条）
  test/embed.test.ts           嵌入定案口径 + 分片口径单元测试（7 条）
  test/response-mode.test.ts   响应模式（full/snippet/idscore）单元 + 端到端测试（5 条）
  test/e2e.test.ts             双节点端到端闭环（11 条验收项）
  test/replica.test.ts         复制 R≥2 / 跨副本交叉比对 / 降级标记（8 条）
  test/fail-closed.test.ts     fail-closed 剔除判据（分数冲突归因 / 自我匹配 / 同分簇，端到端 14 条）
  test/recall.test.ts         三口径召回统计（严格 / 分母修正 / 文本等价，5 条）
  test/import_corpus.test.ts  通用语料导入口径单元测试（10 条，第 19 轮）
packages/core/src/
  recall.ts                    **三口径召回统计（共享纯函数）**：严格 id / 分母修正 / 文本等价
tools/
  py-contract/rag_contract.py  Python 侧契约参考实现（纯标准库）
  py-contract/make_fixtures.py 生成跨语言测试向量
  py-contract/test_contract.py Python 侧一致性测试
  export_corpus.py             yanbao SQLite → p2p-rag 语料快照
  two-process-check.ts         跨进程取证（2×serve + 1×query 独立进程）
  embed-check.ts               嵌入对拍（TS 向量 vs 语料 Python 向量，含交叉匹配）
  probe-embed-batch.ts         嵌入变体探针（批量/单条/小写化三变体）
  split-corpus.ts              语料分片器（按 info_code 切 N 个域）
  gen-evalset.ts               评测集生成器（查询集 + 中心化 ground truth）
  eval-p2p.ts                  Phase 1/2 评测执行器（P2P fanout vs 中心化基线 + 副本拓扑 + 杀副本）
  analyze-recall.ts            召回损失归因（等价片段竞争 vs 真丢 + 三种口径）
  replicate-corpus.ts          语料复制器（分片 → R 份副本，link/copy 两种模式）
  replica-demo.ts              真实分片上的 R=2 跨副本比对演示（--tamper 可注入向量篡改）
  degrade-report.ts            降级召回对照报告（基线 vs 各降级场景，三口径 + Gate 判定）
  tamper-corpus.ts             恶意语料生成器（text / vector / forge 三档投毒，产出 poison.json）
  poison-report.ts             投毒抵抗对照报告（三档攻击并排 + Gate 判定）
fixtures/                      双侧共享的测试向量（test-vectors / chunk-parity / chunk-fuzz）
models/                        本地 ONNX 模型权重（不入库，见 .gitignore）
evalset/                      Phase 1/2 评测产出（不入库）
.minimax/skills/
  p2p-rag-peer/                **peer 侧接入手册（项目级 skill，第 18 轮）**
    SKILL.md                   能力边界 / 决策表 / serve 流程 / query 流程 / 输出逐行解读 / 故障速查
    references/protocol.md     协议字段表 / 错误码 / 公告字段 / embed_fp 与 chunk_id 计算式 / 嵌入口径
    references/troubleshooting.md 发现类·口径类·副本类·安全边界·Windows 命令层面的排查清单
    scripts/embed-query.ts     真实语料的查询向量生成器（从 manifest 读 dim + embed_fp）
libp2p-notes/                  调研缓存的官方一手材料（仅参考，非交付物）
```

## 跑起来

```bash
# TS 侧测试（必须是 glob 形式；目录形式在 Node 上跑不起来）
npm test
node --test "packages/core/test/*.test.ts"

# 类型检查（不产编译产物，运行时仍是 Node 原生类型剥离）
npx tsc --noEmit
npm run typecheck

# 类型检查 + 测试一条龙
npm run check

# 双侧一致性测试（纯标准库；本仓库 .venv 已装 pypdf 仅用于生成切块基准）
python tools/py-contract/test_contract.py
.venv/Scripts/python.exe tools/py-contract/test_contract.py

# 切块实时差分：现场比对 yanbao 真实切块器 vs TS 移植版
npm run test:diff
python tools/py-contract/diff_live.py --cases 300 --seed 42

# 重新生成测试向量（改动契约算法后必须执行）
npm run fixtures
.venv/Scripts/python.exe tools/py-contract/make_fixtures.py

# 管线冒烟（不需要真实语料）
.venv/Scripts/python.exe tools/export_corpus.py --out corpus/fake --fake 50
node packages/core/src/cli.ts verify corpus/fake

# 部分向量化路径冒烟（每 3 条丢 1 条向量）
.venv/Scripts/python.exe tools/export_corpus.py --out corpus/fake-partial --fake 30 --partial-vectors
node packages/core/src/cli.ts verify corpus/fake-partial

# P2P 端到端（Phase 0b）
node --test "packages/node/test/e2e.test.ts"

# 跨进程取证：真起 2 个 serve 进程 + 1 个 query 进程
node tools/two-process-check.ts

# 本机双节点闭环演示（一条命令跑通公告 → 发现 → 查询 → 校验）
node packages/node/src/cli.ts demo --chunks 200 --dim 64

# 手工起两个节点
node packages/node/src/cli.ts gen-corpus --domain alpha --out corpus/demo-alpha --chunks 500 --dim 512
node packages/node/src/cli.ts gen-corpus --domain beta  --out corpus/demo-beta  --chunks 500 --dim 512
node packages/node/src/cli.ts serve --corpus alpha=corpus/demo-alpha --port 9001 --announce-interval 2000
node packages/node/src/cli.ts serve --corpus beta=corpus/demo-beta --port 9002 --bootstrap /ip4/127.0.0.1/tcp/9001
```

> **要按「Agent 作为 peer 接入」的方式操作**，直接看项目级 skill
> **`.minimax/skills/p2p-rag-peer/SKILL.md`**（含决策表、serve/query 全流程、输出逐行解读、故障速查）。
> 真实研报语料的查询向量用它自带的 `scripts/embed-query.ts` 生成（`gen-vector` 只适用于合成语料）。

### 第三方 peer 用自己的 RAG 语料开一个 serve（第 19 轮新增）

```bash
# ① 导入：records（自己切好块 + 自带向量）或 docs（只给原始文档，工具切块并可补向量）
node packages/node/src/cli.ts import --domain acme-rag-v1 --out corpus/acme-rag-v1 \
  --records my-records.jsonl \
  --embed-model acme-embed-v1 --embed-version 1.0.0 --embed-quant fp32 --embed-dim 512 --embed-norm l2

node packages/node/src/cli.ts import --domain acme-docs-v1 --out corpus/acme-docs-v1 \
  --docs ./my-docs --model-dir "$(pwd)/models/bge-small-zh-v1.5"

# ② 校验（可选但建议）
node packages/core/src/cli.ts verify corpus/acme-rag-v1

# ③ 开节点：域名必须与 manifest 里的 domain 一致
node packages/node/src/cli.ts serve --corpus acme-rag-v1=corpus/acme-rag-v1 --port 9105 --announce-interval 2000
```

查询方注意事项（实测结论）：**查询向量必须与服务端同一 `embed_fp`**；
客户端**不要挂异指纹的本地语料**（否则对方公告会被直接丢弃，`--embed-fp` 绕不过）。
完整步骤见 `.minimax/skills/p2p-rag-peer/SKILL.md` **§9**。

## Phase 1：评测集与嵌入定案（已落地）

三步一条龙，每步都可单独复跑：

```bash
# ① 嵌入对拍：TS 侧向量 vs 语料里的 Python 向量
node tools/embed-check.ts --corpus corpus/yanbao-head --limit 24 --min-chunk-index 1

# ② 分片：把全量语料按 info_code（研报）切成 8 个域，chunk_id 随域重算
node tools/split-corpus.ts --corpus corpus/yanbao-reports --out corpus/shards --shards 8

# ③ 生成评测集：520 条查询（标题 416 + 正文 104）+ 中心化全量检索 ground truth
node tools/gen-evalset.ts --corpus corpus/yanbao-reports --out evalset/evalset.json \
  --queries 520 --shards 8 --k 10 --model-dir models/bge-small-zh-v1.5

# ④ 跑评测：真起 8 个 serve 进程（各持一片），客户端跨域扇出，对比中心化基线
node tools/eval-p2p.ts --shards-dir corpus/shards --evalset evalset/evalset.json \
  --queries 520 --k 10 --k-prime 30 --out evalset/result.json

# ④' 响应模式 sweep（真实协议字节）：3 种模式 × 3 个 k' 扇出量
node tools/eval-p2p.ts --shards-dir corpus/shards --evalset evalset/evalset.json \
  --queries 520 --k 10 --k-prime 30 --modes full,snippet,idscore --k-prime-list 3,10,30 \
  --out evalset/result.json

# ⑤ 召回损失归因：漏项是「等价片段竞争」还是「真丢」
node tools/analyze-recall.ts --shards-dir corpus/shards --evalset evalset/evalset.json \
  --result evalset/result.json --examples 3
```

## Phase 2：复制 R≥2 与跨副本交叉比对（已落地）

```bash
# ① 把分片语料复制成 R=2 份副本（默认硬链接 = 零拷贝；篡改实验必须用 --mode copy）
node tools/replicate-corpus.ts --shards-dir corpus/shards --out corpus/shards-r2 \
  --replicas 2 --domains s00,s01

# ② 真实分片上的 R=2 跨副本比对演示（两个副本节点 + 一个纯客户端）
#    --tamper 会额外注入一次「向量被改过」（原文与 chunk_id 不变）
node tools/replica-demo.ts --shard s00 --k 5 --tamper

# ③ 手工起两个持有同一分片副本的节点（**副本组标识必须相同**，如都填 s00）
node packages/node/src/cli.ts serve --corpus s00=corpus/shards-r2/r0/s00 \
  --port 9001 --replica-group s00
node packages/node/src/cli.ts serve --corpus s00=corpus/shards-r2/r1/s00 \
  --port 9002 --bootstrap /ip4/127.0.0.1/tcp/9001 --replica-group s00
```

## Phase 2：降级召回实测（P2-2，已落地）

四档全量评测（每档 520 条查询、k′=30、真实 libp2p+TCP、真实语料；
**必须串行跑**，端口互不重叠）：

```bash
# ① 基线：R=1 全活（同代码复测，作为对照）
node tools/eval-p2p.ts --shards-dir corpus/shards --replica-dir corpus/shards-r2 \
  --evalset evalset/evalset.json --queries 520 --k 10 --k-prime 30 --modes full \
  --replicas 1 --kill-plan none --scenario 'R1-全活(同代码复测)' \
  --base-port 9900 --out evalset/result-r1-alive.json

# ② R=2 全活
node tools/eval-p2p.ts ... --replicas 2 --kill-plan none --scenario 'R2-全活' \
  --base-port 9910 --out evalset/result-r2-alive.json

# ③ R=2 每分片杀一份（**Gate 场景**：单 peer 不可达，域仍有持有者）
node tools/eval-p2p.ts ... --replicas 2 --kill-plan one-per-shard --scenario 'R2-杀一份' \
  --base-port 9920 --out evalset/result-r2-killone.json

# ④ R=2 杀光 s00（**floor 场景**：整域无冗余 = 召回下界）
node tools/eval-p2p.ts ... --replicas 2 --kill-plan all-of-one-shard --kill-shard 0 \
  --scenario 'R2-杀光s00' --base-port 9930 --out evalset/result-r2-killall-s00.json

# ⑤ 三口径对照 + Gate 判定（gate 场景参与判定，floor 只报数）
node tools/degrade-report.ts --evalset evalset/evalset.json --shards-dir corpus/shards \
  --baseline evalset/result-r1-alive.json \
  --scenario "R2全活=evalset/result-r2-alive.json:gate" \
  --scenario "R2杀一份=evalset/result-r2-killone.json:gate" \
  --scenario "R2杀光s00=evalset/result-r2-killall-s00.json:floor" \
  --out evalset/degrade-report.json
```

> `degrade-report` 的 Gate 不过时**退出码 1**（看日志里的 `[error]` 行，
> 不要用管道 `| Select-String` 判断成败 —— 那会掩盖退出码）。
> `--scenario` 语法 = `名称=结果文件[:gate|:floor]`，缺省角色是 `gate`。

## Phase 2：投毒抵抗实测（P2-2，已落地）

三档攻击（同一份 s00 语料、同一批目标查询、同一处恶意副本位置；**必须串行跑**，端口互不重叠）：

```bash
# ① 生成三份恶意语料（text 改原文 / vector 改向量 / forge 只追加自洽伪造 chunk）
node tools/tamper-corpus.ts --src corpus/shards-r2/r0/s00 --out corpus/shards-poison/text/s00 \
  --mode text --evalset evalset/evalset.json --target-queries 20 --poison-per-query 10 \
  --model-dir models/bge-small-zh-v1.5
# vector / forge 同理，只换 --mode 与 --out

# ② 跑投毒评测（16 个 serve 进程，第 1 份副本换恶意语料；只给恶意副本开 --allow-inconsistent-corpus）
node tools/eval-p2p.ts --shards-dir corpus/shards --replica-dir corpus/shards-r2 \
  --evalset evalset/evalset.json --queries 520 --k 10 --k-prime 30 --modes full --k-prime-list 30 \
  --timeout-ms 15000 --replicas 2 --kill-plan none \
  --malicious-dir corpus/shards-poison/text --malicious-shard s00 --malicious-replica 1 \
  --scenario '投毒-text(R2,恶意副本r1,fail-closed)' --base-port 9940 \
  --out evalset/result-poison-text-failclosed.json
# vector / forge 同理：只换 --malicious-dir / --scenario / --base-port / --out

# ②' 干净基线（同一份 fail-closed 代码，作为召回与零误伤的对照）
node tools/eval-p2p.ts --shards-dir corpus/shards --replica-dir corpus/shards-r2 \
  --evalset evalset/evalset.json --queries 520 --k 10 --k-prime 30 --modes full --k-prime-list 30 \
  --timeout-ms 15000 --replicas 2 --kill-plan none \
  --scenario 'R2-全活(fail-closed)' --base-port 9930 \
  --out evalset/result-r2-alive-failclosed.json

# ③ 三档并排 + Gate 判定
node tools/poison-report.ts --baseline evalset/result-r2-alive-failclosed.json \
  --result "text=evalset/result-poison-text-failclosed.json" \
  --result "vector=evalset/result-poison-vector-failclosed.json" \
  --result "forge=evalset/result-poison-forge-failclosed.json" \
  --out evalset/poison-report-failclosed.json
```

> **⚠️ 客户端处置口径（fail-closed，默认开）**：客户端**检出即剔除**，不再只报不拦。
> 评测器默认 `fail_closed=true`；要复现第 14 轮的 fail-open 历史口径，加 `--fail-open`。
> CLI 侧对应 `query --fail-open` / `query --fail-closed-on-divergence` / `query --self-match-threshold`，
> 启动时会打印一行 `[fail-closed] 开（检出即剔除） 自我匹配阈值=0.99 集合分歧剔除=关`。
> **「集合分歧全量剔除」默认关** —— 它会连带剔除诚实副本漏报的条目，属未决口径。

> **⚠️ `serve --allow-inconsistent-corpus` 会**跳过语料入库自检**
> （逐条重算 `chunk_id`，对不上就拒绝启动）。它只给恶意副本开，
> **生产环境绝不可开** —— 它等于允许节点端出自相矛盾的语料。

> **⚠️ 端口互不重叠、且必须串行**：四档评测各起 16 个 `serve` 进程（约 4.5 分钟/档），
> 评测期间不要跑其它重 CPU 任务（会污染延迟 p95）。

### 嵌入定案（结论写在设计文档 §5.1.1）

TS 侧跑**同一个模型** `BAAI/bge-small-zh-v1.5`（本地 fp32 ONNX，禁止联网），
口径 = **先小写化** → NFD 去变音符号 → `max_length=512` 截断 → **CLS pooling** → L2 归一化。

最容易踩的一步是**小写化**：sentence-transformers 读 `sentence_bert_config.json` 的
`do_lower_case: true`，而官方 `tokenizer_config.json` 写的是 `false`，
Xenova 导出的 `tokenizer.json` 跟着 `false` 走 —— 不显式小写化，向量对不上，
而且**不报错**（实测余弦仍有 0.94~0.99，看着像「差不多」）。
小写化后 ≤512 token 的 chunk 余弦**精确等于 1.000000**；
>512 token 的长 chunk 两侧都截断，残差 0.9986~0.9995（不影响排序，但不是逐元素一致）。

已排除的其它可能：**不是**语料侧整体错配（对拍加了交叉匹配，全部 `best=self`），
**不是** padding / attention_mask 问题（批量 vs 单条余弦完全一致）。

模型目录必须给**绝对路径**或可直接用的相对本地路径：`Embedder.load` 内部会 resolve 成绝对路径，
并显式校验 `tokenizer.json` 存在 —— 否则 transformers.js 的报错
（`tokenizer_config.json was not found`）极具误导性，会让人以为是模型文件缺失。


### 发现时序三个参数的关系

| 参数 | 属于 | 默认 | 含义 |
|---|---|---|---|
| `serve --announce-interval` | 节点侧 | 30000ms | 本节点的公告周期，写进公告 `announce_interval_ms`，客户端据此推导等待窗口 |
| `query --settle` | 客户端侧 | 1500ms | 路由表静默窗口**下限**（不是最终值） |
| `query --topic-wait` | 客户端侧 | 3000ms | 发现总预算（超时上限） |

实际等待窗口 = `max(--settle, 公告平面上观察到的最大公告周期)`。
所以 `--settle` 调小不会让查询变快：只要公告周期是 30s，窗口就不会短于 30s；
预算 `--topic-wait` 也不得小于公告周期，否则会被告警点名（`[warning] … 超过本次发现预算 …`）。

手工跨进程查询（纯客户端不持语料时，`query` 会回退到向量文件里带的 `embed_fp`；
也可用 `--embed-fp` 显式覆盖；两者都没有则服务端以 `embed_fp_mismatch` 显式拒答）：

```bash
# 从语料目录导出查询向量（同时带出 embed_fp）
node packages/node/src/cli.ts gen-vector --corpus corpus/demo-alpha --topic 0 --out corpus/q.json

# 独立 query 进程
node packages/node/src/cli.ts query --domain alpha --vector corpus/q.json \
  --bootstrap /ip4/127.0.0.1/tcp/9001 --settle 1500 --topic-wait 5000

# 同一查询切响应模式（full / snippet / idscore）
node packages/node/src/cli.ts query --domain alpha --vector corpus/q.json \
  --response-mode idscore --bootstrap /ip4/127.0.0.1/tcp/9001
```

> `--bootstrap` 不必带 peer id（`/ip4/127.0.0.1/tcp/9001` 即可）。要精确寻址时补 `/p2p/<真实 peer id>`，peer id 取自 serve 启动日志的 `[node] peer=...` 行。

> `--response-mode` 缺省 `full`（回原文，老行为）；非法值**显式报错退出**，不静默回落。
> `idscore` 模式命中会带 `[warning] …未做内容级校验…` —— 这不是故障，是口径限制：
> 原文没出域，客户端无法重算 `chunk_id`，命中集合的完整性只由回执签名覆盖。

> `gen-vector` **只适用于 `gen-corpus` 生成的合成语料**（它需要语料目录里的
> `query-vectors.json`）。真实研报语料没有内置查询向量素材，此时会**带上下文地报错并退出码 1**：
> 「语料目录 X 里没有 query-vectors.json —— gen-vector 只适用于 gen-corpus 生成的合成语料
> （真实研报语料没有内置的查询向量素材，请自行提供查询向量文件）」。

真实语料导出（yanbao-mcp 侧 `yanbao download` + `yanbao index --full` 之后；
**必须用装了 sqlite-vec 的解释器**，否则读不了 `chunk_vectors` 这个 vec0 虚表）：

```bash
# 先小批量验证通路
.venv/Scripts/python.exe tools/export_corpus.py --out corpus/yanbao-head --limit 5000
node packages/core/src/cli.ts verify corpus/yanbao-head

# 全量导出
.venv/Scripts/python.exe tools/export_corpus.py --out corpus/yanbao-reports
node packages/core/src/cli.ts verify corpus/yanbao-reports
```

## 下一步

1. ~~**响应协议改成 id+score（模式 A）**~~ → **本轮已落地**：请求新增 `response_mode`
   （`full` / `snippet` / `idscore`，缺省 `full`），服务端、客户端、CLI、测试全链路可切；
   字节改用**真实协议字节**实测（见上表与设计文档 §7.3.1 的 sweep 表）。
   **但代价必须一起记**：`idscore` 模式原文不出域 → 客户端**无法重算 `chunk_id`** →
   **内容级校验不成立**，只能记 warning 并靠回执签名兜住「命中集合」这一层。
   下一步要做的是**给「摘要/仅 id」模式补一条不依赖原文的校验手段**（例如把 chunk_id 的
   哈希原像之外的校验子句随摘要一起下发，或 Phase 2 的 R≥2 副本交叉比对），
   否则模式 A 下的投毒抵抗比模式 B 弱一档。
   —— **P2-1 已部分兑现**：R≥2 副本交叉比对在 `snippet`/`idscore` 下**照样能跑**
   （它比对的是「命中集合 + 分数」，不依赖原文），但它证明的是「副本之间一致」，
   **不等于**「内容本身可信」；要覆盖 idscore 模式的内容级投毒，仍需更强的校验手段。
2. **capability token**：签发 / 校验 / 撤销（设计 §5.3）。身份 ≠ 权限，
   撤销生效窗口（T6）必须写进 SLA。
3. **把评测口径本身修掉**：§7.3.1 已证明当前 recall 分母有缺陷（ground truth 含重复 id、
   等价文本副本导致 id 级不匹配）。正式报数应改用「唯一 id 归一化」或「文本等价」口径，
   并在评测集生成阶段就去重。**本轮 sweep 还暴露了另一条口径敏感性**：
   严格 id 口径的 recall 会随 k'（扇出候选数）变化 —— 候选越多，同分并列越多，
   top-10 边界的 tie-break 越容易选到「等价但不同 id」的副本；文本等价口径则始终 100%。
   报数时必须同时给 k' 与两种口径。
4. **降级与规模化**：≥50 节点的召回/延迟曲线、**冷发现 p95**（当前全程热路径，路由缓存一命中就走热路）。
   —— **P2-2 已把「降级召回」这一项测完**：R=2 每分片杀一份 ⇒ 三口径 Δ = 0.00pp，
   Gate「降级召回 ≥ 基线 −10%」**PASS**；整域杀光的 −13.62pp 作为「无冗余下界」单列（floor，不参与 Gate）。
   —— **「投毒抵抗」在 `full` 模式下已测完**（见上表）：fail-closed 改造后 Gate **PASS** ——
   `text` / `vector` / `forge` 三档投毒项进 top-10 全部 **0.000%**，召回 97.40% / 97.38% / 97.50%
   （Δ = −0.10pp / −0.12pp / 0.00pp），干净基线零剔除。
   —— **第 16 轮把 `snippet` / `idscore` 降级响应模式也测了：投毒抵抗在该模式下不成立** ——
   干净基线召回仍 97.50%，但 `text` 族**剔除 0 条**（客户端无原文 ⇒ 无内容级校验），
   `vector` / `forge` 只能靠「副本内同分簇」等物理判据兜住，
   且新增 `text-head` 变体证明：**篡改置于原文开头时，恶意副本先到 ⇒ 投毒真的落地（36/5196 = 0.693%，30 条查询中招），零检出零剔除**。
   **仍未测**：≥2 个恶意副本同时在场时的稳定性（**第 17 轮已测「整域被控」这一档：fail-closed 三条判据全部退化，见上文数字表**）；
   降级模式下的内容级防线（需协议口径变更）。
5. ~~**fail-closed 还是 fail-open（需要定口径）**~~ → **本轮已定案并落地**：
   客户端默认 **fail-closed（检出即剔除）**，剔除依据只认两类**物理理由**且必须与副本对照合用 ——
   ① 跨副本分数冲突（可归因 ⇒ 降权；不可归因 ⇒ 剔除该 `chunk_id`）；
   ② 单副本独有 + 自我匹配（≥ 0.99）⇒ 剔除；
   ③ **副本内同分簇**（同一 peer 对不同 `chunk_id` 给出逐位相同分数 ⇒ 向量必然相同）⇒ 剔除。
   口径、两个必要前提（`corroborated_by` 排除语料自身的合法重复向量、按不同 `chunk_id` 去重）
   与「自我匹配阈值 0.99 不能单独作剔除依据」的教训写在设计文档 §5.4.5。
   **仍属未决口径**：「集合分歧 extra 全量剔除」默认**关**（`--fail-closed-on-divergence` 可开）。
   **遗留实验**：多恶意副本（>1）稳定性（**第 17 轮已补「整域被控」一档，结论是 fail-closed 退化为 fail-open**）、
   降级响应模式下的内容级防线方案（第 16 轮已测出降级模式下投毒抵抗**不成立**）。
6. **CI 化**：`npm run check`（typecheck + 测试）已就位，接入 CI。

> 阶段进度另见 **[docs/progress.md](docs/progress.md)**（每轮工作更新一次的进度跟踪表）。

## 重要提醒

设计文档中**尚未被实测替换**的延迟 / 带宽 / 召回数字仍是**估算模型输出**。
Phase 1 已用真实语料（592,354 chunk / 28,450 篇研报）+ 真实多进程 P2P 拓扑（8 进程、真实 libp2p/TCP）
替换了 §7.3 里「召回质量 / 端到端延迟 / 传输成本」三项与 §7.4 表格，
P2-2 又补上「降级能力」（Gate PASS，见 §5.4.3）与「投毒抵抗」（Gate **FAIL**，见 §5.4.4）两项；
第 15 轮的 fail-closed 改造把「投毒抵抗」从 FAIL 翻成 **PASS**（见 §5.4.5）——**但那只在 `full` 响应模式下成立**；
第 16 轮把同一实验搬到 `snippet` / `idscore` 降级响应模式下重跑，结论是**投毒抵抗在该模式下不成立**（见 §5.4.6）；
其余各项（冷发现、查询泄露、规模化）**仍标为未测**。

**「投毒抵抗 PASS」必须带响应模式这个限定**：第 15/16 轮的 PASS 来自 `full` 模式 ——
原文出域，客户端能重算 `chunk_id`，才有内容级校验这第一道防线。
降级到 `snippet` / `idscore` 后原文不出域，客户端**不重算 `chunk_id`**，
内容级校验整条缺席（实测：`text` 族剔除 **0 条**），
剩下的只有「副本内同分簇」「跨副本分数冲突」这类**物理判据**——
它们能挡住 `vector` / `forge`（投毒项进 top-10 0.000%），
但挡不住「把篡改文本混进原文」这种 `text` 族攻击。
**这不是「没测出来」，是「按当前协议必然挡不住」。**

**降级模式下 `text` 族不可判定，`text-head` 会真落地**：
`text`（篡改在文末）在 `snippet` 下的摘要与诚实副本**逐字节相同** ⇒ 判据依赖原文 ⇒
评测器判为**不可判定**（不是「0 条中招」）；本项目为此新增 `text-head` 变体（篡改置于原文开头），
实测**恶意副本先到时投毒真的落地：36/5196 = 0.693%，30 条查询中招，零检出零剔除**。
⇒ 降级响应模式在当前协议下**没有任何内容级防线**。

**条目比例会低估查询级暴露**：同一组对照实验里，投毒条目比例只有 0.693%，
但对应的是 **30/520 = 5.8% 的查询**中招 —— 投毒条目会扩散到非目标查询。
报数必须**条目比例与查询比例并列**，只报条目比例会给出虚假的安全感。

**同分先到者胜 ⇒ 「0 条落地」可能只是运气**：客户端合并对同一 `chunk_id` 的多副本内容
用 `hit.score > existing.score`（**严格大于**）裁决 ⇒ 同分时**先到的那份胜出**。
因此恶意副本那份是否进入结果是「任意但可复现」的，
本轮用「恶意副本 = 第 0 份（先到）」的对照实验直接证明了这个差异决定投毒是否落地（0 条 vs 36 条）。
所以投毒档**零落地 + 零检出信号**时必须判 **FAIL（空档）**，**不得**当作通过 ——
「没有落地」只是顺序的运气，不是防线生效。

**评测口径变更必须显式标注**：评测器 `format_version` 第 16 轮 v6 → v8，
**第 15 轮（v6）与第 16 轮（v8）的数字不可直接比较**；
「不可判定」的档位**不参与 Gate 判定**，但总判定不得为 PASS（工具退出码非 0）。
第 17 轮评测器再升 v8 → **v9**、报告工具 v1 → **v2**（`--malicious-replica` 支持逗号列表），
**第 16 轮（v8）与第 17 轮（v9）同样不可直接比较** —— 本轮换的是**攻击面**，不是重复实验。

**fail-closed 的三条判据都靠「域内还有诚实副本可对照」撑着 —— 整域被控下全部退化**（第 17 轮实测）：
攻击面放大到「同域 2/2 副本全恶意」后，
① 跨副本分数冲突**恒为 0**（两个坏副本互相印证）、② 集合分歧**恒为 0**、
③ 副本内同分簇**被 `corroborated_by` 豁免**（它无法区分「语料自身合法重复向量」与「攻击者批量替换向量」
⇒ 只记 warning 不剔除，`filtered = 0`）。
结果：**fail-closed 在整域被控下退化为 fail-open** —— `forge` 档 **16.205% / Δ −16.19pp**
与第 14 轮 fail-open 历史口径**逐位相同**，`vector` 档 15.878%。
**这是设计前提被攻破，不是实现 bug。**
⇒ 报「投毒抵抗 PASS」时必须同时声明**攻击面**（域内还剩几份诚实副本），否则数字没有可比性。

**召回/命中率类指标对「内容被替换」完全失明**（第 17 轮）：
`text-head`/`snippet` 在整域被控下有 **36 条投毒落地、30 条查询中招**，
召回却与干净基线**逐位相同（97.50%）**、**零标记零剔除**。
⇒ 只看召回会得出「系统健康」的错误结论；必须同时看**投毒项比例**与**信号种类**两栏。

**整域被控下唯一还站得住的防线仍是 `full` 模式的内容级校验**：
0 条落地、剔除 408、标记 140，代价是召回 **97.50% → 96.83%（−0.67pp）**
（诚实副本消失，只能整条丢弃被篡改 chunk）。
**降级响应模式（`snippet`/`idscore`）在整域被控下没有任何有效防线。**

**「域内没有诚实副本可对照」目前不是客户端可识别的显式状态**：
客户端拿到的是「一切正常」的响应，看不出自己正在被一个坏域喂结果。
是否把它写成显式状态并据此降级/拒答，属**协议口径变更，未授权**，本轮只测出问题、不擅自改。

**「被标记」≠「被挡住」，直到剔除落地**：改造前（fail-open）投毒实测里三档攻击的中招查询
**全部被标记**（26/26、102/102），但 `vector`/`forge` 两档仍有 3.888% / 16.205% 的投毒项留在
top-10 里并把真实命中挤出去（召回 −15.52pp / −16.19pp）—— 只报「100% 被标记」会给出完全错误的安全感。
**现在客户端是 fail-closed（检出即剔除）**，三档投毒项进 top-10 全部 **0.000%**、干净基线零剔除；
但**报数仍必须同时给「比例」与「信号种类」两栏**，因为「被标记」那一半在没有中招查询时是**平凡成立**的。

**fail-closed 的剔除依据必须写进文档**：剔除只认三类**物理理由**且**必须与副本对照合用** ——
「跨副本分数冲突」「单副本独有 + 自我匹配」「副本内同分簇」；两个必要前提见设计文档 §5.4.5。
**自我匹配阈值 0.99 不能单独作剔除依据**：合法正文自检索查询余弦 = 1.0（评测集 104 条），
首轮 fail-closed 曾误伤这 104 条（召回 97.50% → 91.83%）。

**自洽伪造（`forge`）曾经是盲区，现在靠「副本内同分簇」兜住**：伪造 chunk 内部自洽（`chunk_id` 按内容重算、向量 = 查询向量），
诚实副本根本没有这个 id ⇒ 跨副本分数比对**无从报起**（`score_conflict` = 0）、内容级校验也成立（id 对得上），
改造前唯一剩下的信号是「集合分歧」这个最弱的 warning。
新判据「副本内同分簇」（同一 peer 对**不同** `chunk_id` 给出**逐位相同**的分数 ⇒ 向量必然相同）
不依赖副本身份、不依赖内容校验 ⇒ forge 档 **2974 条靠它剔除**（`duplicate_vector`）。
这正好印证设计 §5.4 的「可验证检索三级强度」：第 2 级（完备性可验证）没有实用密码学方案，
但**物理一致性**（同一份评分不可能给两个不同 chunk 打逐位相同的分）是一条独立可用的工程判据。

**`serve --allow-inconsistent-corpus` 生产环境绝不可开**：它跳过语料入库自检
（逐条重算 `chunk_id`，对不上就拒绝启动）。这道自检挡的是「快照被截断 / 拼接 / 参数不符」，
**不是**对恶意持有者的防御 —— 真实攻击者持有者根本不做自检。
本项目只在投毒实测里给恶意副本开它，用来模拟一个不做自检的攻击者；
打开它等于允许节点端出自相矛盾的语料。

**降级场景必须带角色**：单 peer 不可达（Gate 判定）≠ 整域副本全灭（无冗余召回下界）。
两者混算会把判定线弄丢——本项目实测正好踩中：整域杀光是 −13.62pp（越线），
但那**不是** Gate 要问的问题。汇总工具用 `--scenario 名称=文件[:gate|:floor]` 分开报。

**gossipsub 的 IP 共址惩罚是同机多副本场景的隐形杀手**：默认参数会把同一 IP 上的
合法节点按 `(n-10)²` 罚成负分、踢出 mesh，而 `allowPublishToZeroTopicPeers=true`
会让发布**静默丢弃**。症状是「进程都在、连接都通、就是收不到公告」。
本项目默认关闭该惩罚（`--ip-colocation-penalty off`），代价 = 失去 IP 维度 Sybil 惩罚。

**报数必须带口径**：同一批结果有三个召回数 —— chunk_id 严格口径 97.50%、分母修正 99.28%、
文本等价 100.00%（真丢 0）。**只报 97.50% 会把「评测口径缺陷」误读成「分布式召回损失」**；
只报 100.00% 又是把 id 级差异抹掉。两个都要给，并附归因（`tools/analyze-recall.ts`）。

**字节也必须带口径**：下行字节是**真实协议字节**（实际收到的编码响应长度），但它取决于两件事 ——
**响应模式**（`full` / `snippet` / `idscore`）与**扇出量 k′**。只报「每查询 159.1KB」是
`full` + k′=30 这一档；`idscore` 在同一 k′ 下是 21.5KB，k′=3 时更低（5.7KB）。
报数字必须同时给**模式 + k′ + p50/p95/max**。

**省字节的代价要一起报**：`idscore`/`snippet` 下原文不出域 → 客户端**无法重算 `chunk_id`** →
**内容级校验不成立**，只能记 warning、命中标 `content_verified=false`，命中集合完整性由回执签名兜底。
「篡改文本会被丢弃并报错」这条能力只在 `full` 模式成立。
**第 16 轮的实测已经量化了这句代价**：降级模式下 `text` 族投毒**剔除 0 条**，
且 `text-head` 对照实验证明投毒可落地且**零检出** —— 「省字节」不是中性取舍，是**换掉了安全性质**。

**真实语料规模**（本机 `H:\code\yanbao-mcp\data\reports.db` 实测）：
592,354 个 chunk / 28,467 篇研报，512 维 float32；**唯一 chunk_id 只有 513,022 个**
（内容哈希 → 重复文本塌缩成同一 id，s00 分片 78,476 行 → 68,136 个唯一 id）。

- 带向量的 JSONL 快照约 **3.7 GB**，导出为流式（边读边写），耗时以分钟计。
- TS 侧当前是**全量向量常驻内存**（592k × 512 × 4B ≈ 1.2 GB），
  已超出设计文档 §5.5 里 Tier0「几十万 chunk」的舒适区；
  全量规模的落地依赖计划中的 Tier1（IVF-PQ）。**建议先用 `--limit` 做子集验证。**
- `H:\tmp\reports`（PDF 原件目录）在本机仍不存在，但 `reports.db` 已可用，
  因此快照导出与本地检索这条路**可以端到端跑通**。
