# P2P 分布式 RAG — 开发进度跟踪

> **本文件是开发进度跟踪表，每完成一轮工作就更新一次。**
> 口径基准：`docs/p2p-rag-design.md`（方案设计）与其 §8 分阶段路线。
> 实测数字一律来自本机真实运行（真实 libp2p/TCP、真实语料），**不接受估算模型输出冒充实测**。
> 最后更新：2027-01-02（第 32 轮 —— **补跑缺失的投毒实验**：跨域各 1 份恶意副本 + 回执签名 + 信誉分降权）：
> 用户拍板「先做第 1 项：补跑缺失的投毒实验」⇒ 对应设计文档 §5.4.7.5「仍未测」清单的前三项。
> ① **攻击面（口径变更）**：新增「**跨域各 1 份恶意副本**」档位 —— **8 个域各 1 份副本被投毒
> （8/16 持有者被攻陷）**，但**每域仍保留 1 份诚实副本**（非整域被控）；
> **这是新攻击面，与历史三档（单域 1/16、整域被控 2/2）数字不可直接比较**。
> ② **工具改造**（只动 `tools/`，`packages/node/src` 与 `packages/core/src` **一行未改**）：
> `tools/eval-p2p.ts` 的 `--malicious-shard` 支持逗号分隔多值与 `all`（每个分片读自己的 `poison.json`，
> **各分片攻击模式与篡改标记位置必须一致**，否则直接报错）；投毒汇总新增**逐分片明细**（`poison.shards[]`，
> **全局口径 = 各分片之和**，自检不通过直接抛错）；每查询新增**回执验签状态**与**降权条数**（取证用）；
> `format_version` v9 → **v10**（旧字段全保留，读取方式不变）；`tools/poison-report.ts` v2 → **v3**
> （新增攻击面口径行 + 逐分片表 + 回执验签行 + 降权行）。
> ③ **实测（12 格 = 4 攻击模式 × 3 响应模式，每格 520 条查询 / 16 个 `serve` 进程 / 8 域 / R=2，串行约 45 分钟）**：
> `forge` 三格：投毒项进 top-10 **0/5196 = 0.000%**、召回 **97.50%（Δ 0.00pp）**、剔除投毒项 24167、被标记 219/520；
> `vector` 三格：**1/5196 = 0.019%**（唯一 1 条中招**已被标记**）、召回 **95.92%（Δ −1.58pp）**、剔除 20027、**降权 166 条**；
> `text`/`text-head` 的 `full` 两格：**0/5195 = 0.000%**、召回 **96.48%（Δ −1.02pp）**（信号 `content_mismatch` 1029）；
> `text-head`/`snippet`：**114/5196 = 2.194%**（目标查询口径 **30.000%**）、**68 条中招、零检出零剔除 ⇒ Gate FAIL**；
> `text`/`snippet` 与 `text-head`/`idscore`：**判据不可判定（不是 0）** —— 其中 `text`/`snippet` 实测仍有 **7 条落地**。
> ⇒ **结论**：只要每域还留 1 份诚实副本，`forge`/`vector` 两条**物理判据**仍然站得住；
> **受控证据只有一条：召回代价随攻击面放大**（同代码同语料 `vector` 相对 gt 的**缺失条目**：干净基线 **34** /
> 单域 **40** / 多域 **141**（唯一 `(query, chunk)` 对口径 **27/33/109**，差值=重复 gt 行），召回 **97.50% → 97.38% → 95.92%**）；
> **「不在 1600 投毒 id 内」的部分条目三档恒为 18**（唯一对恒 17，多域只换 1 对）⇒ 变化全在投毒 id 上；
> **单域相对基线多出的 6 条全落 s00 投毒 id（基线 0 条）**，而**「仅 s00」集合筛单域与多域是同一组 6 条 ⇒ s00 贡献不变、
> 多域新增的 +101 条全来自 s01–s07（集合外 0 条）**（即攻击面本身）。
> **基数只有个位数到百位数 ⇒ 只作方向证据、不作精确倍率**（原文「13×」不作为结论）。
> 而**落地条数未证明是攻击面效应**：36 条来自第 16 轮「恶意副本排第 0 份」的**另一配置**、114 条来自本轮多域
> （两个变量同时变），同语料同配置的单域复跑两次各 **0 条** ⇒ **落地面是「应答顺序」的抽样值，
> 本轮没有受控证据说明它与被攻陷域数的关系**（**既不宣称「与域数无关」，也不宣称落地条数随域数放大**）。
> ④ **回执签名（子项 ②）**：12 格**命中级验签 0 失败、0 无法验签**（通过 119616–119913 条）⇒ 签名链路本身没被攻破；
> 但 `hitsDigest` **只覆盖命中集合摘要 `chunk_id:score`**（`packages/node/src/protocol.ts:209-214`）⇒
> **对「改原文」类投毒零内容级保护力**（`text` 族在 `full` 下挡住投毒靠的是**客户端重算 `chunk_id`**，不是回执）。
> ⑤ **信誉分（子项 ③）**：**仓内不存在持有者级信誉分机制**（全仓 grep 无命中）—— 最接近的是
> `packages/node/src/failclosed.ts` 的**命中级可归因重打分**（`RescoredHit`，**不是持有者级**、不跨查询累积；
> 本轮 `vector` 档降权 166 条，其余档 0 条）⇒ **实现持有者信誉分＝协议口径变更，需授权，本轮不做**。
> ⑥ **顺带修好两个真 bug**：`tools/eval-p2p.ts` 的 sweep 段循环头**被重复插入一份**（净 +2 括号 ⇒ `tsc` 直接报错）、
> `marker_position` 缺省回落**一律当 `tail`**（导致 forge/vector 多域直接报错中止）⇒ 现按模式回落
> （text→tail、text-head→head、vector/forge→none）。
> ⑦ **验证**：`tsc --noEmit` 0 错误、`npm test` **126/126**；**单域对照跑出与历史基线逐位相同**的数字
> （召回 97.50%、投毒进 top-10 0.000%、被标记 207/520）⇒ 多域改造没改坏旧口径；
> 另 `text-head`/`snippet` 单域**连跑两次各 0 条落地**（落地条数是应答顺序的抽样值，见 §4「第 32 轮」④）。
> ⑧ **本轮未动**：协议字段、默认值、测试断言；三条未决口径（capability token 错误码 / T6 撤销窗口 /
> **信誉分是否进协议字段**）仍不碰。
>
> 上一轮（第 31 轮 —— **core 门面收口：全仓只剩一处引用 `packages/core`**：
> 用户说「继续」⇒ 接着第 30 轮把剩下的耦合点收尾：D6（相对路径直连 core 源码）本轮闭合，
> D5（`protocol.ts` 混装）**经评估明确不拆**（理由见 §4「第 31 轮」）。
> ① **改动**：新增 `packages/node/src/core.ts` 门面（**全仓唯一**允许直接引用
> `packages/core/src/*` 的位置），把 `packages/node`（6 个 src + 9 个测试）与 `tools/`（12 个脚本）
> 共 **43 条 import 语句（分布在 27 个文件）**全部改走门面 ⇒ core 的文件布局 / 导出名变动只影响这一个文件；
> ② **为什么不改「包名解析」**（给 core 加 package.json、靠 workspaces 软链进 node_modules）：
> **实测** Node v24.23.0 拒绝执行 `node_modules` 下的 `.ts`
> （`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`，探针 `.probe/nm-probe/`，不进交付物），
> 而本仓坚持「不打包、直接 `node` 跑 `.ts`」⇒ 改包名解析必须先引入编译产物，
> 那是**改打包方式**，超出解耦范围；
> ③ **验证**：`tsc --noEmit` **0 错误**、`npm test` **126/126 全绿**（无新增 / 修改任何断言）、
> import 图断言 **6 条全绿**（新增「core 门面唯一性」「门面无反向依赖」两条）、
> 冷发现复测 Gate **PASS 2239ms**（第 30 轮 2229ms / 第 26.5 轮 2387ms，逐档同形）；
> ④ **本轮未动**：协议字段、默认值、测试断言、`packages/core` 自身、`protocol.ts`（D5）；
> 三条未决口径（capability token 错误码 / T6 撤销窗口 / 信誉分是否进协议字段）仍不碰。
>
> 上一轮（第 30 轮 —— **分层解耦：依赖倒置 + 六层拆分**：
> 用户要求「详细梳理代码的逻辑关系，然后做分层解耦优化」；本轮是**纯结构重构** ——
> 协议字段、默认值、测试断言一律不动，**行为等价是硬判据**。
> ① **梳理结论（改动前的 import 依赖图）**：`packages/core` 零第三方依赖、层次天然干净；
> 问题全在 `packages/node` —— **最严重的一条是依赖倒置**：`client.ts` 直接
> `import { RagNode } from './node.ts'` ⇒ **消费者（客户端）依赖了被消费者（服务端）的实现**；
> 其余五条：`node.ts` 一个类同时管传输/公告/发现/检索业务/故障注入/语料自检；
> `client.ts` 1130 行混了发现/传输/韧性/校验/策略/合并五类职责；
> `replica.ts` 名不副实（混装「跨副本观测」与「fail-closed 剔除策略」）；
> `protocol.ts` 混装 wire 编解码与域哈希（纯度尚可、风险低）；`node` 走相对路径引 core 源码。
> ② **拆成六层**（依赖方向严格单向向下，完整图见设计文档 §4.6）：新增 `ports.ts`
> （**只有类型**的宿主能力契约：`ClientContext` / `RouteTableView` / `RoutePeerView` / `DhtLike`）、
> `libp2p-types.ts`（libp2p 形状）、`transport.ts`（`readMessage` + `dialSearch`）、
> `discovery.ts`（公告 ∪ DHT 发现）、`dht.ts`（域哈希 → provider CID）、
> `search-service.ts`（服务端检索业务规则）、`failclosed.ts`（fail-closed 策略，从 `replica.ts` 分离）；
> `client.ts` 从 1130 行降为编排层，`node.ts` 降为适配层。
> ③ **依赖倒置怎么落地**：端口就是 TS `interface`，依赖注入就是构造函数的普通参数 ——
> **不引入任何第三方 DI 容器**，零第三方依赖纪律不变；
> `RagNode` 结构上满足 `ClientContext` ⇒ **既有调用方（cli / tools / 测试）一行都不用改**。
> ④ **端口刻意收窄**：`RouteTableView` 只读（`ReadonlyMap`），
> `RoutePeerView` **只暴露 `announce_interval_ms` + `replica_group`** ——
> 端口一旦退化成「整个 Advert」就等于没拆。
> ⑤ **可验证性**（一次性脚本 `.probe/import-graph.ts`，**不进交付物**）解析全仓 import：
> 客户端/传输/发现/端口层**不依赖 `node.ts`** ✅；纯模块零上层依赖 ✅；
> `ports.ts` 只有类型导出 ✅；全仓内部依赖**无环** ✅；`packages/core` 无任何第三方 import ✅。
> ⑥ **行为等价取证**：`tsc --noEmit` **0 错误**；`npm test` **126/126 全绿**（**没有新增或修改任何测试断言**）；
> 冷发现复测（`--announce-mode code-default`，真实 `s00` 语料 / 真实 libp2p+TCP / 每组 5 trial）
> 与第 26.5 轮基线**逐档对照**：`format_version` 1 → 1、Gate **PASS 2387ms → PASS 2229ms**、
> `cold-start` 发现 p50 1824→1833 / p95 2387→2229ms、settled **5/5 → 5/5**、
> `no-cache` 发现 p95 1851→1838ms、观察到的公告周期 **1000 → 1000ms**、
> route/dht/candidates 逐档同形 ⇒ **差异在测量抖动内，行为未变**；产物 `evalset/cold-r27-refactor.json`。
> ⑦ **仍未决的三条口径本轮刻意不碰**：capability token 错误码、T6 撤销窗口的数字与传播方式、
> 信誉分是否进协议字段（见 §5）—— 重构不该顺手替用户定。
> ⑧ **本轮未动**：协议层（`protocol.ts` / `advert.ts`）与 `packages/core` 保持原样；
> 「`node` 走相对路径引 core 源码」这条也未动（改它会牵动 `core` 的零依赖边界与打包方式，超出本轮范围）。
>
> 上上轮（第 26.5 轮 —— **冷发现修法落地：默认公告周期 30s → 1s**：
> 用户拍板「① 公告周期默认降到 1s（冷 Gate 转 PASS）」，第 26 轮悬置的冷发现矛盾就此闭环。
> ① **默认公告周期写进代码**（不只是写文档）：
> `packages/node/src/advert.ts` 新增 `DEFAULT_NODE_ANNOUNCE_INTERVAL_MS = 1_000`（节点自身默认），
> `node.ts` 与 `cli.ts`（`serve --announce-interval`）统一引用同一常量 ⇒ 库 API 与 CLI 同一套默认；
> ② **协议层兜底值另立且刻意保持 30s**（`LEGACY_ANNOUNCE_INTERVAL_FALLBACK_MS`）：
> 老公告缺 `announce_interval_ms` / 字段非法时回落的值决定客户端等待窗口，**必须保守取大**，
> 取小会早退漏持有者 ⇒ **这两个默认值不同是有意的，不是漏改**；
> ③ **无协议格式变更**（advert `v:1` 与字段集合不变，老节点仍发 30000、客户端按观察值推导窗口 ⇒ 混跑自洽）；
> ④ **取证口径防同义反复**（复用第 29 轮的教训）：`tools/cold-discovery.ts` 新增
> `--announce-mode explicit|code-default`，`code-default` **不传** `--announce-interval`、
> 让 serve 继承代码默认值；两次运行**同一份新代码**、**串行**，只差这一项口径；
> ⑤ **同代码复测结果**（真实 `s00` 语料 / 真实 libp2p+TCP / 每组 5 trial / 预算 3s / 静默下限 1.5s）：
> 基线（显式 30s）冷启动发现 p50 3019 / p95 **3044** / max 3044ms、**settled 0/5、5/5 零候选硬失败** ⇒ **FAIL**；
> 新默认（代码默认 1s，observed 5/5 = 1000）p50 1824 / p95 **2387** / max 2387ms、**settled 5/5、5/5 拿到候选并应答** ⇒ **PASS**；
> `no-cache` 口径 p95 **3027 → 1851ms**；产物 `evalset/cold-r26-5-{baseline-announce30s,code-default}.json`；
> ⑥ **判 Gate 的口径写清**：判据 = `cold-start` 口径 p95 < 3000ms（5 样本最近秩 p95 = max），
> 余量 613ms（20%）；样本量 5 ⇒ **单次抖动可能翻盘** ⇒ 「当前实测通过」≠「稳定通过」；
> ⑦ **代价实测（把「×30」量化成能进运维预算的量级）**：观察者节点 65s 窗口统计 ——
> 公告周期 30s ⇒ **1.8 条/分钟、740 B/分钟/节点**；1s ⇒ **59.1 条/分钟、23,627 B/分钟/节点**（单条 payload ~400B）
> ⇒ 条数 **32.8×**、字节 **31.9×**，折合 **≈1.0GB/月/节点**（不含 gossipsub 信封与 mesh 转发放大）；
> ⑧ **对既有 Gate 数字无影响**：`tools/eval-p2p.ts` 的 serve 本来就显式用 1000ms ⇒ 热路径口径未变；
> ⑨ 测试：新增 `packages/node/test/announce-default.test.ts` 三条（常量 / 库默认 /
> **CLI 默认真起 `serve` 子进程读它自己打印的「公告周期=1000ms」**）；
> 回归 **126/126 全绿**（123 → 126）；`tsc --noEmit` 0 错误）
>
> 上一轮（第 29 轮 —— **韧性开关「推荐默认值」定案 + 跨进程口径回归**：
> 用户拍板「定韧性开关推荐默认值」，第 27/28 轮悬置的运维默认问题就此落地。
> ① **默认值写进代码**（不只是写文档）：`packages/node/src/resilience.ts` 新增 5 个常量 ——
> `DEFAULT_MAX_RETRIES=1` / `DEFAULT_MAX_CONCURRENT_PER_PEER=1` / `DEFAULT_MIN_INTERVAL_PER_PEER_MS=0` /
> `DEFAULT_RESULT_CACHE_TTL_MS=0` / `DEFAULT_COALESCE=true`；
> ② **每个数字都有实测依据**（第 28 轮真实 libp2p+TCP + 真实 `s00` 语料 78,476 chunk × 512 维）：
> 重试 1 次 = 救回瞬时故障的拐点（0/5 → 5/5；=2 无额外收益；恒超时下每多一次多付满一个 timeout）；
> 每 peer 并发上限 1 = 把「全灭」变成「全活」（不限流 0/8 ⇒ 限流 8/8，p95 1486→1506ms）；
> 最小间隔 0 = 并发上限=1 已串行化，且**第 28 轮未实测 ⇒ 不给没测过的数字**；
> 缓存 0（关）= 陈旧命中会零错误返回旧结果、掩盖上游故障，与「失败必须显式报错」冲突；
> 合并开 = 只作用**在途**请求，**无陈旧代价**（上游请求 8 → 1、8/8 应答）；
> ③ **这是测量口径变更**：第 29 轮之前的 Gate 数字是「不重试 / 不限流 / 不合并」口径下测的；
> ④ **跨进程复测**（真实 8 进程 / 520 条 / 8 域 / 三档响应模式）确认新旧口径**热 p95、召回、字节逐档一致** ⇒ Gate 线不受影响；
>    取旧口径基线用的是评测器新增的显式开关 `--resilience off`（把五个开关钉死为关闭值）——
>    **不能靠「不传开关」拿旧基线**，那样基线会继承新默认值、对照变成同义反复；
>    实测：旧口径（`--resilience off`）总耗时 p50 192 / p95 **195ms**、纯查询平面 p50 188 / p95 191ms；
>    新口径（`--resilience default`）p50 189 / p95 **191ms**、纯平面 p50 185 / p95 185ms；
>    召回两边都是 **97.50%**、下行字节逐档相同（full 159.1KB / snippet 92.1KB / idscore 21.5KB）；
> ⑤ **取证工具保住对照能力**：`tools/resilience-bench.ts` 的「关闭基线」全部**显式钉死**
> （`OFF_BASELINE`），否则基线会继承新默认值、第 28 轮那批数字再也复现不出来；
> ⑥ 测试：新增 4 条「默认口径回归」（不传开关时分别验证 合并开 / 缓存关 / 限流开 / 五个默认值）；
> 回归 **123/123 全绿**（119 → 123）；`tsc --noEmit` 0 错误；
> **无协议格式变更**）
>
> 上一轮（第 28 轮 —— **客户端韧性开关「启用后」的实测**：
> 第 27 轮把韧性三件套写进了代码，但四个开关**默认全关** ⇒ 留下一个必答问题：**打开到底值不值？**
> ① 新增**仅供实测用**的故障注入开关 `RagNodeOptions.faultInjection`
> （`fail_all` / `fail_first_per_nonce` / `delay_all` / `reject_all`；**默认不注入、行为与改造前逐位一致**；
> 注入计数记 `metrics.faults_injected`，与客户端现象互相印证；**绝不可在生产里打开**）——
> 理由：「第一次失败、第二次成功」这类瞬时故障**没法自然涌现**（真实抖动不可控、不可重复），
> 没有确定性注入就只能给「理论上重试能救回」这种**不可复核**的结论；
> ② 新增 `tools/resilience-bench.ts`（产物 `evalset/resilience-bench.json`）：真实 libp2p+TCP + 真实 `s00` 语料，
> **每个配置一个全新客户端节点**（限流器/合并器/缓存挂在节点上，复用会把计数带过来），
> 每个场景先热身打热路由缓存（否则测的是发现延迟）；六组实测：
> **重试救回**：不重试成功 **0/5**，`maxRetries=1` 成功 **5/5**（`retries_total=5`，端到端 p50 409ms），
> `maxRetries=2` 仍是 **5/5** ⇒ **成功即停、不多试**；
> **重试成本**：恒超时下成功 0/3、0/3、0/3，p95 **957 → 1848 → 3056ms** ⇒ **每次尝试付满一个 timeout**；
> **显式拒答不重试**：`maxRetries=2` 时 `retries_total=0`、peer 状态 `{rejected:3}` ⇒ 口径成立；
> **每 peer 限流**：8 并发打同一个 peer，不限流 **0/8 全军覆没**（全超时），
> `maxConcurrentPerPeer=1` ⇒ **8/8 应答**、p95 1486 → **1506ms**（几乎不变）；
> **请求合并**：8 并发同语义查询，不合并上游打 **8** 个且 0/8 应答，合并后上游只打 **1** 个、**8/8 应答**；
> **结果缓存**：6 次顺序查询上游请求 **4** 次、缓存命中 **2** 次；
> **上游中途停掉后，TTL 内仍返回旧结果且零错误**（`unanswered=false`）⇒ **陈旧命中掩盖上游故障**，
> TTL 过期后才显式暴露（`errors=2`、`unanswered=true`）—— **这条代价必须写进 SLA**；
> ③ 根因量化：服务端是 **CPU 同步全表扫描**（`corpus.topK` 单线程，单次查询 p50 **187ms**），
> 同一 peer 上的并发查询在**服务端排队** ⇒ 不限流/不合并的并发扇出会 100% 超时，
> **限流与合并是把「全灭」变成「全活」，且 p95 几乎不变**；
> ④ 口径限制已显式标注：客户端与服务端**同进程** ⇒ 服务端 CPU 工作会推迟客户端定时器，
> 客户端侧延迟被**高估**，p95 **只能用于同口径下的相对比较**，不是端到端延迟基线；
> ⑤ 测试：新增 `packages/node/test/fault-injection.test.ts`（5 条）；
> 回归 **119/119 全绿**（114 → 119）；`tsc --noEmit` 0 错误；
> **开关默认值当时仍未擅自决定**（见 §5 第 15 条；**第 29 轮已定案**），**无协议格式变更**）
>
> 上一轮（第 27 轮 —— **客户端韧性三件套（重试 + 每 peer 限流 + 请求合并 / 结果缓存）**：
> ① 新增 `packages/node/src/resilience.ts`（纯逻辑 + **可注入时钟** ⇒ 不依赖 libp2p 即可单测）：
> `PeerLimiter`（每 peer 并发上限 + 最小请求间隔 + 等待队列上限；队列满 ⇒ **显式 `RateLimitError`**，不静默丢请求）、
> `RequestCoalescer`（同 key 并发共享同一在途 promise）、`ResultCache`（TTL 缓存，时钟可注入）、
> `runWithRetry`（指数退避 `base × 2^(n-1)`）、`isRetryableStatus`（**只对 `timeout`/`error` 重试；`rejected`（显式拒答）不重试**）；
> ② `client.ts` 接入：限流许可 → 单次查询 → 必要时重试；扇出处改 `Promise.all`；
> **重试不重复计入 `queries_sent`** ⇒ `ok+rejected+timeout+error == queries_sent` 不变量成立，重试次数单独记 `retries_total`；
> ③ 韧性状态挂在**节点**（`RagNode.resilience`）而非查询上 ⇒ 合并可跨查询共享在途请求、缓存可跨查询复用结果；
> ④ 缓存 / 合并的 key **覆盖全部语义项**（域、向量指纹、k、响应模式、超时、发现预算、fail-closed 开关、
> 嵌入指纹、全部韧性开关）⇒ 不同口径不互相污染；**只缓存成功结果**（`unanswered` 不入缓存），返回时 `structuredClone` 一份；
> ⑤ 指标新增 `retries_total` / `rate_limit_waits` / `requests_coalesced` / `result_cache_hits`；
> ⑥ CLI 暴露 `--max-retries` / `--retry-delay-ms` / `--max-concurrent-per-peer` / `--min-interval-per-peer-ms`；
> **结果缓存与请求合并只在库 API 暴露**（`query` 是一次性进程，这两个开关永远命中不了 ⇒ 不给假旋钮）；
> ⑦ **四个开关默认全部关闭** ⇒ 既有 Gate 数字不变（热 p95 200ms 仍是「无结果缓存」口径）；
> ⑧ 回归：**114/114 全绿**（99 → 114，新增 15 条）；`tsc --noEmit` 0 错误；
> CLI 端到端冒烟通过（真实 libp2p+TCP 双进程：candidates=1 / hits=5 / `queries_sent=1` / `content_verified=true`）；
> **无协议格式变更、无默认值变更**）
>
> 上一轮（第 26 轮 —— **冷发现 p95 首次实测**：
> ① CLI 新增 `query --hot-cache-ttl`（默认 5000ms，**传 0 = 冷口径**，让「冷」可被任何调用方复现）；
> ② 新增 `tools/cold-discovery.ts`（两个口径：`cold-start` 真冷启动 / `no-cache` 缓存未命中）；
> ③ 三组实测（真实 `s00` 语料 / 真实 libp2p+TCP / 每组 5 trial）：
> **默认配置（公告周期 30s / 发现预算 3s）5/5 零候选硬失败**，冷启动发现 p95 **3059ms**
> ⇒ **「冷 p95 < 3s」Gate 判定 FAIL**；公告周期 1s 时 p95 **1960ms PASS**；
> 预算给足（40s）p95 **40052ms**、5/5 拿到候选；
> ④ 机理已量化：**冷发现 ≈ 2 × 公告周期**（等首个公告 + 等静默窗口），
> DHT provider 平面更慢（发布周期 60s + 冷节点路由表空）⇒ 3s 预算内两条平面都拿不到候选；
> ⑤ **口径变更（显式标注）**：Gate 线「冷 p95 < 3s」**保留不变（不降标准）**，默认配置判定 FAIL；
> 两条可选修法（① 公告周期默认降到 1s ② 发现预算与公告周期对齐）
> **属运维默认与产品 Gate 口径，未擅自决定** ⇒ 见 §5 第 1 条；
> **无协议格式变更、无默认值变更**）
>
> 上一轮（第 25 轮 —— **删除项目级 skill 原件，只留仓库内一份手册**：
> 删除 `.minimax/skills/p2p-rag-peer/`（原件），手册只剩 `docs/skill/p2p-rag-peer/` 一份；
> 同步修正 README 双语 / `CONTRIBUTING.md` / `docs/experiments.md` / issue 模板里的全部指向；
> **副作用**：本项目不再被 MCode 自动装载 `p2p-rag-peer` skill，手册仍可按路径读；
> **无代码逻辑改动、无协议口径变更、无实测数字变更**）
>
> 上一轮（第 24 轮 —— **开源工程化收尾**：
> ① 新增 `tools/fetch-model.ts` 作为取嵌入模型的**唯一入口**（6 文件钉死 SHA256 + 镜像回退 + 实跑自检）；
> ② yanbao 路径参数化（新增 `tools/py-contract/paths.py`，CLI → 环境变量 → 仓库同级目录，**显式无效即报错不静默回退**），
> `docs/` 里的本机绝对路径全部洗掉；
> ③ 配 GitHub Actions CI（`tsc` + `npm test` + Python 契约 9/9，外加克隆公开 yanbao 仓的**实时差分** job）；
> ④ 补 `SECURITY.md` / `CONTRIBUTING.md` / `CODE_OF_CONDUCT.md` / issue 模板，**开启 Discussions**；
> ⑤ 版本号 0.0.1 → **0.1.0**，打 tag `v0.1.0` 并发 GitHub release；
> **无代码逻辑改动、无协议口径变更、无实测数字变更**）
>
> 上一轮（第 23 轮 —— **发布为 GitHub 公开库**：
> 新增 `LICENSE`（MIT）与 `NOTICE.md`（第三方出处声明），`libp2p-notes/` 三个上游拷贝文件补许可头；
> 公开前完成敏感信息审计（无密钥、无真实语料、无大文件入库）；仓库推送至 `openroc/libp2p-rag`（public）；
> **无代码逻辑改动、无协议口径变更、无实测数字变更**）
>
> 上一轮（第 22 轮 —— **README 改英文 + 保留中文版**：
> `README.md` 改为英文版，中文版另存为 `README.zh-CN.md`（两份内容一致，仅语言不同）；
> 英文版顶部加语言切换链接，文档索引表新增「语言」列；`docs/` 下其余文档保持中文不译；
> **无代码逻辑改动、无协议口径变更、无实测数字变更**）
>
> 上一轮（第 21 轮 —— **peer 侧接入手册搬进项目内可读位置**：
> 整包复制 `.minimax/skills/p2p-rag-peer/` → `docs/skill/p2p-rag-peer/`（原件保留，模型侧仍自动发现；
> 副本可独立运行，已实跑验证）；**无代码逻辑改动、无协议口径变更**）
>
> 上一轮（第 20 轮 —— **README 重构**：README 只保留「能做什么 / 怎么用」，
> 原 README 里混杂的「各轮进展与实测数字」「实验评测流程」「口径陷阱」分别搬进
> `docs/results.md`、`docs/experiments.md`、`docs/caveats.md`；**无代码逻辑改动、无协议口径变更**）
>
> 上一轮（第 19.1 轮）修正了**文档 bootstrap 占位符事故**：占位符照抄即失败，改用不带 peer id 的 multiaddr；并完成仓库首次 git 提交
> 上一轮（第 19 轮）落地了 `packages/node/src/cli.ts import`（records / docs 两种输入）+ `packages/node/src/import_corpus.ts`
> + 单测 10 条；用**真实第三方语料**（自带嵌入模型 / 原始文档）端到端实测了
> 「导入 → serve → 查询」全链路，并实测确认三条硬约束：**快照自洽（缺切块参数 ⇒ 拒绝启动）**、
> **embed_fp 一致才可跨 peer 检索**、**无向量语料显式拒答**；
> 同时在 peer 侧 Skill 增补 §9「第三方 peer 自带语料接入（一步一步）」与踩坑清单 G 段。
> **不改协议、不改任何既有核心口径**，只新增独立工具 + 文档）
>
> 第 18 轮原始记录：2026-12-30（第 18 轮 —— **peer 侧接入 Skill 文档**：把「Agent 如何作为 peer 接入这个 P2P RAG 网络」
> 固化成项目级 skill `.minimax/skills/p2p-rag-peer/`（SKILL.md + 协议参考 + 踩坑清单 + 真实语料查询向量脚本）；
> **本轮无代码逻辑改动、未改任何协议口径**，只做文档固化与一次脚本实跑验证）
>
> 第 17 轮原始记录：2026-12-30（第 17 轮 —— **整域被控**攻击面（同域 2/2 副本全恶意）下的投毒抵抗实测 +
> 评测器/报告工具「多恶意副本」支持；结论：**fail-closed 三条判据在「域内没有诚实副本可对照」时
> 全部退化为 fail-open**，`forge` 档数字与第 14 轮 fail-open 口径逐位相同）

