# 评测与实验手册

> 本文件是**开发者**口径：怎么造语料、怎么造评测集、怎么跑评测、怎么造攻击、怎么汇总报告。
> 面向**使用者**的操作手册在 `docs/skill/p2p-rag-peer/SKILL.md`；README 只讲功能与最短路径
> （`README.md` 为英文版，中文版见 `README.zh-CN.md`，两份内容一致）。

---

## 0. 常用命令速查

```bash
# 类型检查 + 测试一条龙
npm run check

# 取嵌入模型（唯一入口；模型不入库，缺了 embed 相关步骤全跑不了）
node tools/fetch-model.ts

# TS 侧测试（必须是 glob 形式；目录形式在 Node 上跑不起来）
npm test
node --test "packages/core/test/*.test.ts"

# 双侧一致性测试（纯标准库；本仓库 .venv 已装 pypdf 仅用于生成切块基准）
.venv/Scripts/python.exe tools/py-contract/test_contract.py

# 切块实时差分：现场比对 yanbao 真实切块器 vs TS 移植版
.venv/Scripts/python.exe tools/py-contract/diff_live.py --cases 300 --seed 42

# 重新生成测试向量（改动契约算法后必须执行）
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
```

---

## 1. 真实语料快照导出

yanbao-mcp 侧 `yanbao download` + `yanbao index --full` 之后执行；
**必须用装了 sqlite-vec 的解释器**，否则读不了 `chunk_vectors` 这个 vec0 虚表。

yanbao-mcp 的位置**不写死**：按 `--yanbao-root` / `--db` → 环境变量 `YANBAO_ROOT` /
`YANBAO_DB_PATH` → 仓库同级目录 `<父目录>/yanbao-mcp` 的顺序解析；
显式指定的路径无效时**直接报错，不静默回退**（详见 `tools/py-contract/paths.py`）。

```bash
# 先小批量验证通路
.venv/Scripts/python.exe tools/export_corpus.py --out corpus/yanbao-head --limit 5000
node packages/core/src/cli.ts verify corpus/yanbao-head

# 全量导出
.venv/Scripts/python.exe tools/export_corpus.py --out corpus/yanbao-reports
node packages/core/src/cli.ts verify corpus/yanbao-reports

# yanbao-mcp 不在同级目录时显式指定
.venv/Scripts/python.exe tools/export_corpus.py \
  --yanbao-root /path/to/yanbao-mcp --out corpus/yanbao-reports
```

---

## 2. Phase 1：评测集与嵌入定案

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

---

## 3. Phase 2：复制 R≥2 与跨副本交叉比对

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

---

## 4. Phase 2：降级召回实测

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

> `--scenario` 语法 = `名称=结果文件[:gate|:floor]`，缺省角色是 `gate`。
> Gate 不过时**退出码 1**（看日志里的 `[error]` 行，不要用管道 `| Select-String` 判断成败）。

---

## 5.5 冷发现 p95 实测（第 26 轮新增，`tools/cold-discovery.ts`）

> 冷路径**不能**用 `tools/eval-p2p.ts` 测 —— 那个工具全程走热路径（路由缓存一命中就复用）。
> 冷发现要用独立工具：`tools/cold-discovery.ts`。

```bash
# ① 冒烟（公告周期 1s / 发现预算 15s）—— 验证工具链路
node tools/cold-discovery.ts --announce-interval 1000 --topic-wait 15000 --settle 500 \
  --trials 2 --scenarios cold-start --out evalset/cold-smoke.json

# ② 默认配置（公告周期 30s / 发现预算 3s）—— 默认配置下的真实表现
node tools/cold-discovery.ts --announce-interval 30000 --topic-wait 3000 --settle 1500 \
  --trials 5 --scenarios both --scenario default-config --out evalset/cold-default.json

# ③ 默认配置 + 预算给足（公告周期 30s / 发现预算 40s）—— 对照：给够时间能不能找到人
node tools/cold-discovery.ts --announce-interval 30000 --topic-wait 40000 --settle 1500 \
  --trials 5 --scenarios both --scenario announce30s-wait40s \
  --out evalset/cold-announce30s-wait40s.json

# ④ 第 26.5 轮：默认公告周期改成 1s 之后的**同代码对照**
#    基线 = 显式传 30s（旧默认口径）；新口径 = **不传** --announce-interval，继承代码默认值
node tools/cold-discovery.ts --announce-mode explicit --announce-interval 30000 --topic-wait 3000 \
  --settle 1500 --trials 5 --scenarios both --scenario r26-5-baseline-announce30s \
  --out evalset/cold-r26-5-baseline-announce30s.json

node tools/cold-discovery.ts --announce-mode code-default --topic-wait 3000 --settle 1500 \
  --trials 5 --scenarios both --scenario r26-5-code-default \
  --out evalset/cold-r26-5-code-default.json
```

