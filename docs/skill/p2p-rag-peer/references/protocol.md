# 协议参考（p2p-rag peer 侧）

本文件是 `SKILL.md` 的长参考材料。数值与字段均以仓库源码为准：
`packages/node/src/{protocol,advert,node,client}.ts`、`packages/core/src/contract.ts`。

## 1. 两个平面

| 平面 | 协议 | 用途 |
|---|---|---|
| 公告平面 | gossipsub topic `/rag/d/<sha256(domain)[:32]>` | 声明「我持有这个域」 |
| 查询平面 | `/p2p-rag/search/1.0.0`（yamux 多路复用流） | 单请求单响应 |

- 域哈希：`domainHash(domain) = sha256(domain).hex.slice(0, 32)`。查询请求里走的是**哈希**，不传明文域名。
- 单条消息上限：`MAX_MESSAGE_BYTES = 8 MB`。
- 公告签名策略：`gossipsub` `StrictSign`。

## 2. 查询请求 `SearchRequest`

| 字段 | 类型 | 说明 |
|---|---|---|
| `v` | `1` | 协议版本；≠1 直接 `bad_request` |
| `nonce` | string | 随机 hex，防重放 |
| `domain_h` | string | 目标域哈希 |
| `embed_fp` | string | 查询方嵌入指纹；与服务端不一致 ⇒ `embed_fp_mismatch` |
| `chunker_fp` | string | 切块指纹 |
| `dim` | number | 查询向量维度，必须为正整数 |
| `k` | number | 请求条数，必须为正整数 |
| `q` | number[] | 查询向量；长度必须 == `dim`，每维必须有限 |
| `deadline_ms` | number | 客户端给服务端的时间预算 |
| `response_mode` | `full`/`snippet`/`idscore`，**可选** | 缺省 ⇒ `full`（向后兼容：老客户端不传，服务端维持回原文的旧行为） |

请求校验（`validateRequest`）逐条返回错误原因，**不做静默修补**。

## 3. 成功响应 `SearchOk`

| 字段 | 说明 |
|---|---|
| `hits[]` | `WireHit { chunk_id, score, text? }`；`text` 在 `idscore` 模式下**不出现** |
| `receipt` | `{ alg: 'ed25519', root, count, digest, sig }`：`root` = 该域 chunk_id 集合的 Merkle 根（作者自述弱承诺）；`digest` = 命中集合摘要；`sig` = 节点身份私钥签出（与 PeerID 绑定） |
| `served_domain_h` | 服务端实际服务的域哈希 |
| `embed_fp` / `chunker_fp` | 服务端侧的指纹（客户端据此核对） |
| `server_ms` | 服务端处理耗时 |

**命中集合摘要**：`hitsDigest(hits) = sha256( 排序后的 "chunk_id:score(6位小数)" 换行连接 )`。
回执签名覆盖它 ⇒ 改 id / 改分数 / 增删条目都会让验签失败。

## 4. 错误响应 `SearchError` 与错误码

服务端**显式失败，绝不静默返回空命中**。

| 错误码 | 触发条件 |
|---|---|
| `bad_request` | 请求结构校验不过（版本/nonce/domain_h/embed_fp/dim/k/q 维度与有限性/response_mode 枚举） |
| `embed_fp_mismatch` | 服务端语料的 `embed_fp` ≠ 请求的 `embed_fp`（**头号静默故障源**） |
| `domain_not_served` | 本节点不持有该域 |
| `no_vectors` | 本地语料 `has_vectors=false`，无法检索 |
| `no_corpus` | 本地没有语料 |
| `internal_error` | 检索过程内部异常 |

客户端把**带错误码的显式拒答**计入 `rejected`，并归入 `errors`；**拒答也算「有回应」**，只有全部 timeout/error 才算 `unanswered=true`。

## 5. 公告 `Advert`

| 字段 | 说明 |
|---|---|
| `v` | 固定 1 |
| `domain_h` / `embed_fp` / `chunker_fp` | 域哈希与两个指纹 |
| `dim` / `norm` | 向量维度与归一化方式 |
| `chunk_count` / `vector_count` | 自述数量（弱承诺） |
| `root` | chunk_id 集合的 Merkle 根（弱承诺） |
| `epoch` | 索引版本，每次变更 +1 |
| `capabilities` | 能力列表，默认 `['search']` |
| `peer_id` | **自报** peer id —— 只用于检测冒名，路由一律以验签签发者为准 |
| `announce_interval_ms` | 本节点公告周期；客户端据此推导等待窗口。**老公告缺该字段 → 回落 30000**（不能是 undefined，否则客户端算出 NaN、静默退化成「等 0 毫秒」） |
| `replica_group` | 副本组（内容组）标识；老公告缺 → 回落 `''`（未知，不参与集合比对）；字段存在但类型不对 ⇒ 显式拒收（不能默默当「未声明」）；长度 > 128 字符 ⇒ 拒收 |