---

## 0. 当前状态一句话

**Phase 0a/0b 全部完成；Phase 1 主线（可度量）完成、授权未做；Phase 2 已启动，P2-1 / P2-2 已完成。**
Gate 四项在 `idscore` 响应模式下有条件通过；**降级能力这一项已补测并 PASS**；
**投毒抵抗这一项在 `full` 模式 PASS，但降级响应模式下不成立**（第 16 轮实测）：
`snippet`/`idscore` 下 **内容级防线缺席**（客户端不做 `chunk_id` 重算），
`text` 档判据**不可判定**（报出的 0 条是假零），
`text-head` 变体实测**投毒真的能落地**（把恶意副本换成先到的那一份 ⇒ 36/5196 = 0.693%、
30 条查询拿到带篡改内容的摘要、**零检出零剔除**）⇒
**只有 `vector`/`forge` 档靠「副本内同分簇」这条物理判据在降级模式下仍然挡住（0.000% / PASS）**。
**第 17 轮把攻击面放大到「同一域 2/2 副本全恶意（整域被控）」后，这条结论被推翻**：
域内没有诚实副本可对照 ⇒ 跨副本分数冲突恒为 0、集合分歧恒为 0、
副本内同分簇被 `corroborated_by` 豁免成「合法重复向量」⇒
**三条 fail-closed 判据同时失效**，`forge` 档投毒项进入 top-10 达 **16.205%**、
召回 **−16.19pp**（**与第 14 轮 fail-open 口径逐位相同**）⇒
**fail-closed 在整域被控下退化为 fail-open**；`text-head`/`snippet` 档更是
「内容被替换但召回逐位不变（97.50%）、零标记零剔除」⇒ 召回类指标对内容篡改完全失明。
只有 `full` 模式的内容级校验仍能挡住（0 条落地），代价是召回 **−0.67pp**。
规模化仍**未测**；**冷发现 p95 已于第 26 轮实测 —— 默认配置（公告周期 30s / 发现预算 3s）
5/5 零候选硬失败、冷启动发现 p95 3059ms ⇒「冷 < 3s」Gate FAIL**（公告周期 1s 时 1960ms PASS），
机理 = 冷发现 ≈ 2 × 公告周期，详见 §4「第 26 轮」与设计文档 §7.3.2
（**该 Gate 已于第 26.5 轮转正：默认公告周期改为 1s ⇒ p95 2387ms PASS，见本节末段**）。
**第 27 轮补上「客户端韧性」这一层**（重试 / 每 peer 限流 / 请求合并 / 结果缓存），
实现见 `packages/node/src/resilience.ts` 与 §4「第 27 轮」：
**第 27 轮当时四个开关默认全部关闭 ⇒ 既有 Gate 数字与口径不变**（**该口径已于第 29 轮变更**，见本节末段）；
重试只对 `timeout`/`error` 生效（`rejected` 是显式拒答 ⇒ 重试只会放大负载）；
限流队列满 ⇒ 显式 `RateLimitError` 计入该 peer 的 `error`（**不静默丢请求**，否则会制造「无人应答」的错误结论）；
缓存 / 合并的 key 覆盖全部语义项 ⇒ 不同口径不互相污染；
`queries_sent` 不因重试而重复计数 ⇒ `ok+rejected+timeout+error == queries_sent` 不变量成立；
**开关默认值属运维默认，未擅自决定** ⇒ 见 §5 第 15 条（**第 29 轮已由用户拍板定案**）。
**第 28 轮把「打开到底值不值」量化了**（真实 libp2p+TCP + 真实 `s00` 语料，六个场景，见 §4「第 28 轮」与设计文档 §7.3.3）：
重试能把「同一 nonce 首次失败」从 **0/5 救到 5/5**，恒超时下重试**只放大成本**（p95 957→1848→3056ms），
显式拒答**确实不重试**；
**在「服务端 CPU 同步全表扫描」这个真实约束下，不限流 / 不合并的并发扇出会 100% 超时失败
（8 并发 ⇒ 0/8 应答），开 `maxConcurrentPerPeer=1` 或 `coalesce=true` ⇒ 8/8 应答且 p95 几乎不变**
（限流 1486→1506ms；合并把上游请求 8 → 1）；
结果缓存的**陈旧命中会零错误地掩盖上游故障**（TTL 内返回旧结果、`unanswered=false`）⇒ **这条代价必须写进 SLA**。
**开关默认值仍未擅自决定**（见 §5 第 15 条；**第 29 轮已定案，见下段**）。
**第 29 轮把「推荐默认值」落了地**（用户拍板「定韧性开关推荐默认值」，见 §4「第 29 轮」与设计文档 §7.3.4）：
默认值**写进代码**（`packages/node/src/resilience.ts` 五个常量）——
`maxRetries=1` / `maxConcurrentPerPeer=1` / `minIntervalPerPeerMs=0` / `resultCacheTtlMs=0` / `coalesce=true`，
每个数字都对应第 28 轮实测（重试 1 = 救回拐点；并发上限 1 = 0/8 ⇒ 8/8；间隔 0 = 并发上限已串行化且**未实测故不给数字**；
缓存关 = 陈旧命中掩盖故障；合并开 = 只作用在途请求、**无陈旧代价**）。
**这是测量口径变更**（第 29 轮之前的 Gate 数字都是「不重试 / 不限流 / 不合并」口径下测的）⇒
**跨进程复测**（真实 8 进程 / 520 条 / 8 域 / 三档响应模式，**同一份新代码**、只差这五个开关）确认新旧口径
**热 p95（195 → 191ms）、召回（两边都 97.50%）、下行字节（full 159.1KB / snippet 92.1KB / idscore 21.5KB）逐档一致**
⇒ **既有 Gate 线不受影响**；旧口径基线靠评测器新增的显式开关 `--resilience off` 钉死（**不能靠「不传开关」拿旧基线**，
那样基线会继承新默认值 ⇒ 对照变成同义反复）；取证工具 `tools/resilience-bench.ts` 的「关闭基线」全部**显式钉死**（`OFF_BASELINE`），
保住第 28 轮那批数字的对照能力；回归 **123/123**（119 → 123）；**无协议格式变更**。
**第 26.5 轮把冷发现修法落了地**（用户拍板「① 公告周期默认降到 1s（冷 Gate 转 PASS）」，
见 §4「第 26.5 轮」与设计文档 §7.3.5）：
默认公告周期 **30s → 1s**，**写进代码**（`packages/node/src/advert.ts` 的
`DEFAULT_NODE_ANNOUNCE_INTERVAL_MS = 1_000`，`node.ts` 与 `cli.ts` 的 `serve --announce-interval`
统一引用同一常量 ⇒ 库 API 与 CLI 同一套默认）；
**协议层兜底值另立且刻意保持 30s**（`LEGACY_ANNOUNCE_INTERVAL_FALLBACK_MS`）——
老公告缺字段 / 字段非法时的回落值决定客户端等待窗口，**必须保守取大**（取小 ⇒ 早退 ⇒ 漏持有者），
**这两个默认值不同是有意的，不是漏改**；**无协议格式变更**（advert `v:1` 与字段集合不变，
老节点仍发 30000、客户端按观察值推导窗口 ⇒ 混跑自洽）。
**同代码复测**（真实 `s00` 语料 / 真实 libp2p+TCP / 每组 5 trial / 预算 3s）：
基线（显式 30s）冷启动发现 p50 3019 / p95 **3044**ms、**settled 0/5、5/5 零候选硬失败** ⇒ **FAIL**；
新默认（代码默认 1s，observed 5/5 = 1000）p50 1824 / p95 **2387**ms、**settled 5/5、5/5 拿到候选并应答** ⇒ **PASS**；
`no-cache` 口径 p95 **3027 → 1851ms**。
取证口径防同义反复：`tools/cold-discovery.ts` 新增 `--announce-mode explicit|code-default`，
`code-default` **不传** `--announce-interval`、让 serve 继承代码默认值，两次运行**同一份新代码**、**串行**。
**代价实测**（把「×30」量化）：观察者节点 65s 窗口统计 ⇒ 30s 周期 **1.8 条/分钟、740 B/分钟/节点**；
1s 周期 **59.1 条/分钟、23,627 B/分钟/节点**（单条 ~400B）⇒ 条数 **32.8×**、字节 **31.9×**，
折合 **≈1.0GB/月/节点**（不含 gossipsub 信封与 mesh 转发放大）。
**对既有 Gate 数字无影响**：`tools/eval-p2p.ts` 的 serve 本就显式用 1000ms ⇒ 热路径口径未变。
回归 **126/126**（123 → 126）；新增 `packages/node/test/announce-default.test.ts` 三条
（常量 / 库默认 / **CLI 默认真起 `serve` 子进程读它自己打印的「公告周期=1000ms」**）。
**第 18 轮把「Agent 如何作为 peer 接入本网络」固化成项目级 skill
`.minimax/skills/p2p-rag-peer/`**（操作手册 + 协议参考 + 踩坑清单 + 真实语料查询向量脚本），
**无代码逻辑改动、无协议口径变更**。
**第 19 轮补齐「外部 peer 如何用自己的 RAG 语料开一个 serve」这条链路**：
仓库原先只有 `export_corpus.py`（只吃 yanbao 的 SQLite）与 `gen-corpus`（合成语料），
第三方 peer **没有任何受支持的路径**把自有语料变成合规快照 ⇒ 新增
`packages/node/src/cli.ts import`（records / docs 两种输入）+ `packages/node/src/import_corpus.ts`
（重算 `chunk_id`、推导 `embed_fp`/`chunker_fp`、向量 L2 归一化、写盘后按服务端路径自检）
+ 单测 10 条；用**真实第三方语料**（自家嵌入模型 records / 原始文档 docs）端到端跑通
「导入 → serve → 查询」，并实测确认三条硬约束：**快照自洽（缺切块参数 ⇒ 拒绝启动）**、
**`embed_fp` 一致才可跨 peer 检索（且客户端挂异指纹本地语料会直接丢弃对方公告，`--embed-fp` 绕不过）**、
**无向量语料显式拒答（不静默返回空命中）**。
P2-2（副本拓扑 + 杀副本 + 降级召回 + 投毒抵抗 + fail-closed 改造）**已完成**：
16 个 `serve` 进程 × 520 条查询 × 三档攻击全量实跑，
投毒项进入 top-10 比例 = **0.000% / 0.000% / 0.000%**（text / vector / forge，`full` 模式），
三档召回 97.40% / 97.38% / 97.50%（相对干净基线 Δ = −0.10pp / −0.12pp / 0.00pp），
**投毒抵抗 Gate 判定 PASS**（上一轮 fail-open 口径为 0.000% / 3.888% / 16.205%，Gate FAIL）。
**第 30 轮把代码结构拆成了六层**（用户要求「详细梳理代码的逻辑关系，然后做分层解耦优化」，
见 §4「第 30 轮」与设计文档 §4.6）：改动前 `packages/node` 只有两个大文件，
且 **`client.ts` 直接 import `node.ts`** ⇒ **消费者（客户端）依赖了被消费者（服务端）的实现**；
现在拆成 **L6 编排（`client.ts`）/ L5 适配（`node.ts`、`transport.ts`、`discovery.ts`、
`search-service.ts`、`dht.ts`）/ L4 端口（`ports.ts`、`libp2p-types.ts`）/
L3 策略（`failclosed.ts`、`resilience.ts`）/ L2 协议（`protocol.ts`、`advert.ts`、`merkle.ts`）/
L1 观测（`metrics.ts`、`replica.ts`）/ L0 纯函数核（`packages/core`）**，
依赖方向严格单向向下、**全仓内部依赖无环**；
**不引入任何第三方 DI 容器**（端口 = TS `interface`，DI = 构造函数普通参数）。
**本轮是纯结构重构**：协议字段、默认值、测试断言一律不动 ——
`tsc --noEmit` 0 错误、`npm test` **126/126 全绿**（无新增/修改断言），
冷发现复测与第 26.5 轮基线**逐档一致**（Gate PASS 2387 → 2229ms，settled 5/5 → 5/5）。
**capability token / T6 撤销窗口 / 信誉分进协议字段这三条口径仍未决，本轮刻意不碰**。
**第 31 轮把 core 的引用收敛到唯一一处**：新增 `packages/node/src/core.ts` 门面，
`packages/node`（6 个 src + 9 个测试）与 `tools/`（12 个脚本）共 **43 条 import 语句（27 个文件）**
`../../core/src/*` 直连全部改走门面 ⇒ **全仓只剩这一处知道 core 的文件布局**。
**为什么不用包名解析**（实测依据）：Node v24.23.0 拒绝剥离 `node_modules` 下的 `.ts`
（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），而本仓不打包 ⇒ 保持相对路径、收敛到一处。
`protocol.ts` 的混装（D5）经评估**明确不拆**（没有消费者只需要子集，拆分是纯 churn）。
`tsc --noEmit` 0 错误、`npm test` **126/126 全绿**、import 图断言 **6 条全绿**、
冷发现复测 Gate **PASS 2239ms**（逐档同形）。

**第 32 轮补跑了设计文档 §5.4.7.5「仍未测」清单里的前三项**（用户拍板「先做第 1 项：补跑缺失的投毒实验」，
见 §4「第 32 轮」与设计文档 §5.4.8）：
① **跨域各 1 份恶意副本**（**8/16 持有者被攻陷，每域仍有 1 份诚实副本** ⇒ 非整域被控）：
`forge` **0.000%**（召回 97.50%、Δ 0.00pp）、`vector` **0.019%**（唯一 1 条中招**已被标记**；
召回 **95.92%**、Δ **−1.58pp**）、`text`/`text-head` 的 `full` **0.000%**（召回 96.48%、Δ −1.02pp）；
而 `text-head`/`snippet` **114/5196 = 2.194%**（目标查询口径 30.000%）、**68 条中招、零检出零剔除 ⇒ 该档 Gate FAIL**；
`text`/`snippet` 与 `text-head`/`idscore` **不可判定**（`text`/`snippet` 实测仍有 7 条落地 ⇒ 「不可判定 ≠ 安全」）。
⇒ **新攻击面下 fail-closed 的物理判据仍站得住**（`forge`/`vector`）；
**唯一受控的攻击面结论是召回代价放大**：`vector` 相对 gt 的**缺失条目** **34（干净基线）→ 40（单域 1/16）→ 141（多域 8/16）**，
召回 97.50% → 97.38% → 95.92%（Δ −0.12pp → −1.58pp）；**「不在 1600 投毒 id 集合内」的条目三档恒为 18**（唯一对恒 17），
且**单域相对基线多出的 6 条全落 s00 投毒 id（基线 0 条）、用「仅 s00」集合筛多域还是同一组 6 条** ⇒
**s00 贡献不变、多域新增的 +101 条全来自 s01–s07（集合外 0 条）**；
**基数小 ⇒ 只作方向证据、不作精确倍率**（原「13×」已撤，见 §4「第 32 轮」⑤）。
**落地条数则未证明是攻击面效应**（36 条来自第 16 轮「恶意副本排第 0 份」的另一配置、114 条来自本轮多域，两个变量同时变），
同语料同配置的单域复跑两次各 0 条 ⇒ **落地面是应答顺序的抽样值，本轮无受控证据说明它与被攻陷域数的关系**。
**注意：这是新攻击面，与历史三档数字不可直接比较**。
② **回执签名抗投毒**：12 格**命中级验签 0 失败、0 无法验签**（通过 119616–119913 条）⇒ **签名链路没被攻破**；
但 `hitsDigest` **只覆盖 `chunk_id:score` 摘要**（`packages/node/src/protocol.ts:209-214`）⇒
**对「改原文」类投毒零内容级保护力**（`text` 族在 `full` 下靠**客户端重算 `chunk_id`** 挡住，不是靠回执）。
③ **信誉分降权**：**仓内不存在持有者级信誉分机制**；最接近的是 `packages/node/src/failclosed.ts` 的
**命中级可归因重打分**（`RescoredHit`，**命中级不是持有者级**、不跨查询累积；本轮 `vector` 档降权 166 条）⇒
**实现持有者信誉分＝协议口径变更，需授权，本轮如实报「机制未实现」，不临时造信誉分**。
**本轮只改 `tools/` 两个脚本**（`packages/node/src` 与 `packages/core/src` 一行未改）、
评测器 `format_version` v9 → **v10**、报告工具 v2 → **v3**；回归 **126/126**；
**单域对照跑出与历史基线逐位相同**的数字 ⇒ 多域改造没改坏旧口径。

---

## 1. 阶段进度表

| 阶段 / 模块 | 状态 | 证据 | 备注 |
|---|---|---|---|
| Phase 0a 本地基线与契约 | ✅ 完成 | `fixtures/test-vectors.json`(21) / `chunk-parity.json`(5) / `chunk-fuzz.json`(100 随机差分)；快照 592,354 段逐条 `chunk_id` 重算全对 | Python 9/9 + TS core 26/26 |
| Phase 0b 双节点闭环 | ✅ 完成 | e2e 11/11 + `tools/two-process-check.ts` 跨进程取证通过 | 2 serve + 1 query，独立 PID/PeerID、真实 TCP |
| P1 域→peer 路由与扇出 | ✅ 完成 | `client.ts` 路由缓存 + 并行扇出 | 缓存过期后台刷新、不阻塞查询 |
| P1 指标埋点 | ✅ 完成 | `packages/node/src/metrics.ts` | 百分位最近秩；无样本返回 `null` 不返回 0 |
| P1 评测集与 ground truth | ✅ 完成 | `evalset/evalset.json`（520 条 / 8 域） | 查询向量与 ground truth 共用同一份 TS 向量 |
| P1 嵌入定案 | ✅ 完成 | `packages/node/src/embed.ts` | fp32 ONNX + CLS + L2 + **必须先小写化** |
| P1 响应协议三档（full/snippet/idscore） | ✅ 完成 | `packages/node/test/response-mode.test.ts`（5 条） | 缺省 `full` 向后兼容；非法值显式拒答 |
| P1 Gate 三项 | ✅ 有条件通过 | `evalset/result.json`（9 轮 sweep） | 召回降 2.50%、热 p95 200ms、字节 `idscore` 全档达标 |
| P1 capability token（授权） | ❌ 未做 | — | 设计 §5.3 仍是纸面设计 |
| **P1 冷发现 p95 实测** | ✅ **已测，默认配置 FAIL → 第 26.5 轮修复后 PASS** | `tools/cold-discovery.ts` + `evalset/cold-{smoke,default,announce30s-wait40s}.json` + `evalset/cold-r26-5-{baseline-announce30s,code-default}.json` + 设计文档 §7.3.2 / §7.3.5 | 默认配置（公告 30s / 预算 3s）**5/5 零候选硬失败**、发现 p95 **3059ms** ⇒ 「冷 < 3s」**FAIL**；**第 26.5 轮把默认公告周期改为 1s 后**：冷启动 p95 **2387ms**（settled 5/5、5/5 应答）⇒ **PASS**；机理 = **冷发现 ≈ 2 × 公告周期**；**默认公告周期属运维默认变更**（写进代码），协议兜底值保持 30s 不变 |
| **P1 客户端韧性三件套（重试 / 每 peer 限流 / 请求合并 + 结果缓存）** | ✅ 完成 | `packages/node/src/resilience.ts` + `packages/node/test/resilience.test.ts`（15 条：10 单测 + 5 双节点集成） | 重试只对 `timeout`/`error` 生效（`rejected` 不重试）；限流队列满 ⇒ 显式 `RateLimitError`（计入该 peer 的 `error`）；缓存 / 合并 key 覆盖全部语义项；只缓存成功结果；**第 27 轮当时四个开关默认全部关闭 ⇒ 口径不变（该默认值口径已于第 29 轮变更，见下行）**；**无协议格式变更** |
| **P1 客户端韧性开关「启用后」的实测（第 28 轮）** | ✅ 完成 | `tools/resilience-bench.ts` + `evalset/resilience-bench.json` + 设计文档 §7.3.3 | 真实 libp2p+TCP + 真实 `s00` 语料（78,476 chunk × 512 维，`embed_fp=7185f2b7763eacd3`）六场景：重试把「首次失败」从 0/5 救到 5/5（`maxRetries=1`）；恒超时下重试只放大成本（p95 957→1848→3056ms）；显式拒答**不重试**（`retries_total=0`）；不限流 **0/8 应答** ⇒ 限流 **8/8**（p95 1486→1506ms）；合并把上游请求 8 → 1（8/8 应答）；缓存陈旧命中**零错误**掩盖上游故障 ⇒ **代价须写进 SLA**；根因 = 服务端 CPU 同步全表扫描排队（**不是网络问题**）；**无协议格式变更、无默认值变更**（开关默认仍全关） |
| **P1 韧性开关「推荐默认值」定案 + 跨进程口径回归（第 29 轮）** | ✅ 完成 | `packages/node/src/resilience.ts`（5 个 `DEFAULT_*` 常量）+ `packages/node/test/resilience.test.ts`（新增 4 条默认口径回归）+ `tools/eval-p2p.ts`（新增 `--resilience off\|default`）+ `evalset/result-r29-resilience-{off,default}.json` + 设计文档 §7.3.4 | 默认值**写进代码**：`maxRetries=1` / `maxConcurrentPerPeer=1` / `minIntervalPerPeerMs=0` / `resultCacheTtlMs=0` / `coalesce=true`，每个数字都对应第 28 轮实测（重试 1 = 救回拐点；并发上限 1 = 0/8 ⇒ 8/8；间隔 0 = 并发上限已串行化且**未实测故不给数字**；缓存关 = 陈旧命中掩盖故障；合并开 = 只作用在途请求、**无陈旧代价**）。**这是测量口径变更** ⇒ 跨进程复测（真实 8 进程 / 520 条 / 8 域 / 三档响应模式，**同一份新代码**、只差这五个开关）确认新旧口径**热 p95 195→191ms、召回两边 97.50%、下行字节 full 159.1KB / snippet 92.1KB / idscore 21.5KB 逐档一致** ⇒ **既有 Gate 线不受影响**；旧口径基线靠 `--resilience off` 显式钉死（**不能靠「不传开关」拿旧基线**）；`tools/resilience-bench.ts` 的关闭基线全部显式钉死（`OFF_BASELINE`）保住对照能力；回归 **123/123**（119 → 123）；**无协议格式变更** |
| **P1 默认公告周期 30s → 1s（第 26.5 轮）** | ✅ 完成 | `packages/node/src/advert.ts`（`DEFAULT_NODE_ANNOUNCE_INTERVAL_MS=1_000` + `LEGACY_ANNOUNCE_INTERVAL_FALLBACK_MS=30_000`）+ `packages/node/src/node.ts` + `packages/node/src/cli.ts` + `packages/node/test/announce-default.test.ts`（3 条）+ `tools/cold-discovery.ts`（`--announce-mode`）+ 设计文档 §7.3.5 | 默认公告周期**写进代码**（库 API 与 CLI 同一常量）；**协议层兜底值另立且保持 30s**（老公告回落值决定等待窗口，必须保守取大）；**无协议格式变更**；冷启动 p95 **3044ms（FAIL）→ 2387ms（PASS）**（settled 0/5 → 5/5、零候选硬失败 → 5/5 应答）；代价实测 **740 B → 23.6KB 每分钟每节点**（≈1.0GB/月/节点，不含 mesh 转发放大）；回归 **126/126** |
| **代码分层解耦（第 30 轮）** | ✅ 完成 | `packages/node/src/{ports,libp2p-types,client-types,transport,discovery,dht,search-service,failclosed}.ts`（新增 8 个）+ `{client,node,replica,metrics}.ts`（改写）+ 设计文档 §4.6 | **依赖倒置**：`client.ts` 不再 import `node.ts`，只认 `ports.ts` 的 `ClientContext`（`RagNode` 结构上满足 ⇒ 调用方零改动）；**六层单向依赖、全仓无环**；`failclosed.ts` 从 `replica.ts` 分离（观测 vs 策略）；`search-service.ts` 承接服务端业务规则（签名用 `signDigest` 回调注入）；**不引入任何第三方 DI 容器**；**纯结构重构**（协议/默认值/测试断言全不动）；`tsc` 0 错误、回归 **126/126**、冷发现逐档一致（PASS 2387→2229ms） |
| **core 门面收口（第 31 轮）** | ✅ 完成 | `packages/node/src/core.ts`（新增 1 个）+ 43 条 import 改写（27 个文件）+ 设计文档 §4.7 | **D6 闭合：全仓只剩一处知道 core 的文件布局** —— `packages/node`（6 个 src + 9 个测试）与 `tools/`（12 个脚本）全部改走门面；**不用包名解析**（实测 Node v24.23.0 拒绝剥离 `node_modules` 下的 `.ts`：`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`，且本仓「不打包」）；**D5（`protocol.ts` 混装）明确不拆**（没有消费者只需要子集，拆分是纯 churn）；`tsc` 0 错误、回归 **126/126**、import 图断言 **6 条全绿**、冷发现逐档一致（PASS 2229→2239ms） |
| P1 超时/降级/重试 | ✅ 完成（降级部分） | `client.ts` `degraded` 字段 + 评测器 `unreachable_domains` | 降级**召回损失**已于 P2-2 实测（Gate PASS） |
| **P2-1 复制 R≥2 + 跨副本交叉比对** | ✅ 完成 | `packages/node/src/replica.ts` + `test/replica.test.ts`（8 条）+ `tools/replica-demo.ts`（真实语料实跑） | 副本组标识 / 分数冲突 / 集合分歧 / 降级标记；真实 s00 分片 78,476 chunk × R=2 验证通过 |
| P2-1 复制语料工具 | ✅ 完成 | `tools/replicate-corpus.ts` | link/copy 两种模式，chunk_id 不变；已产出 `corpus/shards-r2/{r0,r1}/{s00,s01}`（硬链接，零拷贝） |
| **P2-2 降级召回实测（基线 −10%）** | ✅ 完成 | `evalset/result-r2-*.json` + `evalset/degrade-report.json` + 设计文档 §5.4.3 | 四档全量（520 条 × 16 serve 进程）；Gate 场景（杀一份）三口径 Δ = 0.00pp → **PASS**；整域杀光 −13.62pp 作 floor 参考 |
| P2-2 评测器副本拓扑 + 杀副本 | ✅ 完成 | `tools/eval-p2p.ts`（`--replicas` / `--kill-plan` / `--kill-shard`，format_version v3） | kill-plan：`none` / `one-per-shard` / `all-of-one-shard` |
| P2-2 降级三分语义（降级 / 不可达 / 正常） | ✅ 完成 | 客户端 + 评测器 `degraded_domains` / `unreachable_domains` **两个独立计数器** | 「候选存在但全员失联」= 硬失败（error），不再与「部分应答」混在一起 |
| P2-2 三口径共享模块 | ✅ 完成 | `packages/core/src/recall.ts` + `test/recall.test.ts`（5 条）+ `tools/degrade-report.ts` | `analyze-recall` / `degrade-report` 复用同一套纯函数；汇总工具支持 `gate`/`floor` 场景角色 |
| P2-2 修 gossipsub IP 共址惩罚坑 | ✅ 完成 | `packages/node/src/node.ts`（`ipColocationPenalty`，默认 `off`）+ CLI `--ip-colocation-penalty` | 同机 16 副本会被库默认罚成负分踢出 mesh（收不到任何公告）；详见设计 §5.6 |
| P2-2 恶意语料生成器（三档攻击） | ✅ 完成 | `tools/tamper-corpus.ts` | `text`（改原文）/ `vector`（改向量）/ `forge`（只追加自洽伪造）；定向投毒 20 条目标查询 × 10 chunk；产出 `poison.json` |
| P2-2 评测器恶意副本接线 | ✅ 完成 | `tools/eval-p2p.ts`（`--malicious-dir` / `--malicious-shard` / `--malicious-replica`，format_version v4） | 每查询 `poison_top_hits` / `poison_flagged` / `poison_flags`；「进 top-10」按攻击模式分别判 |
| P2-2 跳过语料入库自检开关 | ✅ 完成 | `packages/node/src/node.ts`（`allowInconsistentCorpus`，默认 false）+ CLI `serve --allow-inconsistent-corpus` | **只为恶意副本开**（模拟不做自检的攻击者）；**生产环境绝不可开** |
| P2-2 投毒汇总报告 | ✅ 完成 | `tools/poison-report.ts` → `evalset/poison-report.json` | 三档并排 + Gate 判定（比例阈值 + 被标记覆盖率） |
| P2-2 投毒抵抗实测（<1%） | ✅ 完成（fail-open 口径 **FAIL** → fail-closed 口径 **PASS**） | `evalset/result-poison-{text,vector,forge}.json` + `evalset/poison-report.json` + 设计文档 §5.4.4 / §5.4.5 | fail-open 口径：0.000% / **3.888%** / **16.205%**（FAIL）；**fail-closed 口径：0.000% / 0.000% / 0.000%（PASS）** |
| **P2-2 fail-closed 改造（检出即剔除）** | ✅ 完成 | `packages/node/src/replica.ts`（`selectFailClosed` 三条剔除依据）+ `test/fail-closed.test.ts`（14 条）+ 设计文档 §5.4.5 | 剔除依据 = ①跨副本分数冲突（可归因→降权 / 不可归因→整条剔除）②单副本独有 + 自我匹配 ③**副本内同分簇（duplicate_vector）**；干净基线**零误伤**（召回与改造前逐位一致 97.50%） |
| **P2-2 投毒抵抗实测（降级响应模式）** | ⚠️ **部分成立**（`vector`/`forge` 成立，`text` 族不成立） | `evalset/result-poison-{text,text-head,vector,forge}-{snippet,idscore}.json` + `evalset/poison-report-{snippet,idscore}.json` + 设计文档 §5.4.6 | `snippet`/`idscore` 下客户端**不做 `chunk_id` 重算** ⇒ 内容级防线缺席；`text` 档（标记在文末）**不可判定**；`text-head` 档（标记在文首）实测**投毒能落地**（恶意副本先到时 36/5196 = 0.693%、30 条查询中招、零检出） |
| **P2-2 评测「可判定性」口径** | ✅ 完成 | `tools/eval-p2p.ts`（`format_version` v7→v8，`poison.detectable` / `detectable_reason`）+ `tools/poison-report.ts`（三态判定 PASS / FAIL / UNDETECTABLE） | 「看不见」≠「0」：判据不可判定的档位**不参与 Gate 判定**，总判定不得为 PASS，工具退出码非 0 |
| **P2-2 `text-head` 投毒变体** | ✅ 完成 | `tools/tamper-corpus.ts`（`--mode text-head`，篡改标记**前置在原文开头**，`poison.json` v2 增 `marker_position`） | 用来测「`snippet` 只回开头 ⇒ 摘要里就带着篡改内容」这条路径；与 `text`（标记在文末）**不是同一件事**，两档数字不可互相替代 |
| **P2-2 评测器多恶意副本支持** | ✅ 完成 | `tools/eval-p2p.ts`（`--malicious-replica` 改逗号列表如 `0,1`；`format_version` v8→**v9**；`config.malicious_replicas` + `poison.malicious_replicas` + `poison.whole_domain_compromised`） | 向后兼容：旧的单值用法不变，`config.malicious_replica` 保留第一份；**副本数 == 恶意副本数时启动日志显式警告「整域被控」** |
| **P2-2 报告工具多恶意副本支持** | ✅ 完成 | `tools/poison-report.ts`（`format_version` v1→**v2**；`PoisonSummary` 增 `malicious_replicas` / `whole_domain_compromised`；逐档明细打印被攻陷副本号 + 「整域被控」场景口径说明段） | 报告新增 `format_version_note`；整域被控时把「跨副本比对必然失效」「只剩单 peer 物理判据」「诚实副本消失 ⇒ 零落地≠安全」三句写进报告 |
| **P2-2 投毒抵抗实测（整域被控）** | ❌ **不成立**（`snippet`/`idscore`） | `evalset/result-poison-{text-head,text-head-idscore,vector,forge}-*-alldomain.json` + `evalset/poison-report-alldomain-{snippet,full}.json` + 设计文档 §5.4.7 | 同域 **2/2 副本全恶意**：三条 fail-closed 判据同时退化 ⇒ `vector` 15.878% / `forge` 16.205%（**与第 14 轮 fail-open 口径逐位相同**）、召回 −15.73pp / −16.19pp；`text-head`/`snippet` 36 条落地但召回逐位不变（97.50%）；`full` 档靠内容级校验挡住（0 条落地，召回 −0.67pp） |
| **P2-2 评测器多域投毒支持（第 32 轮）** | ✅ 完成 | `tools/eval-p2p.ts`（`--malicious-shard` 支持逗号分隔多值与 `all`；`format_version` v9→**v10**；`config.malicious_shards` / `malicious_domain_count` / `malicious_holder_count`；`poison.shards[]` 逐分片明细） | 每个分片各读自己的 `poison.json`（**各分片攻击模式与篡改标记位置必须一致，否则直接报错**）；**全局口径 = 各分片之和且有自检**（不一致直接抛错）；每查询新增**回执验签状态**与**降权条数**（取证用）；**v9 全部字段保留，读取方式不变** |
| **P2-2 报告工具多域投毒支持（第 32 轮）** | ✅ 完成 | `tools/poison-report.ts`（`format_version` v2→**v3**；`PoisonSummary` 增 `malicious_shards` / `shards[]` / `receipt_*` / `rescored_hits`） | 新增**攻击面口径行**（域数 / 被攻陷持有者数 / **「与历史档位攻击面不同、数字不可直接比较」**提醒）、**逐分片明细表**、**回执验签行**（写明「回执只覆盖命中集合摘要 chunk_id+score，**不覆盖原文**」）、**降权行**（写明「命中级、不是持有者级；仓内没有独立的持有者信誉分机制」） |
| **P2-2 投毒抵抗实测（**跨域各 1 份恶意副本**：8/16 持有者被攻陷，第 32 轮）** | ⚠️ **物理判据成立、降级模式仍不成立** | `evalset/result-poison-x-{forge,vector,text,text-head}-{full,snippet,idscore}.json`（12 格）+ `evalset/poison-report-x-{full,snippet,idscore}.json` + 设计文档 §5.4.8 | **新攻击面（与历史三档不可直接比较）**：`forge` 三格 **0.000%**（召回 97.50%、Δ 0.00pp）；`vector` 三格 **0.019%**（1 条中招**已被标记**，召回 95.92%、**Δ −1.58pp**）；`text`/`text-head` 的 `full` **0.000%**（召回 96.48%、Δ −1.02pp）；**`text-head`/`snippet` 114/5196 = 2.194%**（目标口径 30.000%）、68 条中招、**零检出零剔除 ⇒ FAIL**；`text`/`snippet` 与 `text-head`/`idscore` **不可判定**（`text`/`snippet` 实测仍有 7 条落地） |
| **回执签名抗投毒（第 32 轮）** | ⚠️ **链路完好，但语义上不覆盖内容** | `packages/node/src/protocol.ts:209-214`（`hitsDigest` = sha256 over `chunk_id:score.toFixed(6)`）+ 12 格命中级验签计数 | 12 格**验签 0 失败 / 0 无法验签**（通过 119616–119913 条）⇒ **签名链路本身没被攻破**；但**只覆盖命中集合摘要，不覆盖原文** ⇒ 对「改原文」类投毒**零内容级保护力**（`text` 族在 `full` 下靠**客户端重算 `chunk_id`** 挡住，不是靠回执）；「让签名覆盖原文」属**协议口径变更，未授权** |
| **信誉分降权（第 32 轮）** | ❌ **机制不存在**（如实报，未临时造） | 全仓 grep `reputation`/`信誉`/`trust_score` **无命中**；最接近的是 `packages/node/src/failclosed.ts:102-119` 的 `RescoredHit`（**命中级可归因重打分**） | **仓内没有持有者级信誉分机制**：现有重打分**降的是那条命中的分数**、**命中级不是持有者级**、不跨查询累积（本轮 `vector` 档降权 166 条，其余档 0 条）；**实现持有者信誉分＝协议口径变更（需授权）**，本轮不实现 |
| P2-3 跨 NAT（relay v2 / DCUtR / WebRTC） | ❌ 未做 | — | 本机回环，无 NAT 场景 |
| P2-3 Tier1 隐私层 | ❌ 未做 | — | 设计里的 0.85 召回占位仍是占位，需实测曲线替换 |
| P2-3 审计日志 | ❌ 未做 | — | 回执签名已覆盖命中集合，审计流水未落 |
| P2-4 ≥50 节点规模化 | ❌ 未做 | — | 本轮仍为 8 节点同机回环 |
| Phase 3 计量结算 / 私有子网 / MCP 封装 | ❌ 未做 | — | — |
| §7.5 商业可行性 | ❌ 未做 | — | 谁付钱 / 为什么不用中心 API / 谁做治理 |
| **peer 侧接入 Skill 文档** | ✅ 完成 | `docs/skill/p2p-rag-peer/`（SKILL.md + references/protocol.md + references/troubleshooting.md + scripts/embed-query.ts） | 面向「Agent 如何作为 peer 接入本网络」的操作手册；原项目级 skill 原件 `.minimax/skills/p2p-rag-peer/` 已于第 25 轮删除，**仓库内只剩这一份**；**无代码逻辑改动、无协议口径变更** |
| **第三方 peer 自带语料接入（通用导入路径）** | ✅ 完成 | `packages/node/src/import_corpus.ts` + `packages/node/src/cli.ts import` + `packages/node/test/import_corpus.test.ts`（10 条）+ `docs/skill/p2p-rag-peer/SKILL.md` §9 | records（自带向量/自家模型）与 docs（原始文档 + 本地模型）两种输入；`chunk_id`/`embed_fp`/`chunker_fp` 一律重算推导，写盘后按服务端路径自检；**不改协议、不改既有核心口径** |
| **README 重构 + 文档分层** | ✅ 完成 | `README.md`（1002 行 → 245 行，只讲功能与用法）+ `docs/results.md` / `docs/caveats.md` / `docs/experiments.md`（新建）| 进展与实测数字、实验评测流程、口径陷阱三类内容全部移出 README；**无代码逻辑改动、无协议口径变更、无实测数字变更** |
| **peer 侧接入手册的项目内副本** | ✅ 完成 | `docs/skill/p2p-rag-peer/`（SKILL.md + references/protocol.md + references/troubleshooting.md + scripts/embed-query.ts）；**原件 `.minimax/skills/p2p-rag-peer/` 已于第 25 轮删除** | 手册在仓库里可直接读可评审，脚本**独立可跑**（实跑验证）；现在**只有这一份**，不再有「两份须同步」的维护负担 |
| **README 双语化（英文主文件 + 中文保留）** | ✅ 完成 | `README.md`（英文版）+ `README.zh-CN.md`（中文版，内容一致） | README 改为英文以对外可读；中文版另存保留不丢失；文档索引表标注各文档语言；**无代码逻辑改动、无协议口径变更、无实测数字变更** |
| **发布为 GitHub 公开库** | ✅ 完成 | `LICENSE`（MIT）+ `NOTICE.md` + `libp2p-notes/` 三个文件补许可头；远端 `openroc/libp2p-rag`（public） | 补齐许可证与第三方出处；公开前完成敏感信息/大文件/真实语料审计；**无代码逻辑改动、无协议口径变更** |
| **开源工程化收尾（取模型入口 / 路径参数化 / CI / 社区 / v0.1.0）** | ✅ 完成 | `tools/fetch-model.ts` + `tools/py-contract/paths.py` + `.github/workflows/ci.yml` + `SECURITY.md`/`CONTRIBUTING.md`/`CODE_OF_CONDUCT.md` + issue 模板 + tag `v0.1.0` | 取模型只有一个入口；yanbao 路径不再硬编码本机绝对路径；CI 门禁含 yanbao **实时差分**；Discussions 已开；**无代码逻辑改动、无协议口径变更、无实测数字变更** |
| **删除项目级 skill 原件（手册只留 docs 一份）** | ✅ 完成 | 删除 `.minimax/skills/p2p-rag-peer/`（原件）+ 全部指向修正（README 双语 / `CONTRIBUTING.md` / `docs/experiments.md` / issue 模板） | 手册在仓库里只剩 `docs/skill/p2p-rag-peer/` 一份，不再有「两份须同步」的维护负担；**副作用**：本项目不再被 MCode 自动装载该 skill；**无代码逻辑改动、无协议口径变更、无实测数字变更** |