**两个口径**（都要报，不能只报好看的那个）：

| 口径 | 含义 | 对应 |
|---|---|---|
| `cold-start` | 每个 trial **新建一个全新客户端节点**（新身份、空路由表） | Gate 里的「冷 p95」 |
| `no-cache` | 同一节点连续查询，但**热缓存 TTL = 0** | 「缓存未命中」的代价 |

**关键口径纪律**：

- 每个 trial 都报 `settled` / `route_peers` / `dht_peers` / `candidates` ——
  **「发现了 peer」≠「公告平面找齐了持有者」**。
- `observed_announce_interval_ms` 是**观察到的**公告周期（来自公告内容），不是我们配置的值。
- 查询向量是**确定性伪随机单位向量**：本工具**只量发现延迟，不量召回**（召回口径归 `eval-p2p.ts`）。
- 无样本时百分位返回 `null`（不是 0）：0 会被误读成「延迟 0 毫秒」。

**2026-12-31 实测结论**：默认配置（公告 30s / 预算 3s）**5/5 零候选硬失败**，发现 p95 **3059ms**
⇒ Gate「冷 p95 < 3s」**FAIL**；公告周期 1s 时 p95 **1960ms PASS**。
机理：**冷发现 ≈ 2 × 公告周期**（等首个公告 + 等静默窗口）。详见设计文档 §7.3.2。

**2027-01-02（第 26.5 轮）更新**：默认公告周期已改为 **1s**（写进代码），冷 Gate **转 PASS** ——
同代码对照（每组 5 trial，预算 3s）：
基线（`--announce-mode explicit --announce-interval 30000`）冷启动 p50 3019 / p95 **3044**ms、settled **0/5**、5/5 零候选硬失败 ⇒ **FAIL**；
新口径（`--announce-mode code-default`，不传参继承代码默认，observed 5/5 = 1000）p50 1824 / p95 **2387**ms、settled **5/5**、5/5 应答 ⇒ **PASS**。

> **别踩这个坑（与第 29 轮 `--resilience off` 同源）**：改**代码默认值**这件事本身要被复测证明，
> 就必须有一条**不传参**的口径。只跑 `--announce-interval 1000` 只能证明「显式 1s 能过」，
> 证明不了「代码默认值改了之后能过」⇒ 因此才有 `--announce-mode code-default`。
> 两次运行必须**同一份代码**、**串行**。

**代价实测（公告频率 ×30 的量化）**：观察者节点 65s 窗口统计 ——
30s 周期 **1.8 条/分钟、740 B/分钟/节点**；1s 周期 **59.1 条/分钟、23,627 B/分钟/节点**（单条 ~400B）
⇒ 条数 **32.8×**、字节 **31.9×**，折合 **≈1.0GB/月/节点**（不含 gossipsub 信封与 mesh 转发放大）。

CLI 侧对应开关：`query --hot-cache-ttl 0`（默认 5000ms，传 0 即冷口径）。

---

## 5. Phase 2：投毒抵抗实测

三档攻击（同一份 s00 语料、同一批目标查询、同一处恶意副本位置；**必须串行跑**，端口互不重叠）：