**冒名检测**：`payload.peer_id` ≠ 验签签名者 ⇒ 拒收，原因 `spoofed_peer_id`。
**embed_fp 不匹配**（与本地查询模型）⇒ 丢弃该公告，不报错、不重试。

## 6. 指纹与 chunk_id 的计算

```
embed_fp  = sha256("model|version|quant|dim|norm").hex.slice(0,16)
            例：BAAI/bge-small-zh-v1.5|v1.5|fp32|512|l2 → 7185f2b7763eacd3
chunker_fp= sha256("chunker-v1|chunkSize|chunkOverlap").hex.slice(0,16)
chunk_id  = "c" + sha256(domain + US + normalizeText(text) + US + embed_fp).hex.slice(0,32)
```
`US` = `\u001f`。`normalizeText`：NFKC → 去零宽字符 → 空白归一为半角空格 → 折叠连续空格 → 去首尾空白（用显式字符集，不用 `\s`）。

`chunker_fp` **不参与** `chunk_id`（chunk_id 只由内容派生），但要随公告广播：切块参数不同 ⇒ chunk 文本不同 ⇒ 跨节点去重会静默失效。

## 7. 嵌入口径（定案，改了就对不上）

1. 模型：`BAAI/bge-small-zh-v1.5` 的 fp32 ONNX 权重（**本地目录，禁止联网**）。
2. 文本**先小写化**，再 NFD 去变音符号 —— 顺序不能换（HF 是 `lower()` 之后再 `strip_accents`）。
   不显式小写化 ⇒ 实测余弦只有 0.94~0.99；小写化后短 chunk 余弦精确到 1.000000。
3. 分词：`max_length=512` 截断。
4. Pooling：**CLS**（`last_hidden_state[:,0]`）。mean pooling 实测全线对不上（p50 仅 0.80）。
5. 归一化：L2（点积即余弦）。

已知残差：>512 token 的长 chunk 两侧都会截断，余弦 0.9986~0.9995 —— 不影响排序，但不能说「逐元素一致」。

## 8. 客户端发现与合并

- 发现 = 公告路由 ∪ DHT provider（两个平面都不完整 ⇒ 取并集，且不一致时显式告警）。
- 等待窗口 = `max(--settle, 观察到的最大公告周期)`；**不能一收到第一条公告就返回**。
- 热路径缓存「域 → peer 地址」默认 TTL 5000 ms；缓存过期也不阻塞本次查询（先用旧路由发出去，后台刷新）。
- 合并裁决：`hit.score > existing.score` 才替换 ⇒ **同分先到者胜**（同分副本的裁决口径**尚未定案**）。
- 内容级校验**仅 `full` 模式可用**：用返回原文重算 `chunk_id` 对不上 ⇒ 该条按篡改丢弃（合并前丢弃，能精确知道是哪个 peer 的哪份内容不可信）。
- `full` 模式却没返回原文 ⇒ 按协议违反处理（当作篡改），不是「没内容」。

## 9. fail-closed 三条判据

| 判据 | 依据 | 默认动作 |
|---|---|---|
| `content_mismatch` | 用原文重算 chunk_id 对不上 | 剔除（`[filtered]`） |
| `score_conflict` | 跨副本同一 chunk 分数不一致 | 剔除假高分、保留诚实分数（`[rescored]`） |
| `self_match` | 某副本独自给出余弦≈1（≥ `--self-match-threshold`，默认 0.99）且无其它副本佐证 | 剔除 |
| `set_divergence_extra` | 集合分歧里的独有命中 | 默认**不启用**（需 `--fail-closed-on-divergence`） |

**第 17 轮实测结论（整域被控）**：同一域的所有副本都被篡改时，上面三条判据会逐条退化 ⇒ **fail-closed 退化为 fail-open**。因此不能假设「副本交叉比对一定有效」；`root`/`chunk_count` 只是作者自述的弱承诺。