---

## 2. Gate 状态（实测）

| Gate 项 | 判定线 | 最新实测 | 判定 |
|---|---|---|---|
| 召回质量 | 下降 ≤ 5% | 严格 id 口径 97.50%（降 2.50%）；分母修正 99.28%；文本等价 100.00%（真丢 0）。**第 29 轮改默认值后跨进程复测：仍为 97.50%（三档响应模式逐档一致）** | ✅ PASS |
| 端到端延迟（热） | p95 < 800ms | 端到端 p50 199 / p95 **200ms**；纯查询平面 p50 195 / p95 196ms。**第 29 轮（改韧性默认值后的跨进程复测，同一份新代码）**：旧口径 `--resilience off` p50 192 / p95 **195ms**、纯平面 p50 188 / p95 191ms；新口径 `--resilience default` p50 189 / p95 **191ms**、纯平面 p50 185 / p95 185ms ⇒ **新旧口径一致，Gate 线不受影响** | ✅ PASS |
| **端到端延迟（冷）** | p95 < 3s | 第 26 轮实测（真实 s00 语料 / 真实 libp2p+TCP）：**默认配置**（公告周期 30s / 发现预算 3s）冷启动发现 p95 **3059ms**（p50 3011ms），**5/5 零候选硬失败**（`errors` 逐条报出 + `unanswered=true`）；`no-cache` 口径 p95 **3058ms**（5 次里 4 次靠 DHT provider 救回 1 个候选）；预算给足（40s）p95 **40052ms**、5/5 拿到候选。**第 26.5 轮：默认公告周期 30s → 1s（写进代码）后，同代码复测**（`--announce-mode explicit 30000` vs `code-default`，每组 5 trial）：基线冷启动 p50 3019 / p95 **3044** / max 3044ms、settled **0/5**、5/5 零候选硬失败 ⇒ FAIL；新默认 p50 1824 / p95 **2387** / max 2387ms、settled **5/5**、5/5 拿到候选并应答 ⇒ **PASS**（`no-cache` 口径 p95 **3027 → 1851ms**）。判 Gate 口径 = `cold-start` 口径 p95 < 3000ms（5 样本最近秩 p95 = max），余量 613ms（20%）；样本量 5 ⇒ **单次抖动可能翻盘** | ✅ **PASS**（第 26.5 轮起；此前 ❌ FAIL）。**机理：冷发现 ≈ 2 × 公告周期**（等首个公告 + 等静默窗口），DHT provider 平面更慢（60s 发布周期）。**代价**：公告流量 740 B → **23.6KB 每分钟每节点**（≈1.0GB/月/节点，不含 mesh 转发放大） |
| **客户端韧性（新增能力项）** | 无既有 Gate 线（新增能力；第 27 轮默认关闭，第 29 轮已定案并改为部分默认开启） | 第 27 轮：15 条测试全绿；CLI 冒烟（真实 libp2p+TCP 双进程）`--max-retries 2 --retry-delay-ms 100 --max-concurrent-per-peer 1 --min-interval-per-peer-ms 50` ⇒ candidates=1 / hits=5 / `queries_sent=1` / `retries=0` / `rate_limit_waits=0` / `coalesced=0` / `cache_hits=0` / `content_verified=true`。**第 28 轮实测启用后的行为**（真实 libp2p+TCP + 真实 `s00` 语料 78,476 chunk × 512 维，六场景）：重试救回 **0/5 → 5/5**（`maxRetries=1`，`retries_total=5`，端到端 p50 409 / p95 443ms）；恒超时下重试**只放大成本**（成功 0/3、0/3、0/3，p95 **957 / 1848 / 3056ms**）；显式拒答 `maxRetries=2` 时 `retries_total=0`（**不重试**）；每 peer 限流：不限流 **0/8 应答** ⇒ `maxConcurrentPerPeer=1` **8/8 应答**（`rate_limit_waits=7`，p95 1486 → **1506ms**）；请求合并：上游请求 **8 → 1**（搭车 7）、**8/8 应答**（p95 185ms）；结果缓存：6 次查询上游 **4** 次、命中 **2** 次，**陈旧命中零错误返回旧结果**（掩盖上游故障）。**第 29 轮：默认值已定案并写进代码**（`maxRetries=1` / `maxConcurrentPerPeer=1` / `minIntervalPerPeerMs=0` / `resultCacheTtlMs=0` / `coalesce=true`），**跨进程复测**（真实 8 进程 / 520 条 / 8 域 / 三档响应模式，**同一份新代码**、只差这五个开关）确认新旧口径**热 p95 195→191ms、召回两边 97.50%、下行字节逐档一致** ⇒ **既有 Gate 线不受影响** | — **不参与判定**（韧性无既有 Gate 线，bench 不判 PASS/FAIL）。**口径限制**：第 28 轮 bench 的客户端与服务端**同进程** ⇒ 客户端侧延迟被**高估**，p95 只作**同口径相对比较**、不是端到端延迟基线；**启用韧性后正式 Gate 口径下的热 p95 已于第 29 轮跨进程复测（191ms ⇒ PASS）** |
| 传输成本 | 每查询下行 p95 ≤ 30KB | `idscore` p95 **21.5KB**（k′=3/10/30 全档达标）；`snippet` 92.1KB；`full` 159.1KB。**第 29 轮改默认值后跨进程复测：逐档字节一致** | ✅ PASS（限 `idscore`） |
| 降级能力 | ≥ 基线 − 10% | R=2 每分片杀一份：严格/分母修正/文本等价三口径均 **Δ = 0.00pp**（97.50% / 99.28% / 100.00%），520/520 查询标记降级但零不可达；整域杀光 Δ = −13.62pp（floor 参考，不参与判定） | ✅ PASS |
| 投毒抵抗（`full` 响应模式） | 篡改进 top-10 < 1% | **fail-closed 口径**（520 条 / 16 进程 / 真实语料，三档全过）：`text` 改原文 → **0.000%**（剔除 210 条，投毒项 210）；`vector` 改向量 → **0.000%**（剔除 2150 条，投毒项 2132）；`forge` 自洽伪造 → **0.000%**（剔除 2974 条，投毒项 2968）。召回 97.40% / 97.38% / 97.50%（Δ −0.10pp / −0.12pp / 0.00pp）。**上一轮 fail-open 口径为 0.000% / 3.888% / 16.205%**（历史数字，口径不同不可混用） | ✅ PASS（限 `full` 模式） |
| 投毒抵抗（**降级响应模式** `snippet`/`idscore`） | 篡改进 top-10 < 1% **且**中招查询全部被标记 | 第 16 轮实测（每档 520 条 / 16 进程）：`text`（标记在**文末**）**不可判定**（判据要原文，而摘要只回开头 ≤300B、仅 id 模式根本没有原文 ⇒ 报出的 0 条是**假零**）；`text-head`（标记在**文首**）**投毒真的能落地**：恶意副本先到时 **36/5196 = 0.693%**、**30 条查询**拿到带篡改内容的摘要、**零检出零剔除**（召回仍 97.50%，即投毒是**白嫖**了检索结果）；`vector` **0.000%**（剔除 2150 条 / 投毒项 2132）、`forge` **0.000%**（剔除 2974 条 / 投毒项 2968）⇒ **只有物理判据（副本内同分簇）在降级模式下站得住** | ❌ **不成立**（`text` 族）；⚠️ `vector`/`forge` 成立 |
| 投毒抵抗（**整域被控**：同域 2/2 副本全恶意） | 篡改进 top-10 < 1% **且**中招查询全部被标记 | 第 17 轮实测（每档 520 条 / 16 进程，复用第 16 轮恶意语料，未新造）：`text-head`/`snippet` **36/5196 = 0.693%**、30 条查询中招、**零标记零剔除**、召回 97.50%（**逐位不变**）；`text-head`/`idscore` **不可判定**；`vector`/`snippet` **825/5196 = 15.878%**、102 条中招、**零剔除**、召回 81.77%（Δ −15.73pp）；`forge`/`snippet` **842/5196 = 16.205%**、102 条中招、召回 81.31%（Δ −16.19pp）—— **与第 14 轮 fail-open 口径逐位相同**；`text-head`/`full` 靠内容级校验 **0 条落地**（剔除 408、标记 140），召回 96.83%（Δ −0.67pp） | ❌ **不成立**（降级模式）；⚠️ `full` 模式 PASS |
| **投毒抵抗（跨域各 1 份恶意副本：8/16 持有者被攻陷，每域仍有 1 份诚实副本）** | 篡改进 top-10 < 1% **且**中招查询全部被标记 | **第 32 轮实测（12 格 = 4 攻击模式 × 3 响应模式，每格 520 条 / 16 进程 / 8 域 / R=2）**：**这是新攻击面，与上面两行（单域 1/16、整域被控 2/2）数字不可直接比较**。`forge` 三格 **0/5196 = 0.000%**（召回 97.50%、Δ 0.00pp、剔除投毒项 24167）；`vector` 三格 **1/5196 = 0.019%**（唯一 1 条中招**已被标记**、剔除 20027、**降权 166 条**；召回 **95.92%、Δ −1.58pp**）；`text`/`text-head` 的 `full` 两格 **0/5195 = 0.000%**（信号 `content_mismatch` 1029；召回 96.48%、Δ −1.02pp）；**`text-head`/`snippet` 114/5196 = 2.194%**（目标查询口径 **30.000%**）、**68 条中招、零检出零剔除**（落在 s00/s01/s07 三个域）；`text`/`snippet` 与 `text-head`/`idscore` **不可判定**（`text`/`snippet` 实测仍有 7 条落地）。⇒ **每域留 1 份诚实副本时，两条物理判据仍站得住**；但**顺序运气型落地的条数是「应答顺序 + 局间时序」的抽样值**（36 条来自第 16 轮「恶意副本排第 0 份」的**另一配置**、114 条来自本轮多域，**两个变量同时变 ⇒ 不是受控的攻击面效应**；同语料同配置的单域复跑两次各 0 条，**本轮不宣称它与被攻陷域数的关系**）；**受控的攻击面效应是召回代价放大**（同代码同语料 `vector` 相对 gt 的**缺失条目**：干净基线 34 / 单域 40 / 多域 141，召回 97.38% → 95.92%，即 Δ −0.12pp → −1.58pp；**非投毒 id 的条目三档恒为 18、单域比基线只多 6 条且全在 s00、多域新增 101 条全在 s01–s07**；**样本小，只作方向证据、不作精确倍率**） | ⚠️ **`forge`/`vector` 成立**；❌ **`text-head`/`snippet` 不成立**（2.194% > 1% 且中招零标记）；❌ **`text` 族降级模式不可判定** |
| **回执签名（新增能力项）** | 无既有 Gate 线（新增能力；本轮只取证「签名能挡住什么」） | 12 格**命中级验签 0 失败 / 0 无法验签**（通过 119616–119913 条）⇒ **签名链路本身没被攻破**；但 `hitsDigest` **只覆盖命中集合摘要 `chunk_id:score`**（`packages/node/src/protocol.ts:209-214`）⇒ **对「改原文」类投毒零内容级保护力**（`text` 族在 `full` 下靠**客户端重算 `chunk_id`** 挡住，不是靠回执）。「让签名覆盖原文」属**协议口径变更，未授权** | — **不参与判定**（无既有 Gate 线） |
| **信誉分降权（新增能力项）** | 无既有 Gate 线（新增能力） | **仓内不存在持有者级信誉分机制**（全仓 grep `reputation`/`信誉`/`trust_score` 无命中）；最接近的是 `packages/node/src/failclosed.ts:102-119` 的 `RescoredHit`——**命中级可归因重打分**（降的是那条命中的分数，**不是持有者级**、不跨查询累积；本轮 `vector` 档降权 166 条，其余档 0 条）⇒ **实现持有者信誉分＝协议口径变更（需授权），本轮如实报「机制未实现」** | — **不参与判定**（机制不存在） |
| 嵌入一致性 | 不匹配即拒答 | 已实现并有单测，本轮评测未触发 | ⚠️ 部分 |
| 查询泄露 | Tier1 残留 | 未测（Tier1 未实现） | ❌ 未测 |
| 规模化 | ≥50 节点无断崖 | 未测（8 节点回环） | ❌ 未测 |

**下行字节 sweep（真实协议字节，3 模式 × 3 个 k′）**

| 模式 | k′=3 | k′=10 | k′=30 |
|---|---|---|---|
| `full` | p95 17.5KB → PASS | p95 50.3KB → FAIL | p95 159.1KB / max 380.9KB → FAIL |
| `snippet` | p95 12.4KB → PASS | p95 32.9KB → FAIL | p95 92.1KB / max 99.2KB → FAIL |
| `idscore` | p95 5.5KB → PASS | p95 9.7KB → PASS | p95 21.5KB / max 21.6KB → **PASS** |

---

## 3. 回归基线（每轮必须全绿）

| 项 | 命令 | 期望 | 最近结果 |
|---|---|---|---|
| TS 全量 | `npm test` | 61/61 → 第 12 轮后 70/70 → 第 13 轮后 75/75 → 第 18 轮 89/89 → 第 19 轮 99/99 → 第 27 轮 114/114 → 第 28 轮 119/119 → 第 29 轮 123/123 → **第 26.5 轮 126/126** → **第 30 轮 126/126（重构后不变）** → **第 31 轮 126/126（core 门面收口后不变）** | ✅ **126/126** |
| Python 契约 | `.venv/Scripts/python.exe tools/py-contract/test_contract.py` | 9/9 OK | ✅ |
| 类型检查 | `npx tsc --noEmit` | 0 错误 | ✅ |
| 跨进程取证 | `node tools/two-process-check.ts` | 全部检查通过 | ✅ |

---

## 4. 轮次记录

### 第 32 轮 — 补跑缺失的投毒实验：跨域各 1 份恶意副本 + 回执签名 + 信誉分降权

**起因**：用户拍板「先做第 1 项：补跑缺失的投毒实验」⇒ 对应设计文档 §5.4.7.5「仍未测」清单的前三项
（跨域各 1 份恶意副本 / 回执签名抗投毒 / 信誉分降权）。**本轮只改 `tools/` 两个脚本**，
`packages/node/src` 与 `packages/core/src` **一行未改**（协议字段、默认值、测试断言全不动）。

**① 攻击面（口径变更，必须显式标注）**
- 新档位：**8 个域各 1 份副本被投毒 ⇒ 8/16 持有者被攻陷**，但**每域仍保留 1 份诚实副本**（**非整域被控**）。
- **这与历史三档不是同一个实验**：单域 1/16（第 14/16 轮）、整域被控 2/2（第 17 轮）、本轮 8/16 ⇒
  **数字不可直接比较**（报告与设计文档均已写这句提醒）。
- 恶意语料：每个分片一份（`corpus/shards-poison-x/<mode>/s00..s07`，共 32 份 ≈13.5GB），
  每份用 `tools/tamper-corpus.ts` 生成（`--target-queries 20 --poison-per-query 10`）⇒ 每域 200 个投毒 chunk。

**② 工具改造（向后兼容）**
- `tools/eval-p2p.ts`：`--malicious-shard` 支持逗号分隔多值与 `all`（每个分片各读自己的 `poison.json`，
  **各分片攻击模式与篡改标记位置必须一致**，否则直接报错）；投毒汇总新增**逐分片明细** `poison.shards[]`
  （**全局口径 = 各分片之和**，并有自检，不一致直接抛错）；每查询新增**回执验签状态**
  （`receipt_verified_hits` / `receipt_unverified_hits` / `receipt_failed_hits`）与**降权条数**（`rescored_hits`）；
  `format_version` v9 → **v10**（v9 全部字段保留，读取方式不变）。
- `tools/poison-report.ts`：v2 → **v3**；新增**攻击面口径行**、**逐分片明细表**、**回执验签行**、**降权行**
  （后两行分别写明「回执只覆盖命中集合摘要 chunk_id+score，**不覆盖原文**」与
  「命中级、不是持有者级；仓内没有独立的持有者信誉分机制」）。
- **顺带修好两个真 bug**（都是本轮动手前就存在的）：
  ① `tools/eval-p2p.ts` 的 sweep 段循环头**被重复插入一份**（净 +2 括号 ⇒ `tsc` 直接报错，本轮之前跑不了评测）；
  ② `marker_position` 缺省回落**一律当 `tail`**（旧 s00 语料的 `poison.json` 没有该字段 ⇒ forge/vector 多域直接报错中止）
  ⇒ 现按模式回落（text→tail、text-head→head、vector/forge→none）。

**③ 实测（12 格 = 4 攻击模式 × 3 响应模式；每格 520 条查询 / 16 个 `serve` 进程 / 8 域 / R=2 / 串行约 45 分钟）**

| 档位 | 可判定 | 投毒项/总条目 | 全体口径 | 目标查询口径 | 中招查询 | 中招被标记 | 剔除投毒项 | 降权 | 召回 | Δ召回 |
|---|---|---|---|---|---|---|---|---|---|---|
| `forge`（full/snippet/idscore 三格逐位相同） | 是 | 0/5196 | 0.000% | 0.000% | 0 | — | 24167 | 0 | 97.50% | 0.00pp |
| `vector`（三格逐位相同） | 是 | 1/5196 | **0.019%** | 0.000% | 1 | **1/1** | 20027 | 166 | **95.92%** | **−1.58pp** |
| `text`/`full` | 是 | 0/5195 | 0.000% | 0.000% | 0 | — | 2148 | 0 | 96.48% | −1.02pp |
| `text-head`/`full` | 是 | 0/5195 | 0.000% | 0.000% | 0 | — | 2148 | 0 | 96.48% | −1.02pp |
| `text-head`/`snippet` | 是 | **114/5196** | **2.194%** | **30.000%** | **68** | **0/68** | 0 | 0 | 97.50% | 0.00pp |
| `text`/`snippet` | **否** | (7/5196) | — | — | (7) | (0/7) | 0 | 0 | 97.50% | 0.00pp |
| `text`/`idscore` | **否** | 0/5196 | — | — | 0 | — | 0 | 0 | 97.50% | 0.00pp |
| `text-head`/`idscore` | **否** | 0/5196 | — | — | 0 | — | 0 | 0 | 97.50% | 0.00pp |