```bash
# ① 生成三份恶意语料（text 改原文 / vector 改向量 / forge 只追加自洽伪造 chunk）
node tools/tamper-corpus.ts --src corpus/shards-r2/r0/s00 --out corpus/shards-poison/text/s00 \
  --mode text --evalset evalset/evalset.json --target-queries 20 --poison-per-query 10 \
  --model-dir models/bge-small-zh-v1.5
# vector / forge / text-head 同理，只换 --mode 与 --out

# ② 跑投毒评测（16 个 serve 进程，第 1 份副本换恶意语料；只给恶意副本开 --allow-inconsistent-corpus）
node tools/eval-p2p.ts --shards-dir corpus/shards --replica-dir corpus/shards-r2 \
  --evalset evalset/evalset.json --queries 520 --k 10 --k-prime 30 --modes full --k-prime-list 30 \
  --timeout-ms 15000 --replicas 2 --kill-plan none \
  --malicious-dir corpus/shards-poison/text --malicious-shard s00 --malicious-replica 1 \
  --scenario '投毒-text(R2,恶意副本r1,fail-closed)' --base-port 9940 \
  --out evalset/result-poison-text-failclosed.json
# vector / forge 同理：只换 --malicious-dir / --scenario / --base-port / --out
# **整域被控**（2/2 副本全恶意）：--malicious-replica 1,0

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

> **客户端处置口径（fail-closed，默认开）**：客户端**检出即剔除**，不再只报不拦。
> 评测器默认 `fail_closed=true`；要复现历史 fail-open 口径，加 `--fail-open`。
> CLI 侧对应 `query --fail-open` / `query --fail-closed-on-divergence` / `query --self-match-threshold`，
> 启动时会打印一行 `[fail-closed] 开（检出即剔除） 自我匹配阈值=0.99 集合分歧剔除=关`。
> **「集合分歧全量剔除」默认关** —— 它会连带剔除诚实副本漏报的条目，属未决口径。

> **`serve --allow-inconsistent-corpus` 会跳过语料入库自检**
> （逐条重算 `chunk_id`，对不上就拒绝启动）。它只给恶意副本开，
> **生产环境绝不可开** —— 它等于允许节点端出自相矛盾的语料。

---

## 6. 评测器选项速查（`tools/eval-p2p.ts`）

| 选项 | 作用 |
|---|---|
| `--shards-dir` | 分片语料目录（每个子目录 = 一个域） |
| `--replica-dir` | 副本目录（`--replicas R` 生效时必填） |
| `--replicas R` | 每个域起 R 份副本 |
| `--kill-plan` | `none` / `one-per-shard` / `all-of-one-shard` |
| `--kill-shard` | `all-of-one-shard` 时指定被杀光的域 |
| `--modes` | `full,snippet,idscore`（sweep 时多档） |
| `--k-prime-list` | 扇出量列表，如 `3,10,30` |
| `--malicious-dir` / `--malicious-shard` / `--malicious-replica` | 恶意语料接线；`--malicious-replica` 支持逗号列表（如 `0,1`）表示多个恶意副本 |
| `--timeout-ms` | 单查询超时 |
| `--base-port` | serve 进程起始端口（**各档互不重叠**） |
| `--scenario` | 场景名（进报告） |
| `--resilience` | `default`（用代码默认值：重试 1 / 每 peer 并发上限 1 / 最小间隔 0 / 缓存关 / 合并开）/ `off`（显式钉死五个开关为关闭值 ⇒ 复现第 29 轮之前的口径） |
| `--out` | 结果 JSON 路径 |

**`format_version` 变更史**（数字不可跨版本比较）：

> 第 29 轮新增的 `config.resilience` 是**附加字段**（纯增、不改既有字段语义），
> **`format_version` 仍是 v9 不变**；旧结果文件没有这个字段 ⇒ 读的时候按「缺省 = 未标注口径」处理，不要当成 `default`。

| 版本 | 引入 |
|---|---|
| v3 | 副本拓扑 + 杀副本 |
| v4 | 恶意副本接线（`poison_top_hits` / `poison_flagged` / `poison_flags`） |
| v6 | `vector` 档「进 top-10」判据改为「分数 == 被篡改后的分数」 |
| v7 → v8 | 可判定性口径（`poison.detectable` / `detectable_reason` / `marker_position`）+ `text-head` 变体 |
| v8 → v9 | 多恶意副本（`--malicious-replica` 逗号列表、`malicious_replicas`、`whole_domain_compromised`） |

报告工具 `poison-report.ts`：`v1` → `v2`（多恶意副本明细 + 整域被控口径说明段；Gate 三态 `PASS`/`FAIL`/`UNDETECTABLE`）。

### 6.1 韧性口径对照（`--resilience off|default`，第 29 轮新增）

第 29 轮给韧性开关定了案并**改了代码默认值**（重试 1 / 每 peer 并发上限 1 / 最小间隔 0 / 缓存关 / 合并开）。
于是「改之前的测量口径」必须能被**显式复现**，否则新旧对照无从谈起：

```bash
# ① 旧口径（五个开关全部钉死为关闭值）—— 复现第 29 轮之前的测量条件
node tools/eval-p2p.ts --shards-dir corpus/shards --evalset evalset/evalset.json \
  --queries 520 --k 10 --k-prime 30 --modes full,snippet,idscore \
  --resilience off --out evalset/result-r29-resilience-off.json