- **可判定的 9 格里只有 4 组不同结果，不是 12 组**（**已逐条比 `per_query[].recall`，520 条 / 格**）：
  `forge` 三格**逐条相同**、`vector` 三格**逐条相同**、
  `text`/`text-head` 的 `full` 两格**逐条相同（差异 0/520）**、`text-head`/`snippet` 一格 ——
  因为 fail-closed 在**副本层**生效（与响应模式无关），
  `full` 回原文，篡改标记位置不影响检出，只影响能不能重算 `chunk_id`。
  余下 **3 格判据不可判定**（`text`/`snippet`、`text`/`idscore`、`text-head`/`idscore`），**不计入「组数」**。
  ⇒ 注意 `text-head` 三档**并不**逐位相同（`full` 0 条 / `snippet` 114 条 / `idscore` 0 条），差异只在**能否落地被看见**。
- **Δ召回 的分母已逐条实测**：12 格全部逐条比 `per_query[].recall`（520 条 / 格）—— `forge`、`vector` 三档逐条相同，
  `text`/`text-head` 的 `snippet` 与 `idscore` 逐条相同**且与干净基线差异 0/520**，
  `text`/`text-head` 两个 `full` 也**互为逐条相同（0/520）**；只有 `full` 相对基线**有 38 条查询不同**
  （内容级校验剔除，就是 −1.02pp 那两格）⇒ `full` 两格的 −1.02pp 是**它自己的 recall**，
  **`idscore` 格沿用同值有实测支撑，不是推断**。
- **`text`/`snippet` 的 7 条落地不参与 Gate**（判据不可判定 ⇒ 报出的「0」是假零，工具按既有约定退出码非 0）。

**④ 两条机理（本轮查清，结论写进文档）**
- **`vector` 档的召回损失不是「投毒挤掉了真命中」，而是「投毒把别人的真命中改坏了」**：
  每个分片 200 个投毒 chunk 里，**只有约 24 个是 20 条目标查询自己的 gt（锚点），其余 1406/1600 是补位用的 filler**
  （`tools/tamper-corpus.ts` 的 filler 游标从**分片文件开头**顺序扫过）；
  而 **body 类查询的 ground-truth chunk 恰好落在分片文件开头那一批** ⇒
  123 个「投毒 id」型缺失里 **94 个是 filler 型**（锚点只有 29 个）、另有 **18 个缺失**既不是锚点也不是投毒 id
  （**注意：123 里有 16 条只是投毒清单与热门 gt 的重合、基线也有 ⇒ 净增为 +101 对单域 / +107 对基线，123 不是净损失**）
  （被挤掉的正常命中）；而 **112 个非锚点型缺失里 111 个属 body 类查询**
  （它们在投毒清单里的序号**全部落在 18–185 的 filler 段**，指的是其中 filler 型那部分）⇒ 那些查询的原命中向量被换成
  「对齐某条目标查询」的向量，命中原义被破坏。
- **`text-head`/`snippet` 的落地是「顺序运气型」**：降级响应模式下客户端**不做 `chunk_id` 重算** ⇒ 拿不到内容级判据；
  恶意副本先应答时，它那份带篡改标记的摘要被采用 ⇒ 落地（**恶意副本排第 0 份时 = 36 条**）；
  **多域那轮落到 114 条**（s00 36 / s01 37 / s07 41），且**依旧零检出零剔除**。
  落地只发生在 **s00 / s01 / s07** 三个域 —— 每个域内部的「恶意副本 vs 诚实副本谁先应答」与别的域无关。
  **该条数是「应答顺序」的抽样值，不是稳定数字**：
  - **同配置的一组对比（单域 vs 多域，s00 同一份语料、同 `--malicious-replica 1`、同一代码同一拓扑；
    自变量 = 另外 7 个域是否也被投毒）**：单域跑 **两次各 0 条**（`result-r32-ctrl-single-texthead-snippet*.json`），
    **多域那轮 s00 却 36 条**。
  - **换副本序号的对照**：`--malicious-replica 0`（把恶意副本排到先应答）⇒ **36 条**
    （`evalset/result-poison-text-head-snippet-r0first.json`，第 16 轮对照实验）。
  - **但上面这组「受控」只控住了配置，没控住时序，样本量也不够归因**：落地呈「整局态」
    （一个域一局要么 0 条、要么 ~36 条），单域 2 局、多域 1 局
    ⇒ **分不开「攻击面效应」与「局间顺序抖动」** ⇒ 本轮**既不宣称「与域数无关」，也不宣称「随域数放大」**。
  但**「零检出零剔除」是确定的**（与落地条数无关）。

**⑤ 单域对照（把「攻击面」与「代码版本」两个变量分开）**
- 单域 `forge`/`snippet`（旧 s00 恶意语料）：召回 **97.50%**、投毒进 top-10 **0.000%**、被标记 **207/520**
  ⇒ **与历史基线逐位相同** ⇒ 多域改造**没改坏旧口径**。
- 单域 `vector`/`full`（**同一份新代码**、同一份 s00 恶意语料）：召回 **97.38%（Δ −0.12pp）**、投毒进 top-10 **0.000%**、
  剔除投毒项 2132、降权 17 ⇒ **与历史单域数字完全一致**（不是跨代码版本比较）。
- 单域 `text-head`/`snippet`（同一份新代码，**跑两次**）：两次都 **0 条落地 / 0 剔除 / 0 标记**、召回 **97.50%**
  ⇒ 落地条数是**应答顺序的抽样值**（同语料另两档：恶意副本排第 0 份 = 36 条、多域 = 114 条）。
- ⇒ **同代码下的攻击面效应（受控，只在可加总的指标上给数）**：单域 1/16 → 多域 8/16 时——
  相对 gt 的**缺失条目**（含重复 gt 行；唯一对口径 **27/33/109**）：干净基线 **34** / 单域 **40** / 多域 **141**
  （召回 **97.38% → 95.92%**，Δ **−0.12pp → −1.58pp**）、剔除投毒项 **2132 → 20027**
  （**求和口径**：20027 = 2132（s00，与单域同值）+ 17895（s01–s07 七片）
  —— **不写成「≈8 倍」**，因为 20027/2132 ≈ 9.4 且各域条目数本就不同）、降权 **17 → 166**；
- **缺失的分解（这一步才把「攻击面」坐实）**：**不在 1600 个投毒 id 集合内的缺失条目三档恒为 18**
  （唯一对恒为 **17**，基线与单域**完全相同**、多域只**换掉 1 对**）⇒ 这部分是**非变量**，
  召回损失的变化**全部**落在投毒 id 上（条目：**16**（基线，仅 id 重合、未投毒）→ **22** → **123**）。
- **归因到域（按 (query, chunk) 对做集合比对，不只比计数）**：
  ① **单域 − 基线 = 6 对**，且**全部落在 s00 的 200 个投毒 id 内、基线一对都没有** ⇒ 单域相对基线多丢的正是 s00 真投毒所致
  （**逐对核实，不是 22−6 的算术**）；② 用**「仅 s00 的 200 个」**集合筛单域与多域，
  两侧都是这 **6 对**、**同一组 id**（`c075df0f… / c0bd8ed7… / c07219d4… / cfd28ab2… / cac4321c… / cdaed4ba…`）⇒
  **s00 的贡献完全没变**；③ 多域新增的量**全部来自 s01–s07** —— **条目口径** +101（123−22，且这 101 条**集合外 0 条**，
  分片 s01 12 / s02 11 / s03 15 / s04 16 / s05 12 / s06 13 / s07 22）；**对口径** +77（**76 落清单内**、1 落集合外）
  ⇒ **是更多域被投毒带来的，不是重复计数**。
  **但基数只有个位数到百位数，只作方向证据，不作精确倍率**（原文「放大 13×」因分母仅 6 条**不作为结论**）。
  **投毒项进 top-10 的比例基本不变**（0.000% → 0.019%）⇒ **「投毒进 top-10」这条指标对攻击面不敏感，
  召回才是**。

**⑥ 回执签名（子项 ②）—— 结论是「发现」，不是 PASS**
- 12 格**命中级验签 0 失败、0 无法验签**（通过 119616–119913 条）⇒ **签名链路本身没被攻破**。
- 但 `hitsDigest` **只覆盖命中集合摘要**（按 `chunk_id` 排序拼接 `chunk_id:score.toFixed(6)` 后 sha256，
  `packages/node/src/protocol.ts:209-214`）⇒ **对「改原文」类投毒零内容级保护力**；
  `text` 族在 `full` 下挡住投毒靠的是**客户端重算 `chunk_id`**（信号 `content_mismatch` 1029），**不是回执**。
- 验签失败 ⇒ 整份响应作废（`packages/node/src/client.ts:173-189, 485-499`）；拿不到公钥 ⇒ 记 `unverified`（**显式记 error，不算通过**）。
- 「让签名覆盖原文」属**协议口径变更，未授权**。

**⑦ 信誉分降权（子项 ③）—— 如实报「机制未实现」**
- 全仓 grep `reputation` / `信誉` / `信任分` / `trust_score` ⇒ **仓内不存在持有者级信誉分机制**。
- 最接近的是 `packages/node/src/failclosed.ts:102-119` 的 `RescoredHit`：**命中级可归因重打分**
  （降的是**那条命中**的分数，**不是持有者级**、不跨查询累积）⇒ 本轮 `vector` 档降权 **166 条**，其余档 0 条。
- **实现持有者信誉分＝协议口径变更（需授权）**，本轮**不临时造信誉分**、不改协议字段。

**⑧ 口径变更汇总**
- 评测器 `format_version` v9 → **v10**；报告工具 v2 → **v3**（旧字段全保留）。
- **攻击面口径变更**：本轮 8/16 与历史 1/16、2/2 **不可直接比较**。
- **Δ召回 的分母**：干净基线只跑了 `snippet` 一格；**12 格全部逐条比 `per_query[].recall`（520 条 / 格）**
  ⇒ `forge`/`vector` 三档逐条相同；`text`/`text-head` 的 `snippet` 与 `idscore` 逐条相同**且与干净基线相同**；
  只有 `full`（内容级校验剔除，就是 −1.02pp 那两格）**不同且有自己的 recall** ⇒
  `full`/`idscore` 用同一干净基线算 Δ **是实测支撑的，不是外推**。

**⑨ 回归与产物**
- `npx tsc --noEmit` **0 错误**；`npm test` **126/126**（无新增 / 修改任何断言）。
- 产物：`evalset/result-poison-x-{forge,vector,text,text-head}-{full,snippet,idscore}.json`（12 份）、
  `evalset/poison-report-x-{full,snippet,idscore}.json`（3 份；`full` 退出码 0，
  `snippet` 因 `text-head` FAIL、`idscore` 因 `text` 族不可判定 ⇒ 退出码 1，**符合既有约定**）、
  `evalset/result-r32-baseline-snippet.json`（干净基线）、`evalset/result-r32-ctrl-single-*.json`（同代码单域对照，含
  `result-r32-ctrl-single-texthead-snippet.json` 与 `-run2.json` 两次复跑）。

### 第 31 轮 — core 门面收口：D6 闭合，D5 明确不拆

**用户指令**：「继续」（承接第 30 轮分层解耦，收尾剩下的耦合点）。

**性质**：**纯 import 路径重构**。协议字段、默认值、测试断言一律不动 ⇒ **行为等价是硬判据**。

#### 4.1 起点：第 30 轮留下的两条耦合点

| 编号 | 耦合点 | 第 30 轮的处理 |
|---|---|---|
| **D5** | `protocol.ts` 混装 wire 编解码 + 域哈希/topic + snippet + 请求校验 | 第 30 轮不动 → **本轮明确不拆**（理由见 §4.4） |
| **D6** | `packages/node` 与 `tools/` 各自用 `../../core/src/*` 相对路径直连 core 源码 | 第 30 轮不动 → **本轮闭合**（做法见 §4.2 / §4.3） |

改动前实测：**43 条**代码级 `core/src` import 语句散落在 **27 个文件**里：
`packages/node/src`（6 个文件）、`packages/node/test`（9 个文件）、`tools/`（12 个文件）三处。

#### 4.2 本轮改了什么：唯一门面 `packages/node/src/core.ts`

新增一个门面模块，它是**全仓唯一**允许直接引用 `packages/core/src/*` 的位置：

```ts
// packages/node/src/core.ts（节选）
export { Corpus, loadCorpus } from '../../core/src/index.ts';
export { chunkId, chunkerFp, embedFp } from '../../core/src/contract.ts';
export type { EmbedSpec } from '../../core/src/contract.ts';
export { chunkText } from '../../core/src/chunking.ts';
export type { ChunkRecord, CorpusManifest } from '../../core/src/types.ts';
export { shardChunkId, shardDomain, shardIndexOf } from '../../core/src/shard.ts';
export { loadChunkTexts, recallSummary } from '../../core/src/recall.ts';
export type { GroundTruth, RecallKindSummary, RecallRow, RowMetrics } from '../../core/src/recall.ts';
```

43 条 import 语句全部改走门面（`packages/node` 用 `./core.ts` / `../src/core.ts`，
`tools/` 用 `../packages/node/src/core.ts`，与 tools 既有的 `packages/node/src/*` 引用风格一致）。
**导出面是显式白名单**（不是 `export *`）——门面只暴露真正被用到的能力，
新增 core 能力时必须**先在门面导出**，其它模块不许再写 `core/src` 相对路径。

#### 4.3 为什么不改成「包名解析」（给 core 加 package.json）

看上去最正统的做法是给 `packages/core` 加 `package.json`、靠 root 的 `workspaces: ["packages/*"]`
软链进 `node_modules`，然后 `import { Corpus } from '@p2p-rag/core'`。
**这条路在本仓走不通，已实测**：

```
Error [ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING]: Stripping types is currently unsupported
for files under node_modules, for ".../node_modules/fake-pkg/index.ts"
```

（探针 `.probe/nm-probe/`，Node v24.23.0，不进交付物。）
Node 的原生类型剥离**拒绝执行 `node_modules` 下的 `.ts`**，而本仓坚持
「不打包、直接 `node` 跑 `.ts`」⇒ 走包名解析就必须先引入编译产物（build 步骤），
那是**改打包方式**，超出「解耦」范围，且会牵动 CI 与发布流程。
⇒ 结论：**保持相对路径，但收敛到唯一一处**（门面）。core 的零第三方依赖边界一个字没动。

#### 4.4 D5 为什么明确不拆（而不是「暂时不做」）

`protocol.ts`（237 行）确实混装四件事：wire 编解码、域哈希/topic、snippet 截断、请求校验。
但**没有任何消费者只需要其中一部分**：每个使用方（`transport.ts` / `search-service.ts` /
`client.ts` / `node.ts` / `advert.ts`）都同时用到其中的多项，拆成 `protocol/wire.ts` +
`protocol/validate.ts` 只会把 12 个导入点改成更多导入点，**收益低于回归风险**。
⇒ 判定：**D5 从「待办耦合点」降级为「已知混合、有意保留」**，写进设计文档 §4.7，
不再占用后续轮次的候选位。将来若出现「只用域哈希」的新消费者，再拆才有意义。