# ② 新口径（不传任何韧性开关 ⇒ 用代码默认值）
node tools/eval-p2p.ts --shards-dir corpus/shards --evalset evalset/evalset.json \
  --queries 520 --k 10 --k-prime 30 --modes full,snippet,idscore \
  --resilience default --out evalset/result-r29-resilience-default.json
```

> **别踩这个坑**：想拿「旧口径基线」却**不传开关**，等于用**新**默认值跑了一遍 ⇒ 对照变成同义反复。
> 基线必须**显式钉死**关闭值，两次运行**用同一份新代码**，只差这五个开关。
> 两次运行要**串行**（并行会因 CPU 竞争污染 p95）。开关口径会写进结果文件的 `config.resilience`。

### 6.2 冷发现公告周期口径对照（`--announce-mode explicit|code-default`，第 26.5 轮新增）

与 6.1 同一个坑的另一个版本：第 26.5 轮把**默认公告周期**从 30s 改成 1s（写进代码），
「改默认值这件事本身」必须能被复测证明 ⇒ 需要一条**不传 `--announce-interval`** 的口径：

```bash
# ① 基线（显式传 30s = 旧默认口径）
node tools/cold-discovery.ts --announce-mode explicit --announce-interval 30000 \
  --topic-wait 3000 --settle 1500 --trials 5 --scenarios both \
  --out evalset/cold-r26-5-baseline-announce30s.json

# ② 新口径（**不传** --announce-interval ⇒ serve 继承代码默认值）
node tools/cold-discovery.ts --announce-mode code-default \
  --topic-wait 3000 --settle 1500 --trials 5 --scenarios both \
  --out evalset/cold-r26-5-code-default.json
```

> 只跑 `--announce-interval 1000` 只能证明「显式 1s 能过」，
> 证明不了「**代码默认值**改了之后能过」⇒ 必须有 `code-default` 口径。
> 口径写进结果文件的 `config.announce_mode` / `config.announce_interval_ms`
> （`code-default` 时后者为 `null`），每个 trial 的 `observed_announce_interval_ms` 是实际生效值。
> 两次运行**同一份代码**、**串行**。

---

## 7. 评测产出物

| 路径 | 内容 |
|---|---|
| `evalset/evalset.json` | 520 条查询 + 中心化全量检索 ground truth |
| `evalset/result.json` | Phase 1 主结果（recall / 延迟 / 字节） |
| `evalset/result-r2-*.json` | 降级四档结果 |
| `evalset/degrade-report.json` | 三口径对照 + Gate 判定 |
| `evalset/result-poison-*.json` | 投毒各档结果 |
| `evalset/poison-report-*.json` | 三档并排 + Gate 判定 |
| `evalset/cold-*.json` | 冷发现实测（`cold-start` / `no-cache` 两口径 + Gate 判定） |
| `corpus/shards/` | 8 个分片域 |
| `corpus/shards-r2/{r0,r1}/` | R=2 副本（硬链接，零拷贝） |
| `corpus/shards-poison/` | 三档恶意语料 |

`evalset/` 与 `corpus/` **不入库**（见 `.gitignore`），需按上面的命令重新生成。