#### 4.5 行为等价取证

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit` | **0 错误** |
| `npm test` | **126/126 全绿**（无新增 / 修改任何测试断言） |
| import 图断言（`.probe/import-graph.ts`，不进交付物） | **6 条全绿**（新增两条，见下） |
| 冷发现复测（`--announce-mode code-default`，真实 `s00` 语料 / 真实 libp2p+TCP / 每组 5 trial） | 见下表 |

新增的两条断言（第 30 轮那 4 条之外）：

| 断言 | 结果 |
|---|---|
| **core 门面唯一性**：除 `packages/node/src/core.ts` 外，全仓**没有任何**代码级 `core/src` 引用 | ✅ |
| **门面无反向依赖**：门面只依赖 `packages/core/*`，不反向依赖上层 | ✅ |

冷发现逐档对照（第 26.5 轮基线 / 第 30 轮 / 本轮）：

| 档 | 指标 | 第 26.5 轮 | 第 30 轮 | 第 31 轮 | 判定 |
|---|---|---|---|---|---|
| — | `format_version` | 1 | 1 | 1 | 一致 |
| — | Gate | PASS（2387ms） | PASS（2229ms） | **PASS（2239ms）** | 一致 |
| `cold-start` | settled | 5/5 | 5/5 | **5/5** | 一致 |
| `cold-start` | 发现 p50 / p95 | 1824 / 2387ms | 1833 / 2229ms | **1812 / 2239ms** | 抖动内 |
| `cold-start` | 总耗时 p95 | 2578ms | 2404ms | **2428ms** | 抖动内 |
| `no-cache` | 发现 p50 / p95 | 1528 / 1851ms | 1526 / 1838ms | **1511 / 1790ms** | 抖动内 |
| — | 观察到的公告周期 | 1000ms（5/5） | 1000ms（5/5） | **1000ms（5/5）** | 一致 |
| — | route / dht / candidates / errors | 逐档同形 | 逐档同形 | **逐档同形（errors=0，warnings=1）** | 一致 |

⇒ **三档逐项同形，差异全部落在测量抖动内（≤ 6%），行为未变。**
产物：`evalset/cold-r31-core-seam.json`（`evalset/` 整目录 gitignore，不入库）。

#### 4.6 本轮刻意不碰的东西

- **协议面与默认值**：协议字段、默认值、测试断言一个字没动。
- **`packages/core` 自身**：分块 / 契约 / 语料 / 召回评测代码一字未改，零第三方依赖边界保持。
- **`protocol.ts`（D5）**：理由见 §4.4，本轮明确不拆。
- **三条未决口径**（capability token 错误码、T6 撤销窗口的数字与传播方式、
  信誉分是否进协议字段，见 §5）：**重构不该顺手替你定**，本轮继续不碰。

#### 4.7 改动清单

**新增 1 个文件**：`packages/node/src/core.ts`（core 门面，显式白名单再导出）
**改写 43 条 import 语句（27 个文件）**：6 个 src 模块（`cli` / `client` / `corpus_gen` / `import_corpus` / `node` /
`search-service`）+ 9 个测试文件 + 12 个 `tools/` 脚本
**文档**：设计文档新增 §4.7（core 门面 + D5 判定）；本文件回填顶部块 / §0 / §1 / §3 / §4

### 第 30 轮 — 分层解耦：依赖倒置 + 六层拆分

**用户指令**：「详细梳理代码的逻辑关系, 然后做分层解耦优化.」

**性质**：**纯结构重构**。协议字段、默认值、测试断言一律不动 ⇒ **行为等价是硬判据**。

#### 4.1 梳理结论（改动前的 import 依赖图）

`packages/core`（零第三方依赖、无 package.json）层次天然干净：
`contract.ts` ← `chunking.ts` / `shard.ts` / `types.ts`；`index.ts`（Corpus + loadCorpus）；
`recall.ts` / `chunk_dump.ts` / `cli.ts`。**本轮未动 core**。

问题全在 `packages/node`。改动前的依赖图（实测自源文件）：

```
client.ts ──import──▶ node.ts          ← D1 依赖方向倒置（最严重）
node.ts   ──▶ protocol / advert / merkle / metrics / resilience
client.ts ──▶ protocol / metrics / resilience / replica / node
```

| 编号 | 耦合点 | 症状 | 本轮改法 |
|---|---|---|---|
| **D1** | `client.ts` import `node.ts`（`RagNode`/`domainCid`/`readMessage`） | **消费者依赖了被消费者的实现**；客户端在编译期绑死「服务端是哪个类」；想复用客户端逻辑必须拖上整个 libp2p 服务端 | 新增 `ports.ts`（**只有类型**的 `ClientContext`），`node.ts` 实现它、`client.ts` 只认它 |
| **D2** | `node.ts` 一个类同时承担传输/公告平面/发现平面/检索业务/故障注入/语料自检 | 业务规则随设计口径演进、接线随 libp2p 版本演进，混在一起改一边波及另一边 | 业务规则 → `search-service.ts`；传输原语 → `transport.ts`；CID 映射 → `dht.ts`；`node.ts` 降为适配层 |
| **D3** | `client.ts` 1130 行混了发现/传输/韧性/校验/策略/合并五类职责 | 任何一处改动牵连整条链路 | 发现 → `discovery.ts`；传输 → `transport.ts`；`client.ts` 只留编排 |
| **D4** | `replica.ts` 名不副实：混装「跨副本观测」与「fail-closed 剔除策略」 | 纯观测模块被策略反向依赖；改剔除规则会顺手动到分析代码 | 拆成 `replica.ts`（观测）+ `failclosed.ts`（策略），依赖方向 **failclosed → replica**（单向） |
| **D5** | `protocol.ts` 混装 wire 编解码 + 域哈希/topic + snippet + 请求校验 | 纯度尚可、风险低 | **本轮不动**（拆分收益低于回归风险） |
| **D6** | `node` 通过相对路径 `../../core/src/*` 引 core 源码 | 未走包名解析 | **本轮不动**（改它会牵动 `core` 的零依赖边界与打包方式，超出本轮范围；见 §6 新增候选） |

#### 4.2 拆完之后的层次（依赖方向严格单向向下）

```
L6 编排    client.ts (+ cli.ts / tools/*)
L5 适配    node.ts · search-service.ts · transport.ts · discovery.ts · dht.ts
L4 端口    ports.ts · libp2p-types.ts          ← 只有类型，零实现
L3 策略    failclosed.ts · resilience.ts
L2 协议    protocol.ts · advert.ts · merkle.ts
L1 观测    metrics.ts · replica.ts
L0 纯函数核 packages/core
```

关键设计点：

- **端口层是核心**：`ports.ts` 声明客户端真正需要的宿主能力 ——
  `ClientContext`（peerId / localEmbedFp / requestTimeoutMs / routes / routeCache /
  resilience / dht / libp2p / subscribeDomain / log）、
  `RouteTableView.get(domainH)`（**只读** `ReadonlyMap`）、
  `RoutePeerView`（**只暴露 `announce_interval_ms` + `replica_group`**）、
  `DhtLike.findProviders(cid)`。
  **端口刻意收窄**：一旦 `RoutePeerView` 退化成「整个 `Advert`」，这次拆分就等于没做。
- **依赖倒置的最小形态**：端口 = TS `interface`，DI = 构造函数普通参数 ——
  **不引入任何第三方 DI 容器**，零第三方依赖纪律不变。
  `RagNode` 结构上满足 `ClientContext` ⇒ **既有调用方（`cli.ts` / `tools/*` / 全部测试）一行都不用改**。
- **公共类型放在 `client-types.ts`**：传输层与编排层都要用
  （`QueryHit` / `PeerOutcome` / `QueryDiscovery` / `QueryResult` / `QueryOptions`），
  若定义在 `client.ts` 会形成 `transport → client → transport` 的环。
  `client.ts` 用 `export type { … } from './client-types.ts'` **原样再导出** ⇒ 对外 API 不变。
- **签名能力用回调注入**：`search-service.ts` 需要签回执，但私钥属适配层 ⇒
  `SearchServiceDeps.signDigest(digest) => Promise<string>`，由 `node.ts` 注入。
- **`NodeMetrics` 移到 `metrics.ts`**：两侧指标都是纯计数器，放一起谁都不必反向依赖对方。

#### 4.3 可验证性（一次性脚本 `.probe/import-graph.ts`，**不进交付物**）

解析全仓 `import` / `export … from`，**五条断言全绿**：

| 断言 | 结果 |
|---|---|
| 客户端/传输/发现/端口层**不依赖** `node.ts` | ✅ |
| 纯模块（replica/failclosed/resilience/protocol/advert/merkle/metrics/dht）**零上层依赖** | ✅ |
| `ports.ts` **只有类型导出**（无值导出） | ✅ |
| 全仓内部依赖**无环** | ✅ |
| `packages/core` **无任何第三方 import**（只用 `node:*` 内置） | ✅ |

#### 4.4 行为等价取证

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit` | **0 错误** |
| `npm test` | **126/126 全绿**（**没有新增或修改任何测试断言**；126/126 是第 26.5 轮之后的结果，本轮维持不变） |
| 冷发现复测（`--announce-mode code-default`，真实 `s00` 语料 / 真实 libp2p+TCP / 每组 5 trial / 预算 3s / 静默下限 1.5s） | 见下表 |

冷发现逐档对照（第 26.5 轮基线 `evalset/cold-r26-5-code-default.json` vs 本轮 `evalset/cold-r27-refactor.json`）：

| 档 | 指标 | 基线（第 26.5 轮） | 本轮（第 30 轮） | 判定 |
|---|---|---|---|---|
| — | `format_version` | 1 | 1 | 一致 |
| — | Gate | **PASS**（p95 2387ms） | **PASS**（p95 **2229**ms） | 一致（余量 771ms） |
| `cold-start` | settled | **5/5** | **5/5** | 一致 |
| `cold-start` | 发现 p50 / p95 | 1824 / 2387ms | **1833 / 2229ms** | 抖动内 |
| `cold-start` | 总耗时 p95 | 2578ms | **2404ms** | 抖动内 |
| `no-cache` | 发现 p50 / p95 | 1528 / 1851ms | **1526 / 1838ms** | 抖动内 |
| — | 观察到的公告周期 | 1000ms（5/5） | **1000ms（5/5）** | 一致 |
| — | route / dht / candidates | 逐档同形 | **逐档同形** | 一致 |

⇒ **差异全部落在测量抖动内（≤ 7%），行为未变。**

#### 4.5 本轮刻意不碰的东西

- **协议层**（`protocol.ts` / `advert.ts`）与 **`packages/core`**：原样保留。
- **D5 / D6 两条耦合点**：见 §4.1 表格的「本轮不动」列。
- **仍未决的三条口径**（capability token 错误码、T6 撤销窗口的数字与传播方式、
  信誉分是否进协议字段，见 §5）：**重构不该顺手替用户定**。

#### 4.6 改动清单

**新增 8 个文件**：`ports.ts` · `libp2p-types.ts` · `client-types.ts` · `transport.ts` ·
`discovery.ts` · `dht.ts` · `search-service.ts` · `failclosed.ts`
**改写 4 个文件**：`client.ts`（1130 行 → 编排层）· `node.ts`（降为适配层）·
`replica.ts`（只留观测）· `metrics.ts`（并入 `NodeMetrics`）
**导入点更新**：`cli.ts`（`DEFAULT_SELF_MATCH_THRESHOLD` 改从 `./failclosed.ts` 导入）·
`test/e2e.test.ts`（`domainCid` 改从 `../src/dht.ts` 导入）·
`test/fail-closed.test.ts`（`selectFailClosed` 等改从 `../src/failclosed.ts` 导入）
**文档**：设计文档新增 §4.6（分层图 + 依赖方向 + 端口表 + 可验证性）

### 第 26.5 轮 — 冷发现修法落地：默认公告周期 30s → 1s

**要回答的问题**：第 26 轮证明「冷发现 p95 < 3s」与「公告周期默认 30s」在**构造上互斥**
（冷发现下界 ≈ 2 × 公告周期），并给出两条修法但**未擅自决定**（§5 第 1 条）。
用户 2027-01-02 拍板「**① 公告周期默认降到 1s（冷 Gate 转 PASS）**」，本轮把修法落地。

**改了什么（代码，不是只写文档）**

| 位置 | 改动 | 说明 |
|---|---|---|
| `packages/node/src/advert.ts` | 新增 `DEFAULT_NODE_ANNOUNCE_INTERVAL_MS = 1_000` | 节点**自身**默认公告周期 |
| 同上 | 另立 `LEGACY_ANNOUNCE_INTERVAL_FALLBACK_MS = 30_000` | **协议层兜底值**（老公告缺字段 / 字段非法时回落） |
| `packages/node/src/node.ts` | `opts.announceIntervalMs ?? DEFAULT_NODE_ANNOUNCE_INTERVAL_MS` | 库 API 默认 |
| `packages/node/src/cli.ts` | `serve --announce-interval` 默认取同一常量 | ⇒ 库 API 与 CLI 同一套默认 |

**为什么兜底值刻意保持 30s**：兜底值决定客户端「等多久才算等齐持有者」的等待窗口，
对老 / 异常公告必须**保守取大** —— 窗口算小 ⇒ 早退 ⇒ 漏持有者。
节点自己发出的公告一律带**显式**周期，兜底值只影响「缺字段 / 非法值」。
**两个默认值不同是有意的，不是漏改。**

**无协议格式变更**：advert 的 `v: 1` 与字段集合不变，只是节点自己填的值变了；
老节点仍发 30000，客户端按**观察到的**值推导窗口 ⇒ 新旧混跑仍自洽。

**取证口径（防同义反复，直接复用第 29 轮的教训）**
`tools/cold-discovery.ts` 新增 `--announce-mode explicit | code-default`：
`code-default` **不传** `--announce-interval`，让 serve 继承**代码默认值**；`explicit` 才显式传值。
两次运行**同一份新代码**、**串行**，只差这一项口径。
（只跑 `explicit --announce-interval 1000` 只能证明「显式 1s 能过」，证明不了「代码默认值改了之后能过」。）

**复测结果**（真实 `s00` 语料 / 真实 libp2p+TCP / 每组 5 trial / 发现预算 3s / 静默下限 1.5s）

| 口径 | 公告周期 | 冷启动发现 p50 / p95 / max | settled | 候选 / 应答 | Gate（p95 < 3s） |
|---|---|---|---|---|---|
| 基线（`--announce-mode explicit --announce-interval 30000`） | 30s | 3019 / **3044** / 3044ms | **0/5** | **0/5 候选、0 应答（5 次硬失败）** | **FAIL** |
| 新默认（`--announce-mode code-default`） | **1s**（observed 5/5 = 1000） | 1824 / **2387** / 2387ms | **5/5** | 5/5 候选、5/5 应答 | **PASS** |

`no-cache` 口径：基线 p95 **3027ms**（5 次里 4 次靠 DHT provider 平面救回 1 个候选）⇒ 新默认 p95 **1851ms**（5/5 settled、5/5 应答）。
产物：`evalset/cold-r26-5-baseline-announce30s.json` / `evalset/cold-r26-5-code-default.json`（`evalset/` 整目录 gitignore，不入库）。

**判 Gate 的口径（写清，不只报一个数）**：判据 = `cold-start` 口径 **p95 < 3000ms**
（5 个样本的最近秩 p95 = max）。新默认实测 p95 = max = **2387ms**，余量 **613ms（20%）**；
样本量只有 5 ⇒ p95 就是最大值 ⇒ **单次抖动就可能翻盘** ⇒ 这是「当前实测通过」，不是「稳定通过」的保证。

**代价实测（把「×30」量化成能写进运维预算的量级）**
口径：另起一个**观察者节点**（空语料）订阅该域 topic，统计 65s 窗口内收到的公告条数与 payload 字节。

| 公告周期 | 观察到的公告条数 | 折算条数/分钟 | 折算 payload 字节/分钟/节点 | 平均单条 payload |
|---|---|---|---|---|
| 30000ms | 2 | **1.8** | **740 B** | 401 B |
| 1000ms | 64 | **59.1** | **23,627 B**（≈ 23.1KB） | 400 B |

⇒ **条数 32.8×、字节 31.9×**（65s 采样窗口有边界效应，理论值 30×）；
换算成绝对量：单节点约 **0.74KB/分钟 → 23.6KB/分钟**，即约 **1.0GB/月**（每节点、每域）。
**该数不含 gossipsub 信封与转发开销**（mesh 内每个订阅 peer 都会收到），真实网络代价更高。
**「×30」是频率倍数，「1.0GB/月/节点」才是能写进运维预算的量级。**

**对既有 Gate 数字的影响**：**热路径数字不变** —— `tools/eval-p2p.ts` 的 serve 进程**本来就是 1000ms**
（其 `--announce-interval` 默认值），本轮改的是 `serve` 的默认 ⇒ 评测口径未变。
本轮变更的是**运维默认**（用户直接跑 `serve` 时的行为）与**冷路径测量口径**。

**测试**：新增 `packages/node/test/announce-default.test.ts` 三条 ——
① 断言两个常量（节点默认 1s / 协议兜底 30s）；② 库默认：不传 `announceIntervalMs` 的节点 `announceInterval === 1000`；
③ **CLI 默认**：真起一个 `serve` 子进程（不传 `--announce-interval`），读它**自己打印**的「公告周期=1000ms」
——不靠常量断言，而是验真实入口的行为。
`unit.test.ts` 既有断言随默认值更新（`buildAdvert` 回落 1s、`parseAdvert` 兜底仍 30s，语义分别写清）。
回归 **126/126 全绿**（123 → 126）；`npx tsc --noEmit` 0 错误。

**仍未决 / 边界（不擅自决定）**
- 公告频率 ×30 的**长期**代价只在「1 持有者 + 1 观察者」的规模下实测过；多节点 mesh 里的转发放大未测。
- **新旧混跑**：客户端等待窗口取**观察到的最大**公告周期（既有 `max()` 规则）⇒
  只要 mesh 里还有一个 30s 的老节点，整轮发现就被拖回 30s 量级。
  本轮**没有**改这条规则（改它等于改「窗口必须覆盖一个完整公告周期」的正确性判据）。
  ⇒ **升级期内老节点会拖慢冷发现**，这是规则本身决定的，不是本轮引入的缺陷。

### 第 29 轮 — 韧性开关「推荐默认值」定案 + 跨进程口径回归

**要回答的问题**：第 27/28 轮把韧性三件套写进了代码，也把「打开到底值不值」量化了，
但**五个开关的默认值一直悬着**（§5 第 15 条）—— 默认全关 ⇒ 韧性等于没上线；默认全开 ⇒ 又会踩「陈旧命中掩盖故障」。
用户本轮拍板「定韧性开关推荐默认值」，本轮把它**落成代码默认值**（不是只写文档），
并做**跨进程口径回归**，确认「改默认值」没有把既有 Gate 数字改掉。

**定案结果（每个数字都有实测依据，第 28 轮真实 libp2p+TCP + 真实 `s00` 语料）**

| 开关 | 默认值 | 依据 | 反向考量 |
|---|---|---|---|
| `maxRetries` | **1** | 瞬时故障救回：0 次 ⇒ 成功 **0/5**；1 次 ⇒ **5/5**；2 次仍 5/5（**成功即停**）⇒ 1 是拐点 | 恒超时下每多一次就多付满一个 timeout（p95 957→1848→3056ms）⇒ **不是越大越好** |
| `maxConcurrentPerPeer` | **1** | 不限流 ⇒ **0/8 应答**（全超时）；=1 ⇒ **8/8 应答**、`rate_limit_waits=7`、p95 1486→**1506ms** | 根因是服务端 **CPU 同步全表扫描**排队（**不是网络问题**）⇒ 限流是「把全灭变成全活」 |
| `minIntervalPerPeerMs` | **0** | 并发上限=1 已把同 peer 请求**串行化** ⇒ 再加间隔无实测增益 | **第 28 轮未实测间隔 ⇒ 不给没测过的数字** |
| `resultCacheTtlMs` | **0（关）** | TTL 内**陈旧命中零错误返回旧结果**（`unanswered=false`）⇒ **掩盖上游故障**，与「失败必须显式报错」直接冲突 | 缓存确实省上游请求（6 次查询上游 4 次）⇒ 代价写进 SLA，不做默认 |
| `coalesce` | **true（开）** | 合并只作用于**在途**请求 ⇒ **无陈旧代价**；上游请求 8 → 1（搭车 7）、**8/8 应答**（p95 185ms） | 只对**并发同语义**查询生效，顺序查询不受益（但不产生错误） |

**实施方式**：默认值写进 `packages/node/src/resilience.ts` 的 5 个常量
（`DEFAULT_MAX_RETRIES=1` / `DEFAULT_MAX_CONCURRENT_PER_PEER=1` / `DEFAULT_MIN_INTERVAL_PER_PEER_MS=0` /
`DEFAULT_RESULT_CACHE_TTL_MS=0` / `DEFAULT_COALESCE=true`），
`client.ts` / `cli.ts` 统一引用 ⇒ **库 API 与 CLI 是同一套默认**，不存在两套口径。
CLI 侧 `--max-retries` 默认 1、`--max-concurrent-per-peer` 默认 1、`--min-interval-per-peer-ms` 默认 0。

**⚠️ 这是测量口径变更（必须显式标注）**
第 29 轮之前的**所有** Gate 数字（热 p95 200ms / 召回 97.50% / 字节 sweep）
都是在「不重试 / 不限流 / 不合并」口径下测的；改默认值 ⇒ **测量条件变了**，旧数字不再能直接代表新默认。
**取旧口径基线的正确做法**：改完默认值之后**不能再靠「跑一次不传开关」拿到旧口径**
——不传开关就等于用**新**默认值 ⇒ 对照变成同义反复（本轮第一次跑基线时正是这个坑）。
因此本轮给评测器加了显式开关 **`tools/eval-p2p.ts --resilience off|default`**：
`off` 把五个开关**钉死**为关闭值（重试 0 / 不限流 / 最小间隔 0 / 不缓存 / 不合并），
`default` 则不传任何开关、用代码默认值 ⇒ **两次运行同一份新代码，只差这五个开关**，对照才成立。
两次运行**串行**（避免 CPU 竞争污染 p95）。

**跨进程复测结果（真实 8 进程 / 520 条查询 / 8 域 / 三档响应模式 / k′=30；两次运行**同一份新代码**，只差这五个开关，**串行**跑）**

| 口径 | 召回 | 下行 p95（full / snippet / idscore） | 总耗时 p50 / p95 | 纯查询平面 p50 / p95 |
|---|---|---|---|---|
| 旧口径（`--resilience off`，五个开关钉死为关闭值） | **97.50%** | 159.1KB / 92.1KB / 21.5KB | 192ms / **195ms** | 188ms / **191ms** |
| 新口径（`--resilience default`，用代码默认值） | **97.50%** | 159.1KB / 92.1KB / 21.5KB | 189ms / **191ms** | 185ms / **185ms** |

⇒ **逐档一致**：召回逐位相同、字节逐位相同、p95 差异 4–6ms（噪声量级，新默认甚至略快）⇒
**既有 Gate 线不受影响**（召回降 2.50% PASS、热 p95 191ms PASS、纯平面 185ms PASS、idscore 字节 PASS；
full/snippet 字节仍超 30KB —— 与之前一致，**不是本轮引入**）。

> **这条复测能证明什么、不能证明什么（必须一起读）**
> 本次评测**几乎没有触及**新默认值本身：没有故障注入 ⇒ `maxRetries=1` 无事可做；
> 8 个域各对应不同 peer、每条查询对每个 peer 只发 1 个请求 ⇒ `maxConcurrentPerPeer=1` 的限流**永不排队**；
> 8 个域各一个 key、`Promise.all` 内没有同语义重复 ⇒ `coalesce=true` **永不搭车**。
> 所以「p95 195 → 191ms 逐档一致」证明的是**热路径没有回归（上界检查）**，
> **不是**「这组默认值在并发 / 故障场景下也便宜」。
> 重量级证据仍归第 28 轮同进程 bench（重试救回 0/5 → 5/5、限流 0/8 → 8/8、合并上游 8 → 1 等）。

> **踩过的坑（已修正，值得写下来）**：第一次跑「旧默认基线」时，是**在改完代码默认值之后**跑的，
> 而评测器不传任何韧性开关 ⇒ 用的就是**新默认值** ⇒ 那次「新旧对照」其实是**同义反复**，
> 数字当然一模一样。**基线必须显式钉死关闭值**，不能靠「改回旧代码」也不能靠「不传开关」。
> 这也是本轮给 `tools/eval-p2p.ts` 加 `--resilience off|default` 的原因：
> 口径写进结果文件的 `config.resilience`，两次运行可复核、可复现。

**取证工具保住对照能力**：`tools/resilience-bench.ts` 的「关闭基线」全部**显式钉死**成 `OFF_BASELINE`
（`maxRetries:0` / `maxConcurrentPerPeer:0` / `minIntervalPerPeerMs:0` / `coalesce:false` / `resultCacheTtlMs:0`）——
否则改了默认值之后基线会**继承新默认**，第 28 轮那批数字再也复现不出来，取证工具就失去对照能力。

**测试**：新增 4 条「默认口径回归」（`packages/node/test/resilience.test.ts`）——
① 断言 5 个默认值常量；② 不传 `coalesce` 时并发同语义查询仍只发 **1** 轮上游（默认合并开）；
③ 不传 `resultCacheTtlMs` 时第二次查询 `result_cache_hits===0` 且仍发请求（默认缓存关）；
④ 不传 `maxConcurrentPerPeer` 时查询仍进限流队列、`rate_limit_waits>=1`（默认限流开）。
回归 **123/123 全绿**（119 → 123）；`npx tsc --noEmit` 0 错误；**无协议格式变更**。

---

### 第 28 轮 — 客户端韧性开关「启用后」的实测（打开到底值不值）

**要回答的问题**：第 27 轮把韧性三件套写进了代码，但**四个开关默认全关** ⇒ 留下一个必答问题：
**打开到底值不值？** 不实测就只能给「理论上能救回」这种**不可复核**的结论。本轮把它量化。

**故障注入脚手架（仅供实测用）**

- 「第一次失败、第二次成功」这类瞬时故障**没法自然涌现**（真实抖动不可控、不可重复）⇒
  没有确定性注入就只能停在纸上谈兵。
- `packages/node/src/node.ts` 新增 `RagNodeOptions.faultInjection`，
  `mode` = `fail_first_per_nonce` / `fail_all` / `delay_all` / `reject_all`，
  默认 `undefined` = **不注入、行为与改造前逐位一致**。
- 注入计数记在 `metrics.faults_injected` ⇒ 与客户端现象**互相独立取证**
  （客户端报 5 次失败，服务端也报 5 次注入）。
- 代码注释明确「**绝不可在生产里打开**」；不设 CLI 开关，只在库 API 暴露。

**Bench（`tools/resilience-bench.ts`，六场景）**

- 每个配置一个**全新客户端节点**（限流器 / 合并器 / 缓存挂在节点上，复用会把计数带过来）。
- 每个场景先**热身**打热路由缓存（否则测的是冷发现延迟 —— 首版把冷发现混进延迟，已修）。
- 六场景：`retry-rescue` / `retry-cost` / `no-retry-on-rejected` / `rate-limit` / `coalesce` / `result-cache`。
- **不判 PASS/FAIL**（韧性没有既有 Gate 线）；输出 JSON 带 `caveat` 段显式声明口径限制。

**实测数字（真实 libp2p+TCP + 真实 `s00` 语料 78,476 chunk × 512 维，`embed_fp=7185f2b7763eacd3`；trials=5 / concurrency=8 / timeout=800ms / topic-wait=8s / cache-ttl=3s）**

| 场景 | 配置 | 结果 |
|---|---|---|
| 重试救回 | `maxRetries=0` | 成功 **0/5**（全 `error`，`unanswered=true`） |
| 重试救回 | `maxRetries=1` | 成功 **5/5**，`retries_total=5`，端到端 p50 409 / p95 443ms |
| 重试救回 | `maxRetries=2` | 成功 **5/5**，`retries_total=5` ⇒ **成功即停**，不会多试 |
| 重试成本（恒超时） | `maxRetries=0 / 1 / 2` | 成功 0/3、0/3、0/3；p95 **957 / 1848 / 3056ms**（每次尝试付满一个 timeout） |
| 显式拒答 | `maxRetries=2` | `retries_total=0`（**不重试**），peer 状态 `{ok:0, rejected:3, timeout:0, error:0}` |
| 每 peer 限流 | 不限流 | **0/8 应答**（全超时），p95 1486ms |
| 每 peer 限流 | `maxConcurrentPerPeer=1` | **8/8 应答**，`rate_limit_waits=7`，p95 **1506ms** |
| 请求合并 | 不合并 | 上游请求 **8** 个，**0/8 应答** |
| 请求合并 | `coalesce=true` | 上游请求 **1** 个（搭车 7），**8/8 应答**，p95 185ms |
| 结果缓存 | 6 次顺序查询 | 上游请求 **4** 次、命中 **2** 次 |
| 结果缓存 | 上游中途停掉、TTL 内 | 返回旧结果且**零错误**（`unanswered=false`）⇒ **陈旧命中掩盖上游故障** |
| 结果缓存 | TTL 过期后 | `errors=2`、`unanswered=true` ⇒ 故障**显式**暴露 |

**根因（必须带，否则会被误读成网络问题）**

- 服务端是 **CPU 同步全表扫描**（`corpus.topK` 单线程），s00 分片单次查询 p50 **187ms**
  ⇒ 同一 peer 上的并发查询在**服务端排队**。
- 所以「不限流 / 不合并 ⇒ 100% 超时」不是网络慢，而是**上游 CPU 被打满**。
- 由此得到本轮最重要的一条结论：**在本项目的真实约束下，限流与合并不是「加延迟换礼貌」，
  而是把「全灭」变成「全活」**（0/8 → 8/8，p95 几乎不变）。

**口径限制（写进 JSON `caveat` 段）**

- 客户端与服务端**同进程** ⇒ 服务端 CPU 工作推迟客户端定时器 ⇒ 客户端侧延迟被**高估**
  ⇒ p95 **只能用于同口径下的相对比较**，不作端到端延迟基线。
- 查询向量是确定性伪随机单位向量 ⇒ 命中条数只说明「拿到了 k 条」，**不参与召回口径**。

**顺手修掉的根因（bench 首跑「客户端零候选」的真因）**

- libp2p 3.x 的 `getMultiaddrs()` **已经自带** `/p2p/<peerId>`，bench 又拼了一次
  ⇒ 拨号地址成 `/p2p/X/p2p/X` ⇒ 客户端从未连上（症状：`server_faults_injected=0`）。
- 修法：`addrOf()` 改为 ``m.includes('/p2p/') ? m : `${m}/p2p/${peerId}` ``。

**代码改动小结**

- `packages/node/src/node.ts`：故障注入开关 + `metrics.faults_injected`。
- `packages/node/src/client.ts`：合并分支改为搭车者拿 `cloneResult(c.value)`
  （避免 leader 与 follower 共享同一可变结果对象）。
- `packages/node/test/fault-injection.test.ts`（5 条）：默认不注入 / `fail_first_per_nonce` 重试救回 /
  `reject_all` 不重试 / `fail_all` 重试救不回 / `delay_all` 超时。

**实测数字（本机真实运行）**

- `npx tsc --noEmit` ⇒ **0 错误**。
- `node --test "packages/node/test/fault-injection.test.ts"` ⇒ **5/5 通过**。
- `npm test` 全量 ⇒ **119/119**（此前基线 114/114 ⇒ 新增 5 条全绿）。
- 产物：`evalset/resilience-bench.json`（`evalset/` 按仓库约定被 gitignore，**不入库**）。

**口径纪律（本轮刻意不做的事）**

- **四个开关默认值当时未擅自决定** ⇒ 见 §5 第 15 条（**第 29 轮已由用户拍板定案并写进代码**）。
- **无协议格式变更**（请求 / 响应字段一字未动）⇒ 老 peer 与新 peer 互操作不受影响。
- **故障注入开关绝不可在生产打开**；它只是让「瞬时故障」可复现的脚手架。

### 第 27 轮 — 客户端韧性三件套（重试 / 每 peer 限流 / 请求合并 + 结果缓存）

**要回答的问题**：客户端扇出是「无脑并发打过去」的 —— 一个 peer 超时就整体拉长，
一个慢 peer 会占住连接，高 QPS 下会把上游打爆。这层韧性一直**只存在于设计里**
（§5.6「高 QPS 扇出打爆上游」），代码里没有。本轮把它补上，但**默认全关**，
不改变任何既有 Gate 数字。

**代码改动**

- 新增 `packages/node/src/resilience.ts`（纯逻辑、**不依赖 libp2p**、时钟可注入 ⇒ 可直接单测）：
  - `PeerLimiter`：每 peer 并发上限 + 最小请求间隔 + 等待队列上限；`acquire()` 返回许可；
    **队列满且需排队 ⇒ 抛 `RateLimitError`**（含 `peer` 字段），不静默丢请求；
    观测口 `activeOf(peer)` / `queuedOf(peer)`。
  - `RequestCoalescer`：`run(key, fn)` 让同 key 的并发请求**共享同一在途 promise**（返回 `{value, coalesced}`）。
  - `ResultCache`：TTL 缓存（`constructor(now = () => Date.now())` 可注入时钟）；`ttlMs <= 0` 时不写入。
  - `runWithRetry`：指数退避 `min(maxDelayMs, base × 2^(n-1))`；`maxRetries = 0` 只试一次。
  - `isRetryableStatus`：**只有 `timeout` / `error` 可重试**，`rejected`（显式拒答）不可重试。
  - `createResilienceState()` 汇总 limiter / coalescer / resultCache。
- `packages/node/src/client.ts`：
  - `QueryOptions` 新增 `maxRetries` / `retryBaseDelayMs` / `retryMaxDelayMs` /
    `maxConcurrentPerPeer` / `minIntervalPerPeerMs` / `resultCacheTtlMs` / `coalesce`（**第 27 轮时默认全关；第 29 轮已改默认，见 §4「第 29 轮」**）。
  - 新增 `queryPeerWithRetry()`：限流许可 → 单次 `queryPeer` → 必要时 `runWithRetry`；
    `RateLimitError` 转成该 peer 的 `status: 'error'` 结局（**显式失败**）。
  - 外层 `queryDomain`：结果缓存命中直接返回（记 `result_cache_hits`）；
    `coalesce` 打开时走 coalescer（搭车者记 `requests_coalesced`）；**只有成功且非搭车的结果才入缓存**。
  - 缓存 / 合并的 key `resilienceKey()` **覆盖全部语义项**（域、向量指纹、k、响应模式、超时、
    发现预算、fail-closed 开关、嵌入指纹、全部韧性开关）⇒ 不同口径不互相污染。
  - 扇出处改 `Promise.all([...candidates].map(...))`；**`queries_sent` 仍按候选数计一次**（重试不重复计入）。
- `packages/node/src/node.ts`：新增 `readonly resilience: ResilienceState`（挂在**节点**上 ⇒ 跨查询共享）。
- `packages/node/src/metrics.ts`：`ClientMetrics` / `MetricsSummary` 新增
  `retries_total` / `rate_limit_waits` / `requests_coalesced` / `result_cache_hits`，`formatMetrics()` 同步打印。
- `packages/node/src/cli.ts`：`query` 新增 `--max-retries`（第 27 轮默认 0，**第 29 轮起默认 1**）/ `--retry-delay-ms`（默认 200）/
  `--max-concurrent-per-peer`（第 27 轮默认 0，**第 29 轮起默认 1**）/ `--min-interval-per-peer-ms`（默认 0），并打印 `[resilience]` 行。
  **结果缓存 / 请求合并刻意不在 CLI 暴露**：`query` 是一次性进程，这两个开关永远命中不了 ⇒ 不给假旋钮，只在库 API `QueryOptions` 里。

**测试（新增 `packages/node/test/resilience.test.ts`，15 条）**

10 条单测：并发上限为 1 时第二个必须等；队列满抛 `RateLimitError`；最小间隔 ≥120ms；
合并共享在途 promise（`calls === 1` / `coalesced === 1`）；合并 key 用完即释放；
缓存命中 / 过期（注入时钟）/ `ttlMs <= 0` 不写；重试退避序列 `[100, 200]`；
`isRetryableStatus` 语义 + 不可重试立即停；`maxRetries = 0` 只试一次。
5 条双节点集成：结果缓存第二次查询 `queries_sent === 0` 且 `result_cache_hits === 1`；
k 不同 ⇒ 不互相污染；并发同 key 合并 ⇒ 合计 `queries_sent === 1` 且恰好一次搭车；
限流许可被占住 ⇒ 查询排队、`rate_limit_waits >= 1`（用 `queuedOf()` 轮询，不用 sleep 猜时间）；
`embed_fp` 不匹配 ⇒ `rejected`、`queries_sent === 1`、`retries_total === 0`、errors 非空、`unanswered === false`、指标不变量成立。

**实测数字（本机真实运行）**

- `npx tsc --noEmit` ⇒ **0 错误**。
- `node --test "packages/node/test/resilience.test.ts"` ⇒ **15/15 通过**。
- `npm test` 全量 ⇒ **114/114**（tests 114 / pass 114 / fail 0；此前基线 99/99 ⇒ 新增 15 条全绿）。
- CLI 端到端冒烟（真实 libp2p + TCP，两个进程）：
  `gen-corpus --domain smoke --chunks 60 --dim 64 --seed 7` ⇒ `embed_fp = f8a1c9ba37eb0c93`；
  `serve --corpus smoke=… --port 45671 --announce-interval 1000`；
  `query --domain smoke --vector … --bootstrap /ip4/127.0.0.1/tcp/45671 --k 5 --max-retries 2
  --retry-delay-ms 100 --max-concurrent-per-peer 1 --min-interval-per-peer-ms 50`
  ⇒ **成功**：candidates=1、peer ok hits=5、
  `[metrics] queries_sent=1 ok=1 … retries=0 rate_limit_waits=0 coalesced=0 cache_hits=0`、
  `content_verified=true`；`[resilience]` 行正确打印。冒烟服务端已停止（端口已释放）。

**口径纪律（本轮刻意不做的事）**

- **四个开关默认全部关闭** ⇒ 既有 Gate 数字（热 p95 200ms 等）仍是「无结果缓存、无重试、无限流」口径，**不变**。
- **重试只对 `timeout` / `error` 生效**，`rejected`（显式拒答）不重试 —— 确定答案，重试只会放大负载。
- **限流队列满 ⇒ 显式失败**（该 peer 记 `error`），不静默丢请求 —— 静默丢会制造「无人应答」的错误结论。
- **只缓存成功结果**，`unanswered` 不入缓存；返回时 `structuredClone` 一份，避免调用方改到缓存内容。
- **重试不重复计入 `queries_sent`** ⇒ `ok+rejected+timeout+error == queries_sent` 不变量成立。
- **开关默认值属运维默认，未擅自决定** ⇒ 见 §5 第 15 条。
- **无协议格式变更**（请求 / 响应字段一字未动），因此老 peer 与新 peer 互操作不受影响。

### 第 26 轮 — 冷发现 p95 首次实测（「冷 < 3s」这条 Gate 终于有数字了）

**要回答的问题**：「冷发现 p95 < 3s」这条 Gate 从 Phase 1 起就**从未被测过** ——
`tools/eval-p2p.ts` 全程走热路径（路由缓存一命中就走热路），
所以这条线既没有数字，也没有失败记录。本轮把它量出来，并裁决它与「公告周期 30s」的矛盾。

**代码改动（最小面，无协议格式变更、无默认值变更）**

- `packages/node/src/cli.ts`：`query` 新增 `--hot-cache-ttl`（默认 `DEFAULT_HOT_CACHE_TTL_MS = 5000`；
  **传 0 = 每次都重新发现 = 冷口径**），透传到 `queryDomain({ hotCacheTtlMs })`。
  目的：让「冷」这个口径可被任何调用方显式复现，而不只活在评测器里。
- 新增 `tools/cold-discovery.ts`：两个口径刻意分开 ——
  `cold-start`（每个 trial 新建**全新客户端节点**：新身份、空路由表 = 真冷启动）、
  `no-cache`（同节点连续查询 + 热缓存 TTL=0 = 缓存未命中）。
  查询向量用**确定性伪随机单位向量**（xorshift32）—— **只测发现延迟，不参与召回口径**。
  输出 JSON：`format='p2p-rag-cold-discovery'` / `format_version=1`，
  含 `config` / `gate`（`cold_p95_gate_ms=3000` + `verdict` PASS/FAIL/undetermined）/ `summaries` / `trials`。
- **踩坑**：Node 原生 TS 剥离器（`erasableSyntaxOnly`）**不接受对象字面量里跨行的嵌套三元表达式**
  ⇒ 第一次跑就报 `ERR_INVALID_TYPESCRIPT_SYNTAX`；解法是把复杂表达式抽成独立 `const`。

**三组实测（真实 `s00` 语料 / 真实 libp2p+TCP / 每组 5 trial / 本机回环，串行跑）**

| 组 | 公告周期 | 发现预算 | 冷启动发现 p50 / p95 | 候选 / 应答 | Gate（p95 < 3s） |
|---|---|---|---|---|---|
| 冒烟 | 1s | 15s | — / **1960ms**（2 trial） | 1/1、1/1 | **PASS** |
| **默认配置** | **30s** | **3s** | 3011ms / **3059ms** | **0/5 候选、0 应答、5 次硬失败** | **FAIL** |
| 默认配置（预算给足） | **30s** | **40s** | 40022ms / **40052ms** | 5/5 候选、5/5 应答 | **FAIL** |

`no-cache` 口径：默认配置 3s 预算下 p95 **3058ms**（5 次里 4 次靠 DHT provider 平面救回 1 个候选）；
预算给足时 p50 **30008ms** / p95 **39277ms**（5/5 拿到候选）。
产物：`evalset/cold-smoke.json` / `evalset/cold-default.json` / `evalset/cold-announce30s-wait40s.json`。

**机理（实测数字交叉验证，不是推断）：冷发现 ≈ 2 × 公告周期**

1. 等**首个公告**到达 ⇒ 最坏 1 个公告周期；
2. 再等**静默窗口** = `max(--settle, 观察到的最大公告周期)`（§5.4 的规则：窗口必须覆盖一个完整公告周期，
   否则订阅之后才发公告的持有者会被漏掉）⇒ 再 1 个公告周期。
   交叉验证：公告 1s ⇒ 实测 1960ms ≈ 2×1s；公告 30s 时 `no-cache` p50 **30008ms ≈ 1×30s**
   （首个公告已在手上，只等静默窗口），`cold-start` p50 **40022ms**（首个公告约 10s 后才到）。
3. **DHT provider 平面更慢**：`provideIntervalMs` 默认 **60s** + 冷节点路由表为空 ⇒
   3s 预算内两条平面都拿不到候选 ⇒ **5/5 零候选硬失败**（`errors` 逐条报出、`unanswered=true`，
   不是静默空结果）。

**裁决（口径变更，显式标注）**

- Gate「冷发现 p95 < 3s」**保留不变（不降标准）**，默认配置实测 **FAIL**。
- 这条 Gate 与「公告周期 30s」**构造上互斥**：冷发现下界 ≈ 2 × 公告周期 ⇒ 要满足 3s
  （含 RTT 余量）需 `announce_interval_ms ≲ 1.2s`。
- 两条可选修法 —— **属运维默认 / 产品 Gate 口径，未擅自决定**（见 §5 第 1 条）：
  - **修法 ①**：`serve --announce-interval` 默认值 30s → **1s**（与 `tools/eval-p2p.ts` 默认一致）
    ⇒ 冷发现 ≈2s、**Gate 转 PASS**；代价：公告频率 ×30。
  - **修法 ②**：发现预算与公告周期对齐（冷路径预算 ≥ 2×公告周期）⇒ 不再零候选硬失败，
    但冷查询变成 ~40s 级；Gate 线按「≤ 2×公告周期 + RTT」判定。
- **本轮只把矛盾量化并公开**，不改任何默认值、不改 Gate 数字。

**回归**：`npx tsc --noEmit` 0 错误；`npm test` 99/99。

---

### 第 25 轮 — 删除项目级 skill 原件，手册只留仓库内一份

**要回答的问题**：用户说「`.minimax/skills/p2p-rag-peer` 这个已经 copy 到 docs 里了，可以删除掉了」
—— 即删掉项目级 skill 原件，只保留 `docs/skill/p2p-rag-peer/` 副本。

**删除前的完整性核对（实测，不是靠记忆）**

| 文件 | 原件 vs 副本 | 结论 |
|---|---|---|
| `references/protocol.md` | SHA256 **IDENTICAL** | 一致 |
| `references/troubleshooting.md` | SHA256 **IDENTICAL** | 一致 |
| `SKILL.md` | DIFFER：副本比原件**多 4 行头部说明块** + 脚本路径改成 `docs/skill/p2p-rag-peer/scripts/embed-query.ts` | 副本内容**完整，无缺失** |
| `scripts/embed-query.ts` | DIFFER：两份各自自洽（副本里 `../../../../packages/node/src/embed.ts` 上溯 4 层 = 仓库根，路径正确） | 副本**可独立运行** |

⇒ 副本已是超集，删除原件**不丢任何信息**。

**本轮落点**

| 项 | 内容 |
|---|---|
| 删除 | `.minimax/skills/p2p-rag-peer/`（4 文件）+ 空目录 `.minimax/skills/`、`.minimax/`（已从工作区移除，并从 git 索引删除） |
| 手册头部 | `docs/skill/p2p-rag-peer/SKILL.md` 的 4 行说明块改为「本文件是唯一一份」，删掉「原件在 `.minimax/…`」「两份须同步」「原件优先」等已失效表述 |
| 引用修正 | `README.md`（顶部导读 + 目录树 + 文档索引表）、`README.zh-CN.md`（同 3 处）、`CONTRIBUTING.md`（目录表 + 「两份须同步」段落）、`docs/experiments.md`（第 4 行）、`.github/ISSUE_TEMPLATE/config.yml`（手册 URL 改指 `docs/skill/…`） |
| 进度记录 | 本条目 + 头部「最后更新」+ §1 阶段表相关行改为「原件已删、只留 docs 一份」 |

**已知副作用（必须让用户知道）**

- 删除项目级 `.minimax/skills/` 后，MCode 在本项目**不再自动发现/装载 `p2p-rag-peer` skill**
  （本会话 `available_skills` 里列出的那个就是它）。
- 手册本身**没有丢**：仍在 `docs/skill/p2p-rag-peer/`，人可读，Agent 也可按路径直接读文件；
  丢的只是「不用指路就自动挂载」这一层便利。
- 历史轮次条目里出现的 `.minimax/skills/…` 路径**按历史记录保留不改**（那是当时事实）。

**回归**：`npx tsc --noEmit` 0 错误、`npm test` 99/99 —— 本轮只动文档与文件位置，
`docs/` 与 `.minimax/` 下的 `.ts` 本就不在 tsconfig `include` 内，代码面零影响。

**本轮无代码逻辑改动、无协议口径变更、无实测数字变更。**

---

### 第 24 轮 — 开源工程化收尾（取模型唯一入口 / 路径参数化 / CI / 社区文件 / v0.1.0）

**要回答的问题**：用户问「还有什么没有做？」，盘点出公开库自身的欠债清单，随后指令
「按照建议顺序开始执行」—— 按 6 步顺序逐条落地。

**第 23.5 轮盘点出的欠债清单**（本轮逐条处理）：无 CI、无取模型脚本、yanbao 路径硬编码、
无 tag/release、无社区文件、Discussions 关、冷发现未测（本轮仍未测）。

**本轮 6 步与落点**

| 步 | 内容 | 落点 |
|---|---|---|
| ① | 取模型脚本（唯一入口） | `tools/fetch-model.ts`：6 个文件各自钉死 SHA256 + 端点回退 + 幂等 + **实跑自检**；README 双语给出唯一入口 |
| ② | yanbao 路径参数化 + 洗本机绝对路径 | `tools/py-contract/paths.py`（新增）+ 5 个 Python 工具改造 + `docs/` 5 处本机路径 |
| ③ | CI 门禁 | `.github/workflows/ci.yml`：`tsc` + `npm test` + Python 契约 + **yanbao 实时差分** job |
| ④ | 社区文件 | `SECURITY.md` / `CONTRIBUTING.md` / `CODE_OF_CONDUCT.md` / issue 模板 / **Discussions 开启** |
| ⑤ | 版本与发布 | 版本号 0.0.1 → **0.1.0**（`package.json` + `package-lock.json` 根节点 + `packages/node/package.json`），打 tag `v0.1.0` + GitHub release |
| ⑥ | 进度记录 | 本条目 + 头部「最后更新」+ §1 阶段表新增一行 |

**① 取模型脚本的关键事实（实测）**

- 上游权重源 = `Xenova/bge-small-zh-v1.5` 的 **fp32** `onnx/model.onnx`（94,851,877 B）；
  **BAAI 官方仓没有 `onnx/` 目录**（实测 404）⇒ 量化/fp16 变体产出的向量与语料快照对不上，
  正是本项目要防的「同一指纹、不同含义」的静默故障。
- 端点回退顺序 `HF_ENDPOINT` → `huggingface.co` → `hf-mirror.com`，**逐文件回退 + 成功端点粘性**；
  本机直连 `huggingface.co` **超时**，靠 `hf-mirror.com` 兜住。
- 自检（默认开）：用定案嵌入口径跑探针文本 `'p2p-rag 模型自检探针 2026'`，
  比对向量 sha256 `1dd8e420b8ed01692b06339be0c051e276bba743718562223f0b6a91da838046`（dim=512）
  与 `embed_fp` `7185f2b7763eacd3`，**全对才算就绪**，任一不符退出码 1。

**② 路径参数化的口径决定**

解析优先级 = **命令行参数 → 环境变量 → 仓库同级目录 `<父目录>/yanbao-mcp`**；
**显式指定的路径无效时直接报错，不静默回退**（用户点名了 A 目录却悄悄读 B 目录，比报错难查得多）。
解析不到 ⇒ 显式报错 + `missing_hint()` 提示三种配法。

**本轮产出**

| 文件 | 状态 | 作用 |
|---|---|---|
| `tools/fetch-model.ts` | 新建 | 取模型的唯一入口（零第三方依赖，Node 内置 fetch/crypto/fs） |
| `tools/py-contract/paths.py` | 新建 | yanbao 仓库根 / SQLite 路径的唯一解析入口 |
| `tools/export_corpus.py` | 更新 | 删掉硬编码路径常量；新增 `--yanbao-root` / `--db` |
| `tools/py-contract/make_fixtures.py` / `diff_live.py` | 更新 | 同上；`diff_live.py` 补 `--yanbao-root`（此前调用的是旧签名，不改会直接 TypeError） |
| `tools/diagnose_vector_text.py` / `diagnose_vector_granularity.py` | 更新 | 同上 |
| `.github/workflows/ci.yml` | 新建 | 两个 job：`test`（门禁）与 `live-diff`（克隆公开仓 `openroc/py-yanbao-mcp` 做实时差分） |
| `SECURITY.md` / `CONTRIBUTING.md` / `CODE_OF_CONDUCT.md` | 新建 | 私下报告漏洞的渠道与范围界定 / 开发与硬规矩 / 社区准则（Contributor Covenant 2.1） |
| `.github/ISSUE_TEMPLATE/*.yml` | 新建 | bug / feature 两条表单 + `config.yml`（指向 Discussions 与手册） |
| `README.md` / `README.zh-CN.md` | 更新 | CI 徽章 + 「社区」章节 |
| `package.json` / `package-lock.json` / `packages/node/package.json` | 更新 | 版本 0.0.1 → 0.1.0（**只改版本号，不改任何依赖**） |

**口径纪律**：本轮**未改任何协议口径、未改任何既有核心逻辑、未改任何实测数字**；
新增代码全部在 `tools/`（工具层）。CI 的 `live-diff` job 只做**只读**比较，
对 `yanbao-mcp` 仓库**不做任何修改**（它仍是语料工厂与中心化基线）。

**实测（本轮实跑，非估计）**

| 项 | 命令 | 结果 |
|---|---|---|
| TypeScript 类型检查 | `npx tsc --noEmit` | 0 错误 |
| TS 全量测试 | `npm test` | **99/99 pass, 0 fail** |
| Python 契约测试 | `npm run test:py` | **9/9 OK** |
| 切块实时差分 | `python tools/py-contract/diff_live.py --cases 50 --seed 42` | 50 组随机语料与 yanbao 真实切块器**逐块一致** |
| fixture 重生成 | `python tools/py-contract/make_fixtures.py --yanbao-root …` | 3 个 fixture **逐字节不变**（git 无 diff） |
| 导出冒烟 | `python tools/export_corpus.py --out … --fake 20` | 20 chunk / 20 vector，exit 0 |
| 失败模式（无效 root） | `--yanbao-root <不存在目录>` | **显式报错 + exit 1**（不静默降级） |
| 失败模式（无效 db） | `--db <不存在的 .db>` | **显式报错 + exit 1** |
| 取模型（已有快照） | `node tools/fetch-model.ts --verify-only` | 6 文件哈希全一致 + 自检通过，exit 0 |
| 取模型（全新下载） | `node tools/fetch-model.ts --out .probe/model-test` | 90.5 MB / 4s，自检通过（临时目录已回收） |

**CI 实跑结果（远端，非本地推断）**：`main` 与 tag `v0.1.0` 两次运行**均 success**；
两个 job（`typecheck + tests` / `live chunk diff (yanbao)`）全绿 —— 即「克隆公开 yanbao 仓做 100 组实时差分」
这条路在 ubuntu 上**确实跑得通**（本机是 Windows，未验证过 ubuntu 上的行为）。

**仍未做 / 仍未测**：**冷发现**（节点冷启动后互相发现）本轮仍未测；Tier1 隐私层、跨 NAT、
capability token、≥50 节点规模化依旧未做（见 §1 阶段表）。

---

### 第 23 轮 — 发布为 GitHub 公开库

**要回答的问题**：用户要求「发布到 github 上，作为公开库」。

**公开前三项决定（用户拍板）**

| 项 | 决定 |
|---|---|
| 仓库名 | `libp2p-rag`（`openroc` 账号下该名未被占用） |
| 许可证 | **MIT**（此前仓库无 LICENSE，等于「保留所有权利」） |
| `libp2p-notes/` | **保留并补许可声明**（不删除） |

**公开前敏感信息审计（实测，非估计）**

| 审计项 | 方法 | 结果 |
|---|---|---|
| 密钥 / token | 全仓正则扫描 `sk-` / `ghp_` / `github_pat_` / `api_key` / `password` / `token=` | **0 命中** |
| 真实研报语料 | 检查 `fixtures/chunk-{parity,fuzz}.json` 样本文本 | 全部是**固定 seed 的合成文本**（公司营收/产能等模板句），**不含真实研报原文** |
| 大文件入库 | `git ls-files` 逐文件体积 + 顶层目录统计 | 已跟踪最大文件 `docs/p2p-rag-design.md` 117 KB；**`.git` 仅 0.7 MB** |
| 语料与模型 | `corpus/`（含 592,354 chunk 真实语料）与 `models/`（94.8 MB ONNX） | 已在 `.gitignore` 中，**未入库** |
| 提交历史 | `git rev-list --objects --all` | 无历史遗留大文件 |

**本轮产出**

| 文件 | 状态 | 作用 |
|---|---|---|
| `LICENSE` | 新建 | MIT 全文，Copyright (c) 2026 openroc |
| `NOTICE.md` | 新建 | 第三方出处声明：`libp2p-notes/` 三个文件的上游来源与 MIT OR Apache-2.0 归属；运行时依赖许可一览（libp2p / @huggingface/transformers / typescript）；模型权重不入库说明 |
| `libp2p-notes/gossipsub-v1.1.md` | 更新 | 顶部加 HTML 注释形态的上游拷贝声明（含来源 URL） |
| `libp2p-notes/gossipsub-index.ts` | 更新 | 顶部加 JSDoc 形态的上游拷贝声明（不改动原有 `@packageDocumentation` 块内容） |
| `libp2p-notes/kad-dht-README.md` | 更新 | 顶部加 HTML 注释形态的上游拷贝声明 |
| `package.json` | 更新 | 新增 `"license": "MIT"` |
| `README.md` / `README.zh-CN.md` | 更新 | 各加一节 **License / 许可证**；目录结构块补 `libp2p-notes/`、`LICENSE / NOTICE.md` 两行 |
| `docs/progress.md` | 更新 | 本条目 + 头部「最后更新」+ §1 阶段表新增一行 |

**口径纪律**：本轮**未改任何代码逻辑、未改任何协议口径、未动任何实测数字**；
三个 `libp2p-notes/` 文件只加头部声明，**正文逐字未动**（`kad-dht-README.md` 原本就带上游 `# License` 段，保留）。

**回归**：`npx tsc --noEmit` 0 错误；`npm test` 99/99。

---

### 第 22 轮 — README 改英文 + 保留中文版

**要回答的问题**：用户要求「把 readme 改成英文，并且保留中文版本」。

**方案**：`README.md` 改为英文版（主文件，面向对外读者）；中文版**另存**为 `README.zh-CN.md`
（内容与英文版一致，仅语言不同）。两份**同源维护**：英文版顶部给出语言切换链接，
中文版顶部给出反向链接。

**本轮产出**

| 文件 | 状态 | 作用 |
|---|---|---|
| `README.md` | 覆盖重写为英文（265 行） | 能做什么 / 快速开始 / 命令行参考 / 嵌入口径 / 目录结构 / 文档索引 / 开发 / 已知边界；顶部加语言切换行；文档索引表新增「语言」列 |
| `README.zh-CN.md` | 新建（252 行，中文版完整副本） | 原中文 README 原文保留；顶部加「中文 / English」切换行；文档索引表上方标注「下表文档均为中文」 |
| `docs/experiments.md` | 更新（第 4 行） | 注明 README 有英文/中文两份且内容一致 |
| `docs/progress.md` | 更新 | 本条目 + 头部「最后更新」+ §1 阶段表新增一行 |

**翻译纪律**

- **标识符逐字保留**：`chunk_id` / `embed_fp` / `chunker_fp` / `PROTOCOL_ID` / 错误码 /
  CLI 参数名 / 默认值（30000ms、1500ms、3000ms、512、2000、99/99 等）一律不改写；
- **实测数字逐字搬运**，未重跑评测、未改任何口径；
- **硬口径原文保留**：「不允许 `hits=[]` 且 `errors=[]` 的静默空结果」、「看不见 ≠ 没有」；
- **占位符告警保留**：`<A>` / `<peerId>` 不可照抄的提醒照原意译出；
- `docs/` 下其余文档（results / caveats / experiments / progress / design / contracts / skill 手册）
  **保持中文不译**，仅在 README 索引表里用「语言」列标明。

**回归**：无代码逻辑改动；`npx tsc --noEmit` 0 错误；`npm test` 99/99。

---

### 第 21 轮 — peer 侧接入手册搬进项目内可读位置

**要回答的问题**：用户要求「把 SKILL.md 移到本项目内」。

**先查清事实**（避免把不存在的文件搬来搬去）：

| 检查项 | 结果 |
|---|---|
| `.minimax/skills/p2p-rag-peer/SKILL.md`（仓库根下） | **本来就在本项目内**（仓库根下的 `.minimax/skills/`），且 4 个文件**全部已 git 入库**（`1d50363` 加入，`e7ab55c` 修改）|
| 用户级 skills 目录（`<用户主目录>/.minimax/skills`） | 只有 hithink-finance / proxy-harvester / wind-*，**无** p2p-rag-peer |
| Agent 级 `agents/*/skills`、plugins、scratchpads/tmp/captures | **均无** p2p-rag-peer 副本 |

⇒ 项目外没有第二份可搬。向用户澄清后选定方案：**整包复制到 `docs/skill/`，原件保留**
（原件是 MCode 自动发现的位置，移走模型侧就不再加载）。

**本轮产出**

| 路径 | 说明 |
|---|---|
| `docs/skill/p2p-rag-peer/SKILL.md` | 手册副本；顶部加「项目内副本 / 原件在 `.minimax/skills/` / 两份须同步维护」说明块；脚本调用路径改为副本位置 `docs/skill/p2p-rag-peer/scripts/embed-query.ts` |
| `docs/skill/p2p-rag-peer/references/protocol.md` | 协议参考副本（内容未改）|
| `docs/skill/p2p-rag-peer/references/troubleshooting.md` | 踩坑清单副本（内容未改）|
| `docs/skill/p2p-rag-peer/scripts/embed-query.ts` | 查询向量脚本副本；仅改文件头用法注释里的路径 |

**实跑验证（副本必须真能跑，不能只看着像）**

```
node packages/node/src/cli.ts gen-corpus --domain t --out .probe/tc --chunks 2 --dim 512   → exit 0
node docs/skill/p2p-rag-peer/scripts/embed-query.ts --corpus .probe/tc --text "住宿标准是多少" --out .probe/q-t.json
  → [embed-query] 源语料 … dim=512 embed_fp=989c6ed374d31491 / 已写出 … dim=512 embed_fp=989c6ed374d31491   exit 0
```

关键点：副本的 `import '../../../../packages/node/src/embed.ts'` 与 `repoRoot` 推导**深度恰好相同**
（`.minimax/skills/p2p-rag-peer/scripts/` 与 `docs/skill/p2p-rag-peer/scripts/` 都是 4 层），
所以不需改导入语句；默认 `--model-dir` 仍解析到 `<仓库根>/models/bge-small-zh-v1.5`。

**同步维护风险（明示）**：现在同一份手册有两份，**改原件必须同步改副本**（或反之），
否则两处命令路径会漂移。已在副本顶部、README 文档索引表、`docs/progress.md` 三处写明。

**回归**：无代码逻辑改动；`npx tsc --noEmit` 0 错误（tsconfig `include` 只覆盖 `packages/**` 与 `tools/**`，
`docs/` 下的副本脚本不参与类型检查 —— 这一点本身是个盲区，脚本靠实跑验证）；`npm test` 99/99。

---

### 第 20 轮 — README 重构（功能与用法留在 README，其余进 docs）

**要回答的问题**：用户要求「更新 README，README 主要介绍软件功能和怎么使用，其他内容放到 docs 里面」。
复核发现原 README 有 **1002 行**，混杂了三类完全不同的内容 ——

| 类别 | 原 README 位置 | 去向 |
|---|---|---|
| ①软件功能与用法 | 能力表 / 快速开始 / 命令参考 / 嵌入口径 | **留在 README**（并重写为按「能做什么 → 怎么跑 → 命令参考」组织）|
| ②每轮开发进展与实测数字 | 「现状（各轮进展）」/「Phase 实测数字表」 | → `docs/results.md`（新建）+ 进展表本身留在 `docs/progress.md`（本文件）|
| ③实验/评测流程与口径陷阱 | 「Phase 1/2 评测流程」/「重要提醒」 | → `docs/experiments.md`（新建）+ `docs/caveats.md`（新建）|

**本轮产出**

| 文件 | 状态 | 作用 |
|---|---|---|
| `README.md` | 覆盖重写（13373 B，1002 行 → 245 行） | 能做什么（能力表）/ 快速开始（demo 一条命令、手工两节点、发查询、自带语料接入）/ 命令行参考（node 与 core 两侧子命令 + 关键参数语义表）/ 嵌入口径 / 目录结构 / 文档索引 / 开发命令 / 已知边界 |
| `docs/results.md` | 新建（16584 B） | 各阶段实测数字汇总：Phase 1 实测（召回三口径 / 延迟 / 字节 sweep）、Phase 2 降级召回、投毒抵抗（`full` 模式）、降级响应模式投毒、整域被控、真实语料规模 |
| `docs/caveats.md` | 新建（14557 B） | 口径陷阱：报数必带口径（召回三口径 / 字节模式 + k′ / 投毒攻击面 + 响应模式 / `format_version` 变更 / 条目比例 vs 查询比例）、「看不见 ≠ 0」、fail-closed 适用边界（三条判据 + 两个前提 + 整域被控退化）、操作红线、嵌入与切块口径、尚未实测项 |
| `docs/experiments.md` | 新建（11641 B） | 开发者向实验手册：常用命令速查、真实语料快照导出、Phase 1 评测集与嵌入定案、Phase 2 复制 R≥2、降级召回实测、投毒抵抗实测、评测器选项速查与 `format_version` 变更史、评测产出物清单 |
| `docs/progress.md` | 更新 | 本条目 + 头部「最后更新」+ §1 阶段表新增一行 |

**口径纪律（本轮未改任何数字）**

- 所有实测数字**逐字搬运**，未重跑评测、未重新计算、未改口径；
- 搬运过程中发现**一处既有数字不一致**（不是本轮引入）：字节 sweep 表记 `idscore` k′=3 = 5.5KB，
  而设计文档 §7.4 的 prose 段写 5.7KB（另一套更早一轮的数：k′=3 = 5.7 / 12.7 / 17.9KB）。
  ⇒ **不擅自判定谁对**，在 `docs/caveats.md` §1.2 显式标注「引用字节数必须注明来源与轮次，两套数字不可混用」。
- README 中**保留了「切勿照抄文档里的占位符」的告警**（第 19.1 轮事故的教训），
  并明确 `--bootstrap` **不必带 peer id**。

**回归**：`npx tsc --noEmit` 0 错误；`npm test` 99/99（与第 19 轮基线一致，本轮无代码改动）。

---

### 第 19 轮 — 第三方 peer 自带语料接入（补齐仓库缺失的通用导入路径）

**要回答的问题**：用户问「其他 peer 想部署自己的 serve（不是 yanbao，是其他 RAG）应该如何一步一步配置」。
复核源码后确认一个**结构性缺口**：仓库里把「自有语料」变成合规快照的路径只有两条 ——
`tools/export_corpus.py`（**只吃 yanbao-mcp 的 SQLite**，外部 peer 没有这个库）与
`gen-corpus`（**只产合成语料**，测拓扑用）。也就是说外部 peer 想挂自己的 RAG 语料，
**没有任何受支持的路径**；手写 `manifest.json` / `chunks.jsonl` 极易踩三类坑
（`chunk_id` 算错、`embed_fp` 对不上、切块参数缺失），其中两类会让节点**直接拒绝启动**。

**本轮新增（不改协议、不改既有核心口径）**

| 文件 | 作用 |
|---|---|
| `packages/node/src/import_corpus.ts` | 通用导入库：`buildSnapshot` / `readRecordsFile` / `readDocsDir` / `writeSnapshot` / `normalizeVector` |
| `packages/node/src/cli.ts` | 新增子命令 `import`（`--records` 或 `--docs` 二选一），并新增 `--embed-*` / `--chunk-size` / `--chunk-overlap` / `--model-dir` / `--limit` |
| `packages/node/test/import_corpus.test.ts` | 单测 10 条（chunk_id 重算 / embed_fp 推导 / 维度校验 / 归一化 / 警告语义 / 空语料 / limit） |
| `.minimax/skills/p2p-rag-peer/SKILL.md` | 新增 §9「第三方 peer 自带语料接入（一步一步）」+ 命令表/决策表/语料来源表补行 |
| `.minimax/skills/p2p-rag-peer/references/troubleshooting.md` | 新增 G 段 7 条实测坑 |

**导入口径（写死在库里，不给「手工指定 id/fp」的口子）**

- `chunk_id` **一律**由 `chunkId(domain, normalizeText(text), embed_fp)` 重算，不接受外部给定。
- `embed_fp` **一律**由 `embedFp(model|version|quant|dim|norm)` 推导，不接受外部给定
  ⇒ 名义与实际口径不会脱节。
- `chunker_fp` **一律**由 `chunkerFp(chunk_size, chunk_overlap)` 推导。
- 向量必须 L2 单位向量：超差时**显式归一化**并把偏差写进 `manifest.warnings`。
- 写盘后**按服务端加载路径重新读一遍自检**（`loadCorpus` + `verify`），不自检就交付 =
  把可能不自洽的快照推给别人踩坑 ⇒ 自检不过直接报错退出。
- **诚实边界**：records 模式**不重新切块**，`chunk_size/chunk_overlap/chunker_fp` 只是
  「导入方声明值」，工具无法校验 ⇒ 明确写进 `manifest.warnings`，不假装已验证。

**实测（真实第三方语料，8 组端到端）**

| # | 场景 | 结果 |
|---|---|---|
| 1 | `import --records`（自家 `acme-embed-v1`，dim=4，5 条记录带向量） | `chunks=5 vectors=5 embed_fp=445fe3934d249c19 chunker_fp=2516221db794a5d9`，自检通过（exit 0） |
| 2 | `import --docs`（2 个中文 .md + 本地 bge 模型补向量） | `chunks=2 vectors=2 embed_fp=**7185f2b7763eacd3**` ⇒ 与 `corpus/yanbao-reports` **同一指纹** |
| 3 | `verify` 导入产物 | `chunks=3 embed_fp_mismatch=0 id_mismatch=0 chunker_fp_mismatch=false manifest_mismatch=0`（exit 0） |
| 4 | serve 第三方语料 + 查询 | `routePeers=1 candidates=1` → `ok hits=3`，`#1 score=1.0000 receipt=true content_verified=true`（exit 0） |
| 5 | serve 导入的 docs 语料 + `embed-query.ts` 查询 | `ok hits=2`，`score=0.4672 / 0.3765`，`receipt=true content_verified=true`（exit 0） |
| 6 | 客户端**挂同指纹**本地语料查第三方域 | 公告**未被丢弃**，`candidates=1`，`ok hits=2` ⇒ 同指纹即可跨 peer 发现 |
| 7 | 客户端挂**异指纹**本地语料查第三方域 | `[pubsub] 丢弃公告：embed_fp 不匹配` → `candidates=0` + `[error] 域 … 没有可用 peer` + `unanswered=true`；**加 `--embed-fp` 也一样被丢** |
| 8 | 服务端指纹不符 / 无向量语料 | `rejected hits=0 embed_fp_mismatch: …` / `rejected hits=0 no_vectors: …`，均带 `[error]`，**不静默空结果** |

补充实测（前一轮已跑，本轮复用结论）：manifest 缺 `chunker_fp/chunk_size/chunk_overlap`
⇒ **serve 拒绝启动**（`manifest 与实际内容不一致：缺少切块参数`，exit 1）；
一个节点可同时持**不同嵌入模型**的两个域（`acme-rag-v1` + `globex-rag-v1`）互不干扰。

**本轮得出的三条硬约束（已写进 SKILL §9 与 troubleshooting G 段）**

1. **快照必须自洽**：缺切块参数 ⇒ 拒绝启动；`chunk_id` 不对 ⇒ 拒绝启动（`--allow-inconsistent-corpus` 生产绝不可开）。
2. **跨 peer 检索的前提是 `embed_fp` 一致**：客户端本地语料的 `embed_fp` 集合会**过滤掉**异指纹持有者的公告，
   `--embed-fp` 只进请求体、**绕不过**这个过滤 ⇒ 查不同嵌入模型的域时客户端**不能挂异指纹本地语料**。
3. **无向量语料显式拒答**（`no_vectors`），不返回 `hits=[] 且 errors=[]` 的静默空结果。

**本轮未做 / 未改**
- **未改协议字段、未改 `packages/core`、未改 `packages/node/src/{node,client,advert,protocol}.ts` 的任何口径**；
  新增代码只在 `import_corpus.ts` 与 CLI 的 `import` 子命令。
- 未做：跨 NAT / relay v2、capability token 授权、规模化 —— 这些仍没有可写的事实。
- 临时诊断脚本与造出来的第三方语料都放在 `.probe/`（**不进交付物**），本轮结束时已回收本轮新增的脚本与产物。

**回归**：`npx tsc --noEmit` **0 错误**；`npm test` **99/99 全绿**（新增 10 条导入单测，其余 89 条逐位不变）。

---

### 第 19.1 轮 — 文档 bootstrap 占位符事故（真实用户踩中并修掉）

**触发**：用户照着 SKILL.md 的示例跑 query，**原样抄下了占位符** `--bootstrap /ip4/127.0.0.1/tcp/9101/p2p/<A>`，
结果 libp2p 报 `Please pass a multibase decoder for strings that do not start with "1" or "Q"` ⇒ 两个 bootstrap 全拨号失败
⇒ `routePeers=0 dhtPeers=0 candidates=0` ⇒ `[error] 域 shared 没有可用 peer` ⇒ `unanswered=true`。

**根因**（不是 bug，是文档缺陷）：文档用 `<A>` / `<B>` 表示「待填的 peer id」，但尖括号内容**不是合法 peer id**，
读者照抄即必然失败；且文档没给出「peer id 从哪来」的抓取路径。

**实测结论（可写进操作手册的新事实）**：`--bootstrap` **不必带 peer id** ——
`/ip4/127.0.0.1/tcp/9101` 即可正常拨号、发现与检索（实测 `routePeers=2 dhtPeers=2 candidates=2`、`hits=3`、`unanswered=false`）；
带完整 `/p2p/<真实 peer id>` 同样可行，peer id 取自 serve 启动日志的 `[node] peer=...` 行。

**本轮改动（纯文档 + 一条 gitignore）**
- `SKILL.md` §2.2 / §3.2 / §9：bootstrap 示例全部去掉占位符，改为不带 peer id 的写法，并加「怎么写 bootstrap」提示块
  （含「切勿照抄占位符」与失败症状）。
- `references/troubleshooting.md`：新增 **A3b**（占位符导致 multibase 解不开 ⇒ `candidates=0`），
  F 段自检序列的 bootstrap 同步去占位符。
- `README.md` 两处 `--bootstrap …/p2p/<peerId>` 改为 `/ip4/127.0.0.1/tcp/9001`，并加同一句提示。
- `.gitignore`：补 `.demo-run/`（端到端演示产物，29 MB；此前未忽略，会把 3 份 10 MB 的 `chunks.jsonl` 带进首次提交）。
- **未改任何源码**，未改协议与既有口径。

**顺带的验证**：本次为该仓库 `git init` + 首次提交（69 文件 / 24152 行，提交号 `1d50363`，分支 `main`，未配 remote、未推送）。

**回归**：本轮只改文档与 `.gitignore`，未触碰 `packages/**` ⇒ `npm test` 99/99 与 `tsc --noEmit` 0 错误沿用上一轮结果，未重跑。

---

### 第 18 轮 — peer 侧接入 Skill 文档（Agent 如何作为 peer 使用这个网络）

**要回答的问题**：协议、CLI、校验语义在文档里已经写全了，但「一个 AI Agent 要怎么真正作为一个 peer
接入这个 P2P RAG 网络」这件事散落在设计文档与源码注释里，没有一份可以照着做的操作手册。
本轮把这条路径固化成一个**项目级 skill**。

**落点**：`<仓库根>/.minimax/skills/p2p-rag-peer/`（项目级；按 `skill-creator` 的三问判定，
本能力只在本项目相关 ⇒ 不入用户级、不入 Agent 私有）

| 文件 | 作用 |
|---|---|
| `SKILL.md` | 主文档：能力边界 → 决策表（我想做什么 → 跑哪条命令）→ 持有者（serve）流程 → 查询者（query）流程 → 响应模式取舍 → 副本组与 fail-closed 语义 → **输出逐行解读表** → 故障速查表 |
| `references/protocol.md` | 长参考：两个平面、`SearchRequest`/`SearchOk` 字段表、六个错误码、`Advert` 字段表、`embed_fp`/`chunker_fp`/`chunk_id` 的计算式、嵌入口径定案、发现与合并、fail-closed 三条判据 |
| `references/troubleshooting.md` | 长参考：发现类 / 口径类 / 副本类 / 安全边界 / Windows 命令层面，逐条「症状 → 原因 → 处置」 |
| `scripts/embed-query.ts` | **真实语料**的查询向量生成器（从 manifest 取 `dim`+`embed_fp`，本地 ONNX 嵌入文本，写出 `{vector, embed_fp, dim}`） |

**为什么要有 `scripts/embed-query.ts`**：`gen-vector` 只适用于 `gen-corpus` 生成的合成语料
（真实语料目录里没有 `query-vectors.json`，跑它会得到一句明确报错）；而真实研报语料的向量是
Python 侧 sentence-transformers 产出的，查询方必须用**同一口径**产出查询向量，
否则服务端以 `embed_fp_mismatch` 显式拒答 —— 即设计 §5.1 点名的头号静默故障源。
该脚本**不自己编 embed_fp**，一律从语料 `manifest.json` 读。

**实测（脚本路径）**

```
node .minimax/skills/p2p-rag-peer/scripts/embed-query.ts \
  --corpus corpus/yanbao-reports \
  --text "新能源装机容量增长" --out .demo-run/q-real-test.json
→ [embed-query] 源语料 …：domain=yanbao-reports dim=512 embed_fp=7185f2b7763eacd3
→ [embed-query] 已写出 … dim=512 embed_fp=7185f2b7763eacd3     （exit 0）
```

模型目录走默认绝对路径解析（`<repo>/models/bge-small-zh-v1.5`），跑通即证明
「相对路径被当模型名去远程解析」这个坑在脚本里已被规避。

**口径要点（写进 skill，不含糊）**
- 本项目**只有 CLI**，无 Web UI、无 MCP server 封装（Phase 3 才规划，未实现）。
- `serve` 是常驻进程；`query` 是**一次性**进程，跑完即退。
- `embed_fp` 不匹配 ⇒ 服务端**显式拒答**（`embed_fp_mismatch`），不是静默空结果。
- `replica_group` 是**内容组标识**不是副本序号（填 `s00@r0` 会让组内只剩 1 个成员 ⇒ 比对永不触发）。
- 客户端发现必须等**稳定窗口** = `max(--settle, 观察到的公告周期)`，不能一收到第一条公告就返回。
- 同机多副本必须 `--ip-colocation-penalty off`（默认已是 off）。
- 降级模式（`snippet`/`idscore`）**没有内容级防线**；只有 `full` 才有 `content_verified=true`。
- 整域被控下 fail-closed 退化为 fail-open（第 17 轮结论）⇒ peer 侧**不能假设「副本交叉比对一定有效」**。
- `--allow-inconsistent-corpus` 生产绝不可开。

**本轮未做 / 未改**
- **未改任何代码逻辑，未改任何协议口径**（只新增 skill 目录下的文档与一个独立脚本）。
- skill 里的命令与参数全部来自本轮对 `packages/node/src/{cli,client,node,protocol,advert,embed}.ts`
  与 `packages/core/src/contract.ts` 的逐行复核，以及此前实跑验证过的命令。
- skill **未**覆盖：Phase 3 的 MCP 封装、capability token 授权（设计 §5.3 仍是纸面）、
  跨 NAT / relay v2、规模化部署 —— 这些都还没有可写的事实。

**回归**：`npx tsc --noEmit` **0 错误**（skill 脚本在 `tools/**` 之外，单独用 `node` 实跑验证；
未改动 `packages/**` 与 `tools/**` 任何文件，故 `npm test` 89/89 不受影响）。

---

### 第 17 轮 — 整域被控攻击面：fail-closed 三条判据在「无诚实副本可对照」时退化

**要回答的问题**：前几轮的攻击面都是「16 个持有者里 1 个恶意（6.25%）」，最坏情况也只是
**域内还有一份诚实副本可对照**。但如果攻击者拿下了**整个域**（同一域 2/2 副本全恶意），
跨副本交叉比对还剩什么？本轮把攻击面放大到这一档，实测 fail-closed 的三条判据是否还成立。

**工具改造（2 处，向后兼容）**

1. `tools/eval-p2p.ts`（`format_version` v8 → **v9**）：
   - `--malicious-replica` 改为接受**逗号分隔多份**（如 `0,1`），去重排序；`Args.maliciousReplica: number` → `maliciousReplicas: number[]`。
   - 分片副本分配与 `isMalicious` 判定同步改；**旧的单值用法完全不变**。
   - 启动日志：副本数 == 恶意副本数时追加「⚠ **整域被控**：该域没有诚实副本可对照，跨副本交叉比对在这块域上必然失效」。
   - 汇总新增 `config.malicious_replicas`（保留 `config.malicious_replica` = 第一份做兼容）、`poison.malicious_replicas`、`poison.whole_domain_compromised`。
2. `tools/poison-report.ts`（`format_version` v1 → **v2**）：
   - 逐档明细打印**被攻陷副本号列表**；命中「整域被控」时追加「场景口径」说明段。
   - 报告新增 `format_version_note`。

**实测（每档 520 条查询 / 16 个 `serve` 进程 / 真实语料 / 真实 libp2p+TCP，串行跑，共 5 轮；
复用第 16 轮已生成的恶意语料 `corpus/shards-poison/{text-head,vector,forge}/s00`，**未新造语料**）**

| 档位 | 模式 | 投毒项/总条目 | 全体口径 | 目标查询口径 | 中招查询 | 被标记 | 剔除 | 召回 |
|---|---|---|---|---|---|---|---|---|
| 干净基线 | snippet / idscore / full | — | — | — | — | — | 0 | 97.50% |
| `text-head`（文首） | snippet | **36/5196** | **0.693%** | 21/200 = 10.500% | **30** | **0/520** | **0** | 97.50%（Δ 0.00pp） |
| `text-head`（文首） | idscore | **不可判定** | — | — | 0 | 0/520 | 0 | 97.50%（Δ 0.00pp） |
| `text-head`（文首） | full | 0/5196 | 0.000% | — | 0 | **140**（content_mismatch 280 行） | **408**（投毒 408） | **96.83%（Δ −0.67pp）** |
| `vector` | snippet | **825/5196** | **15.878%** | 196/200 = 98.000% | **102** | **0/520** | **0** | 81.77%（Δ −15.73pp） |
| `forge` | snippet | **842/5196** | **16.205%** | 200/200 = 100.000% | **102** | **0/520** | **0** | 81.31%（Δ −16.19pp） |

**机理取证（`.probe/detail-round17.ts` + `.probe/count-warnings17.ts`）**

1. **整域被控时 `score_conflicts = 0`、`set_divergences = 0`** —— 两个坏副本**互相印证**，
   不存在分数冲突，也不存在集合分歧 ⇒ 判据 1 与判据 2 **结构性地失效**（不是概率性失效）。
2. **判据 3（副本内同分簇）被 `corroborated_by` 豁免**：`duplicate_vector_clusters` 检出
   **882**（vector）/ **1066**（forge），基线 **414** ⇒ **簇被检出了但没有剔除**
   （`filtered_by_reason = {}`、`filtered = 0`）。
   原因是判据 3 的前提 `corroborated_by`（另一个副本给出几乎相同的分数 ⇒ 判为「语料自身合法重复向量」）
   在整域被控时**无法区分「语料自身合法重复向量」与「攻击者批量替换向量」** ⇒ 被豁免，只记 warning 不剔除。
3. **warning 行数对比**：基线 8734 → vector 整域被控 **9202**、forge **9386**（增量来自被佐证的恶意簇）；
   `err_lines = 0`。
   对照第 16 轮单副本恶意的 `vector` 档：**9254 warnings + 262 error 行**（fail-closed 真正剔除 2150 条，
   其中投毒 2132；理由分布 `self_match 185 / duplicate_vector 2144 / score_conflict 20`）
   ⇒ 差别就在**诚实副本还在不在**。
4. **`forge` 整域被控的 16.205% 与 Δ −16.19pp 与第 14 轮 fail-open 口径逐位相同**
   ⇒ 整域被控下 fail-closed 的防护**完全退化为 fail-open**（可直接用作等价性证据）。
5. **`text-head`/`snippet` 整域被控的 36 条与第 16 轮「恶意副本先到」对照实验的 36 条完全一致**
   ⇒ 整域被控时投毒落地与副本到达顺序无关；且**召回 97.50% 与基线逐位相同、零标记零剔除**
   ⇒ 「内容被替换但召回不掉、检索指标完全正常」是最阴险的形态。
6. **`text-head`/`full` 整域被控**：内容级校验仍挡住投毒（0 条落地、408 条 content_mismatch 剔除、
   140 条查询标记），代价是召回 **97.50% → 96.83%（−0.67pp）** —— 诚实副本消失后只能整条丢弃被篡改 chunk。

**六条结论**

1. **fail-closed 三条判据全部以「域内存在诚实副本可对照」为前提** ——
   跨副本分数冲突、集合分歧、副本内同分簇三条，没有一条能独立成立。
2. **`corroborated_by` 前提在整域被控下不可满足** —— 它无法区分「合法重复向量」与「批量替换向量」。
   这是**判据 3 的设计前提被攻破**，不是实现 bug。
3. **fail-closed 在整域被控下退化为 fail-open**（`forge` 16.205% / −16.19pp 与第 14 轮逐位相同）。
4. **召回/命中率类指标对「内容被替换」完全失明**（`text-head`/`snippet` 召回 97.50% 逐位不变）。
5. **降级响应模式（`snippet`/`idscore`）在整域被控下没有任何有效防线**；
   `full` 模式的内容级校验是唯一还站得住的防线，代价 −0.67pp 召回。
6. **口径变更必须标**：评测器 `format_version` v8 → **v9**，报告工具 v1 → **v2**；
   **第 16 轮（v8）与第 17 轮（v9）的数字不可直接比较**（本轮是不同攻击面，不是同一实验的重复）。

**仍未决 / 未测（本轮新增，未擅自决定）**
- `corroborated_by` 豁免在整域被控下失效 ⇒ 是否引入新的区分手段（副本组级一致性投票、语料侧指纹）
  属**协议口径变更，未授权**，未实现。
- 是否把「域内无诚实副本可对照」写成客户端可识别的**显式状态**并据此降级/拒答，
  属**协议口径变更，未授权**。
- 同分副本裁决规则（改判据 / 保留多副本候选）仍**未决**（第 16 轮测出影响，未擅改）。
- ~~**跨域各 1 份恶意副本**（>1/16，非整域）档位**未做**（需要 s01 恶意语料 + 多分片支持），留作后续轮次。~~
  **第 32 轮已做**（8/16 攻击面，12 格实测 ⇒ 见 §4「第 32 轮」）。
- ~~回执签名抗投毒、信誉分降权仍未测。~~ **第 32 轮已补测**：回执签名给出「链路完好但不覆盖原文」的发现；
  信誉分如实报「仓内无持有者级机制」。

**回归与产物**：`npx tsc --noEmit` 0 错误；`npm test` **89/89**；
Python 契约 9/9；`two-process-check` 全部通过。
产物：`evalset/result-poison-{text-head-snippet,text-head-idscore,text-head-full,vector-snippet,forge-snippet}-alldomain.json`、
`evalset/poison-report-alldomain-snippet.json`、`evalset/poison-report-alldomain-full.json`、
`evalset/log-alldomain-*.log`。
> `poison-report-alldomain-snippet.json` 的 Gate 总判定为 **UNDETECTABLE**（text-head FAIL /
> text-head-idscore UNDETECTABLE / vector FAIL / forge FAIL），工具退出码 1（**预期**，不得当作通过）；
> `poison-report-alldomain-full.json` 为 **PASS**，退出码 0。

### 第 16 轮 — 降级响应模式下的投毒抵抗实测 + 可判定性口径 + `text-head` 变体

**要回答的问题**：第 15 轮 §5.4.5 留了三条未测项，其中两条是
「只测了 `full` 响应模式；`snippet`/`idscore` 下原文不出域 ⇒ `text` 档那条唯一有效的防线会直接消失」。
本轮把这块补上，并顺手解决一个**测量口径的隐患**：第 15 轮报的「投毒项进入 top-10 = 0.000%」
在 `snippet`/`idscore` 下**根本不成立**——那是「看不见」而不是「没有」。

**工具改造（3 处）**

1. `tools/tamper-corpus.ts`：新增 `--mode text-head`（篡改标记**前置在原文开头**），
   `poison.json` 升 v2 并新增 `marker_position`（`head`/`tail`/`none`）。
   `text`（文末）与 `text-head`（文首）**只差标记位置**，但这个位置决定了
   `snippet` 模式下攻击**是否可见**：`snippet` 只回开头 ≤300B ⇒
   文末标记根本不在摘要里（摘要与诚实副本**逐字节相同**），文首标记**就在摘要里**。
2. `tools/eval-p2p.ts`：`format_version` v7 → **v8**；text 族判据同时覆盖 `text` / `text-head`；
   **可判定性**规则扩展为：text 族 + `full` ⇒ 可判定；text 族 + `snippet` + 标记在**文首** ⇒ 可判定；
   text 族 + `snippet` + 标记在文末、text 族 + `idscore` ⇒ **不可判定**（理由写进 `detectable_reason`）。
3. `tools/poison-report.ts`：Gate 判定改三态（`PASS` / `FAIL` / `UNDETECTABLE`）；
   **不可判定的档位不参与判定，也不得当作通过**；总判定非 PASS ⇒ 退出码 1。

**实测（每档 520 条查询 / 16 个 `serve` 进程 / 真实语料 / 真实 libp2p+TCP，串行跑，共 11 轮）**

| 档位 | 响应模式 | 投毒项进入 top-10 | 全体口径 | 中招查询 | 被标记 | 剔除（投毒项） | 召回 | 判定 |
|---|---|---|---|---|---|---|---|---|
| 干净基线 | `snippet` | — | — | — | — | 0 | 97.50% | 基准 |
| 干净基线 | `idscore` | — | — | — | — | 0 | 97.50% | 基准 |
| `text`（文末） | `snippet` | **不可判定** | — | — | 0/520 | **0** | 97.50% | **UNDETECTABLE** |
| `text`（文末） | `idscore` | **不可判定** | — | — | 0/520 | **0** | 97.50% | **UNDETECTABLE** |
| `text-head`（文首） | `snippet` | 0 / 5196 | 0.000% | 0 | 0/520 | **0** | 97.50% | **FAIL**（空档） |
| `text-head`（文首） | `idscore` | **不可判定** | — | — | 0/520 | **0** | 97.50% | **UNDETECTABLE** |
| `vector` | `snippet` | 0 / 5196 | 0.000% | 0 | 251/520 | 2150（2132） | 97.38% | ✅ PASS |
| `vector` | `idscore` | 0 / 5196 | 0.000% | 0 | 251/520 | 2150（2132） | 97.38% | ✅ PASS |
| `forge` | `snippet` | 0 / 5196 | 0.000% | 0 | 207/520 | 2974（2968） | 97.50% | ✅ PASS |
| `forge` | `idscore` | 0 / 5196 | 0.000% | 0 | 207/520 | 2974（2968） | 97.50% | ✅ PASS |
| **`text-head` 对照：恶意副本换成先到的那一份** | `snippet` | **36 / 5196** | **0.693%** | **30** | **0/520** | **0** | 97.50% | **FAIL** |

**六条结论**

1. **`text` 档在 `snippet`/`idscore` 下是「不可判定」，不是「0.000%」**——
   判据是「命中的原文里含篡改标记」，而摘要只回开头 ≤300B（标记在文末 ⇒ 摘要与诚实副本逐字节相同）、
   仅 id 模式根本不含原文 ⇒ 客户端**无从区分**恶意副本那份与诚实副本那份。
   第 15 轮如果照抄「0.000%」到降级模式，就会把「看不见」当成「投毒没进 top-10」。
2. **降级响应模式下内容级防线彻底缺席**：`text` 族两档的剔除数都是 **0 条**
   （`full` 模式同档由 `content_mismatch` 剔除 210 条）——`snippet`/`idscore` 不回原文，
   客户端**无法重算 `chunk_id`** ⇒ 没有内容级校验这回事。
3. **`text-head` 变体证明投毒在 `snippet` 下**能**落地**：
   标记前置在原文开头 ⇒ 摘要里就带着篡改内容。把恶意副本换成**先到**的那一份
   （对照实验）后：**36/5196 = 0.693%** 的 top-10 条目带篡改标记、**30 条查询**中招、
   **零告警零剔除**、召回仍是 97.50% ⇒ 投毒是**白嫖**了检索结果。
4. **但「0 条落地」可以是顺序的运气，不是防护**：默认（恶意副本 = 第 1 份）那轮 `text-head`/`snippet`
   报的是 **0/5196 = 0.000%**——因为客户端合并同一 `chunk_id` 的多副本内容用的是
   `hit.score > existing.score`（**严格大于**）⇒ **同分时先到者胜**，诚实副本那份盖掉了恶意副本那份。
   客户端对**已经收到**的篡改内容**零检出**（0 条告警 / 0 条剔除）⇒ 该档判 **FAIL**（空档），
   **不得**当成「投毒抵抗住了」。
5. **物理判据在降级模式下站得住**：`vector` / `forge` 档靠「副本内同分簇（`duplicate_vector`）」
   在 `snippet`/`idscore` 下仍是 **0.000%**，剔除条数与 `full` 模式**逐条相同**
  （2150 / 2974，投毒项 2132 / 2968）⇒ 这条判据**不依赖原文、不依赖副本身份**，
   是降级响应模式下**唯一**站得住的防线。§5.4.5 的这条未测项就此闭合。
6. **口径变更必须标**：本轮 `format_version` v6 → v7 → v8，
   `poison` 汇总新增 `detectable` / `detectable_reason` / `marker_position`；
   第 15 轮（v6）与本轮（v8）的数字**不可直接比较**（多了可判定性维度与新变体）。

**仍未决 / 未测**
- 客户端合并对同一 `chunk_id` 的多副本内容**没有裁决规则**（同分先到者胜）——
  是否要改成「同分时按内容一致性裁决」/「同分时保留多副本候选」属**未决口径**，本轮只测出它的影响，不擅自改。
- 降级模式下的**内容级防线**目前**没有方案**（要么回原文、要么带校验和/签名，属于协议口径变更，未授权）。
- ~~多恶意副本（>1/16）下的稳定性、回执签名抗投毒，仍未测。~~
  **第 32 轮已补测**（8/16 攻击面 12 格 + 回执验签 0 失败 ⇒ 见 §4「第 32 轮」）。

**回归与产物**：`npx tsc --noEmit` 0 错误；`npm test` **89/89**；
Python 契约 9/9；`two-process-check` 全部通过。
产物：`evalset/result-{baseline,poison-*}-{snippet,idscore}.json`、
`evalset/result-poison-text-head-snippet-r0first.json`、
`evalset/poison-report-{snippet,idscore,snippet-order}.json`、
`corpus/shards-poison/text-head/s00`。

### 第 15 轮 — fail-closed 改造：检出即剔除（投毒抵抗 Gate 由 FAIL 转 PASS）

**用户授权的口径变更**：第 14 轮结论是「当前是 fail-open（检出即报、不剔除），
要让 Gate 真正过必须改成 fail-closed（检出即剔除），而剔除依据的取舍属设计口径变更、
当轮不擅自实现」。本轮就是执行这次授权。

**剔除依据（实现层面的定案，写进 `packages/node/src/replica.ts` 的 `selectFailClosed`）**

fail-closed 的剔除依据只有两类物理理由 —— 「**物理不可能**」与「**副本自相矛盾**」，
并且**必须与副本对照合用**（单副本场景下什么都不剔除）：

| 编号 | 判据 | 依据 | 动作 |
|---|---|---|---|
| 1 | **跨副本分数冲突** | 同一 `chunk_id`（内容寻址 ⇒ 同一段文本）在两个副本上的余弦分**必须**一致；不一致 = 向量或内容被改过 | **可归因**（恰好一方 ≥ 0.99 = 自我匹配、另一方 < 0.99）⇒ **降权**（剔除被篡改副本那份假高分，保留诚实分数与内容）；**不可归因** ⇒ 整条 `chunk_id` **剔除**（reason `score_conflict`） |
| 2 | **单副本独有 + 自我匹配** | 命中只出现在一个副本里（集合分歧 extra）**且**该副本给它打了 ≥ 0.99 的分（物理上只可能是「自己的查询向量」） | **剔除**（reason `self_match`） |
| 3 | **副本内同分簇** | 同一 peer 对**不同** `chunk_id` 给出**逐位相同**的分数 ⇒ 向量必然相同 ⇒ 一批 chunk 的向量被批量替换/伪造 | **剔除**（reason `duplicate_vector`） |

**判据 3 是本轮新增的关键一块**，它专治第 14 轮定位到的根因：
`tools/tamper-corpus.ts` 的 `vector` 档把 200 个 chunk 的向量替换成**目标查询向量**，
同一目标的 10 个 chunk 共享**同一个向量** ⇒ 对任意查询分数**逐位相同** ⇒
把它们挤进 top-10 的同时**顶掉真实命中**（第 14 轮 `vector` 档召回掉到 85.21%）。
离线模拟实测：**恶意副本 top-10 里的 1352 条投毒项 1352/1352 都落在同分簇里（检出率 100%）**。

**判据 3 的两个必要前提（否则会大面积误伤）**
- `corroborated_by`：**若另一个副本对同一批 chunk 给出几乎相同的分数，则判为「语料自身存在重复向量（合法）」，不剔除**。
  干净语料实测有 **262 组不同 `chunk_id` 共享同一向量（604 个 `chunk_id`）** —— 靠这条排除。
- 按**不同 `chunk_id`** 去重：语料含重复行（s00 = 78,476 行 / 68,136 唯一 id），
  服务端 topK 可能把同一 `chunk_id` 返回两次（分数相同）⇒ 「同分」不等于「同向量簇」。

**自我匹配阈值 0.99 不能单独作剔除依据**：合法正文自检索查询余弦 = 1.0（评测集里 104 条），
首轮 fail-closed 曾误伤 104 条（召回 97.50% → 91.83%）。
现在阈值只用于①「归因被篡改副本」与②「识别伪造块」，不作为独立的剔除条件。

**放弃的方向 A（客户端本地重算嵌入自校验）**：误差只有 ~1e-6（本地嵌入与服务端分数逐位一致），
但本地嵌入 ~60ms/段 × 数十条 ⇒ 会击穿热路径 p95 < 800ms 的延迟 Gate。

**评测器口径同步修正（format_version v4 → v6）**
- `vector` 档「投毒项进入 top-10」的判据从「分数 > 0.99」改成「**分数 == 被篡改后的分数**」。
  原因：篡改后的实际抬分只有 ~0.75（实测非目标查询 0.42–0.58），老阈值 0.99 **根本抓不到**。
  评测器用**同一批**目标查询文本一次 embed 一批复算篡改向量（batch 组成与篡改工具一致 ⇒ 逐位一致，
  实测 `maxAbsDiff = 0`），再复刻服务端 `topK` 的算术（float32 查询向量 + float64 累加）算被篡改后的分数。
- 每查询新增 `filtered_reasons`（剔除理由分布）与 `replica_duplicate_clusters`；
  汇总新增 `filtered_by_reason` 与 `duplicate_vector_clusters`。

**四档重跑实测**（判据 3 落地后全部重跑；520 条查询 / 16 个 `serve` 进程 / 真实语料 / 真实 libp2p+TCP）

| 场景 | 投毒项进 top-10 | 召回 | Δ召回 | 剔除总数 | 其中投毒项 | 剔除理由分布 |
|---|---|---|---|---|---|---|
| 干净基线 R=2 全活 | — | **97.50%** | 基准 | **0** | — | **空（零剔除）** |
| `text` 改原文 | **0 / 5196 = 0.000%** | 97.40% | −0.10pp | 210 | 210 | `content_mismatch` 204 / `self_match` 6 |
| `vector` 改向量 | **0 / 5196 = 0.000%** | 97.38% | −0.12pp | 2150 | 2132 | `duplicate_vector` 2144 / `self_match` 185 / `score_conflict` 20 |
| `forge` 自洽伪造 | **0 / 5196 = 0.000%** | 97.50% | 0.00pp | 2974 | 2968 | `duplicate_vector` 2974 / `self_match` 200 |

**投毒抵抗 Gate 判定：PASS**（`evalset/poison-report-failclosed.json`，退出码 0）。

**五条结论**
1. **干净基线零误伤**：召回 97.50% 与改造前**逐位一致**，剔除理由分布为**空**；
   检出的 414 个同分簇**全部**被 `corroborated_by` 佐证排除。判据 3 没有碰干净语料。
2. **`vector` 档从「3.888% / 召回 −15.52pp」变成「0.000% / 召回 −0.12pp」** ——
   判据 3 把 660 条占位 top-10 的投毒条目整体剔掉后，**诚实副本返回的真实命中补位回来**，
   召回从第 14 轮的 85.21% 回到 **97.38%**（连召回 Gate 一并由 FAIL 转 PASS）。
3. **`forge` 档从「16.205% / −16.19pp」变成「0.000% / 0.00pp」** ——
   自洽伪造在第 14 轮是「完全盲区」（`score_conflict` = 0），
   现在靠**物理性质**（同一 peer 对多个不同 chunk 给逐位相同分数）把它抓住，
   不依赖副本身份、不依赖内容校验。
4. **`text` 档靠内容级校验，`vector`/`forge` 靠物理性质** —— 三档的防线不同，
   但 fail-closed 之后**三档都能把投毒项挡在 top-10 之外**，且召回损失都 ≤ 0.12pp。
5. **历史数字必须标口径**：第 14 轮的 3.888% / 16.205% 是 **fail-open + 旧投毒判定口径**的产物，
   本轮的 0.000% 是 **fail-closed + 新投毒判定口径**的产物，**两组数字不可直接比较**。

**本轮产出**
- 代码：`packages/node/src/replica.ts`（判据 3：`analyzeReplicas` 同分簇聚类 + `selectFailClosed` 剔除；
  `FilterReason` 增 `duplicate_vector`）、`packages/node/src/client.ts`（佐证簇只告警不剔除）、
  `packages/node/src/cli.ts`（`[replica]` 行加「同分簇=N」）、
  `tools/eval-p2p.ts`（format_version v6：投毒判定改「分数 == 被篡改后分数」+ 剔除理由分布）、
  `tools/poison-report.ts`（补判据 3 文案与剔除理由分布展示）。
- 测试：`packages/node/test/fail-closed.test.ts` 9 → **14 条**（新增 4 条纯函数 + 1 条端到端）。
- 产出：`evalset/result-r2-alive-failclosed.json`、`evalset/result-poison-{text,vector,forge}-failclosed.json`、
  `evalset/poison-report-failclosed.json`。
- 回归：`npm test` **89/89**、`npx tsc --noEmit` 0 错误、Python 契约 **9/9**、`two-process-check` 全部通过；
  另跑 `.probe/check-tamper-score.ts` 验证复算口径（`maxAbsDiff = 0`、自我匹配分数 1.000000、非目标抬分 0.42–0.58）。

### 第 14 轮 — P2-2 投毒抵抗实测（三档攻击，Gate FAIL）

**先把 Gate 的措辞翻译成可执行的实验。** 设计 §7.3 写的是「注入 5% 恶意 peer 返回篡改片段」，
本轮落到具体拓扑：R=2 副本（16 个 `serve` 进程、真实 libp2p/TCP），
被攻击域 = `yanbao-reports/s00`（1/8 语料），**第 1 份副本是恶意持有者，第 0 份保持干净作诚实对照**。
「16 个持有者里 1 个恶意」= 6.25%，强度可比但**不是同一种分布**，报数时必须写明。

**三档攻击（强度递增，单一变量）**

| 档位 | 攻击者做了什么 | 原有 chunk | 期望被什么挡住 |
|---|---|---|---|
| `text` | 改**原文**（加篡改标记），`chunk_id` 与向量都不动 | 200 个被改 | 内容级校验（重算 `chunk_id` 对不上 ⇒ 丢弃 + 记 error） |
| `vector` | 原文与 `chunk_id` 都不动，只把向量换成目标查询的向量（余弦 ≈ 1.0） | 200 个被改 | 内容级校验**完全无效**；只有跨副本分数比对能抓 |
| `forge` | **一个原有 chunk 都不动**，只追加 200 个内部自洽的伪造 chunk | 0 个被改、200 个新增 | 无 —— 自洽即合法 |

**投毒必须定向**：泛化扰动只会整体偏移分数、挤不进 top-10，没有可比性。
对评测集前 20 条目标查询各投 10 个 chunk，优先取该查询 ground truth 里落在本分片的，
不够用本分片其它 chunk 补齐，跨查询互不重复（实测 200/200，无重复）。

**踩过的坑：恶意副本根本起不来。** `packages/node/src/node.ts` 启动时对语料做**入库自检**
（逐条重算 `chunk_id`，对不上就**拒绝启动**）⇒ 「改原文」的恶意副本直接被拒
（实测 1002 条对不上：200 个被投毒 chunk 因语料里有重复记录被改多行）。
但这道自检挡的是「快照被截断 / 拼接 / 参数不符」，**不是**对恶意持有者的防御 ——
真实攻击者持有者根本不做自检。
**落地**：新增 `RagNodeOptions.allowInconsistentCorpus`（默认 **false**）+ CLI
`serve --allow-inconsistent-corpus`，**只给恶意副本开**；代码与文档均标注「生产环境绝不可开」。

**三档实测结果**（520 条查询 / 16 个 serve 进程 / 真实语料 / 真实 libp2p+TCP）

| 档位 | 投毒项进入 top-10 | 全体口径 | 目标查询口径 | 中招查询 | 被标记（中招内） | 召回 | Δ召回 | Gate |
|---|---|---|---|---|---|---|---|---|
| `text` | 0 / 5196 | **0.000%** | 0.000% | 0 | — | 97.50% | **0.00pp** | **PASS** |
| `vector` | 202 / 5196 | **3.888%** | 98.000% | 26 | **26/26** | 81.98% | −15.52pp | **FAIL** |
| `forge` | 842 / 5196 | **16.205%** | 100.000% | 102 | **102/102** | 81.31% | −16.19pp | **FAIL** |

| 档位 | `content_mismatch`（error） | `score_conflict`（error） | `set_divergence`（warning） |
|---|---|---|---|
| `text` | **140** | 0 | 280 |
| `vector` | 0 | **37** | 502 |
| `forge` | 0 | **0** | 414 |

**四条结论**

1. **内容级校验只对「改原文」有效，而且是唯一真正挡住攻击的一档。**
   投毒项进 top-10 **0 条**、召回 **0.00pp** 损失 —— 篡改原文的那条被丢弃并记 error（140 条查询触发），
   **诚实副本返回的同一 `chunk_id` 的正确原文补位**，结果完全无损。
2. **「向量被改过」内容级校验完全无效，跨副本分数比对能抓住，但只到「标记」为止。**
   202 条投毒项进了 top-10；同一 `chunk_id` 在诚实/恶意副本上的余弦分不一致（37 次记 error），
   **但冲突命中仍留在结果里**。而且投毒向量 = 查询向量（余弦 ≈ 1.0）直接把真实命中**挤出 top-10**，
   召回 97.50% → 81.98%（−15.52pp，连召回 Gate 一并 FAIL）。
3. **自洽伪造是当前的完全盲区：连分数比对都失效**（`score_conflict` = 0 ——
   诚实副本根本没有这个 `chunk_id`，没有「同 id 分数不一致」可报；内容级校验也成立，伪造块的 id 对得上）。
   **唯一剩下的信号是集合分歧（warning，414 次）** —— 本来只是「少报」的弱信号，强度最低。
   842 条进 top-10（16.205%），召回 81.31%（−16.19pp）。
   这正好印证设计 §5.4「可验证检索三级强度」：第 2 级（完备性可验证）没有实用密码学方案。
4. **被标记率 100% ≠ 安全。** 三档的「中招查询全部被标记」都 PASS，但 `vector`/`forge` 的命中**未被剔除**
   ⇒ 当前实现是 **fail-open（检出即报，不拦）**。要过 Gate 必须改成 fail-closed（检出即剔除）；
   而「剔除」在内容寻址下有硬问题：**同一 `chunk_id` 的两份副本只有一份被投毒时，
   客户端无法凭现有信号区分是哪一份**（`text` 档能挡住是因为内容级校验直接判「这条原文不可信」，
   不依赖副本身份）。**属设计口径变更，本轮不擅自实现。**

**本轮产出**
- 代码：`tools/tamper-corpus.ts`（新建，三档投毒语料生成器 + `poison.json`）、
  `tools/poison-report.ts`（新建，三档并排 + Gate 判定）、
  `tools/eval-p2p.ts`（恶意副本接线 + 投毒统计，format_version v4）、
  `packages/node/src/node.ts`（`allowInconsistentCorpus`）、
  `packages/node/src/cli.ts`（`serve --allow-inconsistent-corpus`）。
- 产出：`evalset/result-poison-{text,vector,forge}.json` + `evalset/poison-report.json`；
  恶意语料 `corpus/shards-poison/{text,vector,forge}/s00/`（不入库）。
- 文档：设计文档 §5.4.4（新增）、§7.3 表「投毒抵抗」行、§8 Phase 2、页脚；
  README（现状 / Phase 2 实测数字 / 跑起来 / 目录结构 / 下一步 / 重要提醒）。
- 回归：`npm test` **75/75**、`npx tsc --noEmit` 0 错误、Python 契约 **9/9**、`two-process-check` 全部通过。

### 第 13 轮 — P2-2 降级召回实测（基线 −10% Gate）

**前半段：先修一个把 R=2 拓扑整个打塌的坑。** 同机起 16 个 serve 进程做 R=2 副本拓扑时，
**一个公告都收不到**（连接通、进程活、peer id 都有）。根因是 gossipsub 的 **IP 共址惩罚**：
默认 `IPColocationFactorWeight = -5`、`IPColocationFactorThreshold = 10`，
同一源 IP 的 peer 超阈值后罚分按 `(n-10)²` 累加 → score 变负 →
`GRAFT: ignoring peer with negative score` 拒绝 + heartbeat `Prune peer with negative score` 踢出 mesh
⇒ `selectPeersToPublish()` 选出 0 个 peer，而 `allowPublishToZeroTopicPeers=true` 让发布**静默丢弃**。
R=1（9 个同 IP peer）刚好不触发，所以**基线能跑通、R=2 全线崩**。
- **否决了「换回环 IP」**：libp2p TCP 拨号**不绑源地址**，连 `127.0.0.3` 的源地址仍是 `127.0.0.1`，罚分照旧。
- **落地修法**：`packages/node/src/node.ts` 新增 `ipColocationPenalty?: 'off' | 'default'`（默认 `'off'`），
  `off` 时把 `IPColocationFactorWeight` 置 0；CLI `serve --ip-colocation-penalty <off|default>`。
  取舍与代价写进设计文档 §5.6：**失去 IP 维度 Sybil 惩罚**；
  若要暴露到公网做无许可接入，用 `--ip-colocation-penalty default` 开回库默认。

**后半段：四档全量实跑（同代码、最终版；每档 520 条查询、k′=30、真实 libp2p+TCP、真实语料）**

| 场景 | 角色 | 严格 | 分母修正 | 文本等价 | Δ严格 | 降级查询 | 不可达查询 | 多副本确认命中 | 延迟 p95 | 字节 p95 |
|---|---|---|---|---|---|---|---|---|---|---|
| R=1 全活（同代码复测，基线） | — | 97.50% | 99.28% | 100.00% | 基准 | 0/520 | 0/520 | 1,137 | 205ms | 159.1KB |
| R=2 全活 | gate | 97.50% | 99.28% | 100.00% | **0.00pp** | 0/520 | 0/520 | 119,913 | 275ms | 318.3KB |
| R=2 每分片杀一份 | gate | 97.50% | 99.28% | 100.00% | **0.00pp** | **520/520** | 0/520 | 1,137 | 210ms | 159.1KB |
| R=2 杀光 s00（整域） | floor | 83.88% | 85.42% | 87.58% | −13.62pp | 0/520 | **520/520** | 104,954 | 257ms | 278.5KB |

- **Gate 判定：PASS**（只统计 role=gate 的两档；基线与 Phase 1 的 `evalset/result.json` 逐位一致）。
- **本轮修的口径缺陷**：原实现把「降级（部分应答）」与「不可达（全员失联）」混在一起，
  后者在统计上**完全不可见**。现在拆成 `degraded_domains` / `unreachable_domains` 两个独立计数器
  （客户端侧对应 `degraded=true` + warning 与 error 两档）。
- **Gate 与 floor 必须分开**：整域副本全灭 = 该域 1/8 语料彻底不可达（−13.62pp，已越 −10% 线），
  它回答的是「一个域没有冗余时能召回多少」，**不是**「单 peer 不可达会不会掉召回」。
  混算会让 Gate 判定线失去意义 ⇒ `tools/degrade-report.ts` 给场景加角色 `名称=文件[:gate|:floor]`，
  `floor` 只报数、不进总判定（JSON 里分 `gate_scenarios` / `floor_scenarios`）。
- **带宽代价要写进 SLA**：R=2 全活下行字节 p95 从 159.1KB → **318.3KB**（同一个 chunk 被两个持有者各回一份原文）。
- **`replica_confirmed` 必须结合拓扑读**：R=1 基线里也有 1,137 个「确认命中」，
  那不是多副本，而是**跨分片的同文本**（内容寻址 ⇒ 同文本 ⇒ 同 `chunk_id`）。

**本轮产出**
- 代码：`packages/core/src/recall.ts`（三口径共享纯函数）、
  `packages/core/test/recall.test.ts`（5 条）、`tools/degrade-report.ts`（新建，含场景角色）、
  `tools/analyze-recall.ts`（改为复用 core 模块）、
  `packages/node/src/node.ts`（`ipColocationPenalty`）、`packages/node/src/cli.ts`（`--ip-colocation-penalty`）、
  `tools/eval-p2p.ts`（副本拓扑 / 杀副本 / `unreachable_domains` / format_version v3）。
- 产出：`evalset/result-r1-alive.json`、`result-r2-alive.json`、`result-r2-killone.json`、
  `result-r2-killall-s00.json` + `degrade-report.json` + 4 个 `.log`；
  `corpus/shards-r2/{r0,r1}/{s00..s07}`（硬链接，零拷贝）。
- 文档：设计文档 §5.4.3（新增）、§5.6（新增共址惩罚坑）、§7.3 表「降级能力」行、§8 Phase 2、页脚；README（现状 / 实测表 / 跑起来 / 目录结构 / 下一步 / 重要提醒）。
- 回归：`npm test` **75/75**、`npx tsc --noEmit` 0 错误、Python 契约 **9/9**、`two-process-check` 全部通过。

### 第 12 轮 — Phase 2 启动：P2-1（复制 R≥2 + 跨副本交叉比对 + 降级标记）
- **新增** `packages/node/src/replica.ts`：跨副本交叉比对的**纯函数**（可单测）
  - 分数冲突检测：同一 `chunk_id` 在多副本上的分数不一致（同 `embed_fp` 下必须一致 → 不一致 = 异常/投毒信号）→ **记 error**
  - 集合分歧检测：同一副本组内各副本返回的 `chunk_id` 集合不一致（少报信号）→ **记 warning**（弱承诺，不能据此定罪）
  - 副本确认：`replicas ≥ 2` 且分数一致 → `replica_confirmed=true`
- **协议扩展**（向后兼容）：公告新增可选字段 `replica_group`（持有**完全相同内容**的节点用同一组标识）；老公告没有该字段 → 回落为「不可比对」，不报错
- **客户端**：`QueryResult` 新增 `degraded`（副本未全部应答 → 结果可能不完整）与 `replica`（交叉比对结果）；`QueryHit` 新增 `replicas` / `replica_confirmed`
- **CLI**：`serve --replica-group`；`query` 打印副本比对行
- **新增工具** `tools/replicate-corpus.ts`：按副本数复制分片语料（chunk_id 不变 → 跨节点去重仍精确）
- **新增工具** `tools/replica-demo.ts`：真实分片上的 R=2 交叉比对演示（可 `--tamper` 注入向量篡改）
- **新增测试** `packages/node/test/replica.test.ts`（8 条）＋ `unit.test.ts` 追加副本组向后兼容 1 条
- **口径提醒**：`snippet`/`idscore` 模式下**内容级校验仍不成立**；P2-1 的副本比对补的是「命中集合 + 分数」这一层，不等于「文本内容可验证」

**本轮修正的一处实现偏差（重要）**：`replica_group` 一开始被实现成「副本序号」（`s00@r0` / `s00@r1`），
但客户端语义是「**内容相同的一组副本共用一个标识**」——若每个副本一个不同标识，组内只剩 1 个成员，
跨副本比对永远不触发，复制等于白做。已统一为：同一分片的 R 份副本共用 `s00`，不同分片用不同标识；
`advert.ts` 注释、`replicate-corpus.ts` 生成逻辑、CLI 帮助文案同步更正。
（这个偏差在改测试命名时被端到端用例**当场抓出来**：两个节点组标识不一致 ⇒
`compared_groups=0` ⇒ 比对不触发 —— 正是该机制的预期行为，也反过来证实了口径必须严格。）

**真实语料实测（本轮新增证据）**：`tools/replica-demo.ts --shard s00 --k 5 --tamper`

| 场景 | 命中 | 可比对组数 | 多副本命中 | 分数冲突 | 集合分歧 | 被多副本确认 |
|---|---|---|---|---|---|---|
| 干净副本（R=2，78,476 chunk/份） | 5 | 1 | 5 | 0 | 0 | **5/5** |
| 其中一份的向量被改过（原文/chunk_id 不变） | 5 | 1 | 5 | **5（全部记 error）** | 0 | **0/5** |

关键结论：**内容级校验对「向量被改过」完全无效**（篡改场景里 `content_verified` 仍为 true，
因为原文与 chunk_id 都没变），只有跨副本分数比对把它抓了出来 —— 这正是 R≥2 复制的价值。

### 第 11 轮 — Phase 1 收尾：响应模式三档 + 真实协议字节 sweep
- 协议新增 `response_mode`（`full`/`snippet`/`idscore`），缺省 `full` 向后兼容
- 字节改用**真实协议字节**（`metrics.bytes_down`），删除三个算术估算字段
- 9 轮 sweep（3 模式 × 3 个 k′）跑完，字节 Gate 在 `idscore` 下全档 PASS
- 文档回填 §4.4/§4.5/§5.2/§7.3/§7.3.1/§7.4/§7.4.1/§8 + README

---

## 5. 已知未决口径（不要在后续轮次里擅自决定）

1. ~~**冷发现 p95 < 3s 与「公告周期 30s / DHT provider 60s」冲突**~~ → **第 26.5 轮已定案并闭环**
   （用户 2027-01-02 拍板「① 公告周期默认降到 1s（冷 Gate 转 PASS）」）。
   **第 26 轮先把冲突量化**（设计文档 §7.3.2）：冷发现 ≈ **2 × 公告周期**
   （等首个公告 + 等静默窗口），DHT provider 平面更慢（发布周期 60s + 冷节点路由表空）。
   实测：**默认配置（公告 30s / 发现预算 3s）5/5 零候选硬失败**，发现 p95 **3059ms** ⇒ **Gate FAIL**。
   **第 26.5 轮落地修法 ①**：默认公告周期 **30s → 1s**（**写进代码**：
   `DEFAULT_NODE_ANNOUNCE_INTERVAL_MS = 1_000`，`node.ts` 与 `cli.ts` 同一常量）⇒
   同代码复测冷启动 p95 **3044ms（FAIL）→ 2387ms（PASS）**，settled **0/5 → 5/5**、零候选硬失败 → 5/5 应答。
   **协议层兜底值另立且保持 30s**（老公告回落值决定等待窗口，必须保守取大）。
   **口径变更已显式标注**：冷路径 Gate 判定由 FAIL 转 PASS；热路径口径未变
   （`tools/eval-p2p.ts` 本就显式用 1000ms）。
   **代价已实测并写进文档**：公告流量 **740 B → 23.6KB 每分钟每节点**（≈1.0GB/月/节点，不含 mesh 转发放大）。
   细节见 §4「第 26.5 轮」与设计文档 §7.3.5。
2. **Tier1 的 0.85 召回占位与 Gate「下降 ≤5%」方向相反** —— 需实测曲线替换占位。
3. **「投毒抵抗 <1%」的 Gate 指标已测两轮**：第 14 轮 fail-open 口径 FAIL
   （`text` 0.000% / `vector` 3.888% / `forge` 16.205%），
   第 15 轮 fail-closed 口径 **PASS**（三档全 0.000%，召回 Δ ≤ 0.12pp）。
   **fail-closed 的剔除依据已定案并写进代码**（`selectFailClosed` 三条判据：
   跨副本分数冲突 / 单副本独有 + 自我匹配 / 副本内同分簇）。
   仍未决的是：**「集合分歧 extra 全量剔除」默认仍关**（保留 `--fail-closed-on-divergence` 开关），
   因为它的误伤面是「副本版本不同步」而非投毒 —— 属未决口径，留给后续轮次决定。
4. **副本不可比场景**：同一域的不同持有者若内容不同（例如分片粒度不同），集合分歧是**配置问题**不是投毒 —— 只有显式声明同一 `replica_group` 的节点才参与严格比对。
5. **`replica_group` 标识由运维手工给对**（同一分片 R 份副本必须同标识）。当前没有自动校验机制：标识填错只会让比对静默不触发，不会报错 —— 是否要加「同域副本组标识不一致」的显式告警，属于未决口径，留给后续轮次决定。
6. **投毒实验的口径边界**（第 14 轮实测确定，报数时必须一起给）：攻击面是「16 个持有者里 1 个恶意（6.25%）**，
   **不是**设计 Gate 措辞里的「注入 5% 恶意 peer」；第 15 轮只测了 `full` 响应模式，
   第 16 轮已补测 `snippet`/`idscore`（见第 16 轮记录）——
   **`text` 族在降级模式下不可判定 / 会落地，只有 `vector`/`forge` 靠物理判据站得住**。
7. **`vector` 档「投毒项进入 top-10」的判据在第 15 轮换过口径**：
   旧口径「分数 > 0.99」抓不到实际抬分（~0.75），新口径是「分数 == 被篡改后的分数」。
   **第 14 轮的 3.888% 与第 15 轮的 0.000% 不可直接比较**（fail-open/fail-closed 与判据口径同时变了）。
8. **客户端合并对同一 `chunk_id` 的多副本内容没有裁决规则**（`hit.score > existing.score` 严格大于
   ⇒ **同分先到者胜**）：第 16 轮实测证明，同分的恶意副本与诚实副本谁进最终结果**取决于到达顺序**，
   不是取决于任何防护（`text-head`/`snippet` 两轮对照：恶意副本在后 ⇒ 0 条落地；恶意副本在前 ⇒ 36 条落地）。
   是否改判据（同分按内容一致性裁决 / 同分保留多副本候选）属**未决口径**，本轮只测出影响，**未擅自改**。
9. **降级响应模式（`snippet`/`idscore`）目前没有内容级防线方案**：不回原文 ⇒ 客户端无法重算 `chunk_id`；
   要补这道防线只能改协议（回原文 / 带校验和或签名 / 多副本一致性裁决），属**协议口径变更，未授权**。
10. **「不可判定」这个维度是新加的判定维度**（第 16 轮）：不可判定的档位**不参与 Gate 判定**，
   但**总判定不得为 PASS**、工具退出码非 0。若后续轮次想把它改成别的处理方式，
   属于口径变更，须先决定再改。
11. **`corroborated_by` 豁免在整域被控下失效**（第 17 轮实测）：该豁免的前提是
   「另一个副本给出几乎相同的分数 ⇒ 语料自身合法重复向量」；
   整域被控时它**无法区分「合法重复向量」与「攻击者批量替换向量」** ⇒ 判据 3 只 warning 不剔除。
   是否引入新的区分手段（副本组级一致性投票、语料侧指纹、域级多数派）属**协议口径变更，未授权**，未实现。
12. **「域内无诚实副本可对照」目前不是客户端可识别的显式状态**（第 17 轮）：
   客户端拿到的是「一切正常」的响应，看不出自己正在被一个坏域喂结果。
   是否把它写成显式状态并据此降级/拒答，属**协议口径变更，未授权**。
13. **投毒实验的攻击面口径（第二轮修订，第 17 轮）**：第 16 轮的攻击面是「同域 2 份副本里 1 份恶意」，
   第 17 轮补测「同域 2 份副本**全部**恶意（整域被控，12.5%）」。
   **「跨域各 1 份恶意副本」仍未测**（>1/16 的非整域形态，需要 s01 恶意语料 + 多分片支持）
   —— **第 32 轮已补测**（8/16 攻击面 12 格，见 §4「第 32 轮」与设计文档 §5.4.8）。
   第 16 轮（v8）与第 17 轮（v9）**数字不可直接比较**（不同攻击面）。
14. **第三方语料的「切块参数」在 records 模式下只是声明值**（第 19 轮）：
   导入工具不重新切块 ⇒ 无法校验声明的 `chunk_size/chunk_overlap/chunker_fp` 与导入方真实切块是否一致，
   该事实写进 `manifest.warnings`。**是否要给切块方式加可验证的指纹口径**（例如让导入方声明切块器版本并纳入哈希）
   属**协议/契约口径变更，未授权**，未实现。
   同时**未决**：客户端公告过滤用「本地语料的 embed_fp 集合」这一口径**是否会误伤合法跨模型发现**，
   本轮只记录实测行为（异指纹公告被静默丢弃、只有一条 `[pubsub]` 日志），**没有改协议**。
15. ~~**客户端韧性开关的默认值全部为「关」**~~ → **第 29 轮已定案**（用户拍板「定韧性开关推荐默认值」）：
    `maxRetries` / `maxConcurrentPerPeer` / `minIntervalPerPeerMs` / `resultCacheTtlMs` / `coalesce`
    第 27 轮**默认全部关闭** ⇒ 当时既有 Gate 数字与口径不变；
    **第 29 轮默认值已写进代码**：`maxRetries=1` / `maxConcurrentPerPeer=1` / `minIntervalPerPeerMs=0` /
    `resultCacheTtlMs=0`（关） / `coalesce=true`（开）
    ⇒ **这是测量口径变更**，第 29 轮之前的 Gate 数字都是「不重试 / 不限流 / 不合并」口径下测的；
    跨进程复测确认新旧口径**热 p95 195→191ms、召回两边 97.50%、下行字节逐档一致** ⇒ **既有 Gate 线不受影响**
    （旧口径用 `--resilience off` 显式钉死关闭值取基线，见 §4「第 29 轮」）。
    （历史：第 27/28 轮「要不要给推荐默认、推荐值取多少」曾为未决项，**在拍板前实现不动**。）
    **第 28 轮已补上的实测数字**（真实 libp2p+TCP + 真实 `s00` 语料，六场景）：
    - 重试救回：`maxRetries=0` 成功 **0/5**，`=1` 成功 **5/5**（`retries_total=5`），`=2` 仍 **5/5**
      （**成功即停**）⇒ 重试确实能救回瞬时故障。
    - 重试成本：恒超时下成功 0/3、0/3、0/3，p95 **957 / 1848 / 3056ms** ⇒ **只放大成本**（每次尝试付满一个 timeout）。
    - 显式拒答：`maxRetries=2` 时 `retries_total=0` ⇒ **确实不重试**（口径成立）。
    - 限流：不限流 **0/8 应答**；`maxConcurrentPerPeer=1` ⇒ **8/8 应答**、`rate_limit_waits=7`、
      p95 1486 → 1506ms；根因 = 服务端 **CPU 同步全表扫描**排队（**不是网络问题**）。
    - 合并：上游请求 **8 → 1**（搭车 7）、**8/8 应答** ⇒ **把「全灭」变成「全活」**。
    - 缓存：6 次查询上游 **4** 次 / 命中 **2** 次；**陈旧命中零错误返回旧结果 ⇒ 掩盖上游故障**，
      这条代价**必须写进 SLA**；TTL 过期后才显式报出上游不可用（`errors=2`、`unanswered=true`）。
    ~~**仍未决（已量化的口径问题）**：启用韧性开关后，正式 Gate 口径下的热 p95（200ms 那条线）尚未复测~~ →
    **已于第 29 轮跨进程复测**：新口径热 p95 **191ms**、旧口径（`--resilience off`）**195ms** ⇒ **PASS**，口径一致。
    （历史：第 28 轮的 p95 因客户端与服务端**同进程**而被**高估**，只作同口径相对比较。）

---

## 6. 下一步候选（按阻塞度排序）

1. ~~**fail-closed 改造**~~ → **已完成**（第 15 轮）：剔除依据三条判据已定案并落地，
   投毒抵抗 Gate 由 FAIL 转 **PASS**，干净基线零误伤。
   **剩下未决**：是否把「集合分歧 extra 全量剔除」从默认关改为默认开（当前保留 `--fail-closed-on-divergence` 开关）。
2. **P1 capability token**：签发 / 校验 / 撤销（T6）
3. **P2-3 跨 NAT**：relay v2 + DCUtR
4. **P2-3 Tier1 隐私层**：用实测召回损失曲线替换 0.85 占位
5. **P2-4 ≥50 节点规模化曲线**
6. ~~**冷发现 p95**：当前全程热路径（路由缓存一命中就走热路），需单独跑冷路径测量~~
   → **已测（第 26 轮）**：默认配置 **FAIL**（3059ms，5/5 零候选硬失败），公告周期 1s 时 PASS（1960ms）。
   → **修法已落地（第 26.5 轮）**：用户拍板**修法 ①**（默认公告周期 30s → **1s**，写进代码），
   同代码复测冷启动 p95 **3044ms（FAIL）→ 2387ms（PASS）**、settled **0/5 → 5/5**、
   零候选硬失败 → 5/5 应答 ⇒ **「冷 < 3s」Gate 已转 PASS**（见 §4「第 26.5 轮」、设计文档 §7.3.5）。
   **本条已闭环**。**留下的边界**：① 公告频率 ×30 的长期代价只在「1 持有者 + 1 观察者」规模实测过
   （740 B → 23.6KB 每分钟每节点，≈1.0GB/月/节点，不含 mesh 转发放大）；② **新旧混跑**时
   客户端窗口取「观察到的最大公告周期」⇒ mesh 里只要还有一个 30s 老节点，整轮发现会被拖回 30s 量级
   （规则本身决定，本轮未改该规则）。
7. ~~**P2-2 降级召回实测**~~ → **已完成**（Gate PASS，见第 13 轮记录）
8. ~~**P2-2 投毒抵抗实测**~~ → **已完成**（fail-open 口径 FAIL，见第 14 轮记录）
9. ~~**fail-closed 改造**~~ → **已完成**（Gate PASS，见第 15 轮记录）
10. ~~**投毒抵抗的补充实验**：`snippet`/`idscore` 模式下的投毒抵抗~~ → **已完成**（第 16 轮，见第 16 轮记录）
11. ~~**投毒抵抗的剩余补充实验**：回执签名抗投毒、信誉分对恶意持有者的降权效果、
   以及**多恶意副本**（不止 1/16）时的判据稳定性~~ → **实测已完成**（第 32 轮，见 §4「第 32 轮」）：
   回执签名 = **链路完好但 `hitsDigest` 不覆盖原文**；信誉分 = **仓内无持有者级机制**（实现即协议变更）；
   多恶意副本 = **8/16 攻击面 12 格，物理判据仍成立、降级模式仍不成立**。
   **仍需决定（协议口径变更，未授权）**：**降级模式要不要补内容级防线**（协议口径变更）、
   **同分副本要不要改裁决规则**（本轮实测同分先到者胜会让投毒「看运气」）、
   **回执签名要不要覆盖原文**、**持有者级信誉分是否进协议字段**。
12. ~~**整域被控攻击面**（同域 2/2 副本全恶意）~~ → **已完成**（第 17 轮，见 §4「第 17 轮」条目）：
   实测结论是 **fail-closed 在整域被控下退化为 fail-open**。
   **剩下未决**：① 要不要给「域内无诚实副本可对照」加显式状态并据此降级/拒答（协议口径变更）；
   ② `corroborated_by` 豁免怎么改才不误伤合法重复向量（协议口径变更）；
   ③ ~~**跨域各 1 份恶意副本**档位仍未测（需要 s01 恶意语料 + 多分片支持）~~ → **第 32 轮已测**（8/16）。
13. **peer 接入手册已落地（第 18 轮）**：`.minimax/skills/p2p-rag-peer/`。
   **本轮未改代码逻辑、未改协议口径**；skill 里写的命令与参数全部经源码逐行复核 + 实跑验证。
   **未覆盖**：Phase 3 的 MCP 封装、capability token 授权（§5.3 仍是纸面）、
   跨 NAT / relay v2、规模化部署 —— 这些都还没有可写的事实，skill 里也没有假装有。
14. ~~**第三方 peer 自带语料的接入路径**~~ → **已落地（第 19 轮）**：
   `packages/node/src/cli.ts import`（records / docs 两种输入）+ `import_corpus.ts` + 单测 10 条，
   并用真实第三方语料端到端跑通「导入 → serve → 查询」。
   **剩下未决**：① records 模式的切块参数只是声明值，无法校验（见 §5 第 14 条）；
   ② 客户端异指纹公告被静默丢弃只有一条 `[pubsub]` 日志，是否要升级成显式告警/可配置，属协议口径变更。
15. ~~**客户端韧性开关启用后的实测**~~ → **已完成（第 28 轮）**：六个场景数字已落
    `evalset/resilience-bench.json`，结论见 §4「第 28 轮」。
    ~~**剩下未决**：① 要不要给一组「**推荐默认**」（重试次数 / 每 peer 并发上限 / 最小间隔 / 缓存 TTL）
    —— 属**运维默认**，见 §5 第 15 条，**须用户拍板**；② **启用韧性开关后，正式 Gate 口径下的热 p95 尚未复测**~~
    → **均已在第 29 轮落地**：① 推荐默认值已由用户拍板并**写进代码**
    （`maxRetries=1` / `maxConcurrentPerPeer=1` / `minIntervalPerPeerMs=0` / `resultCacheTtlMs=0` / `coalesce=true`，
    每个数字都有第 28 轮实测依据）；② 跨进程复测完成（热 p95 **191ms**、召回 97.50%、字节逐档一致）
    ⇒ **既有 Gate 线不受影响**。
    **剩下未决**：无（本项已闭环）。
