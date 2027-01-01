---
id: retrieval-contract
type: shared-contract
title: 检索契约 v1（Python 侧与 TS 侧必须一致）
status: draft
owner: libp2p-rag
---

# 检索契约 v1

本文件是 **libp2p-rag 节点（TypeScript）** 与 **yanbao-mcp 基线（Python）** 之间
唯一的对齐依据。任何一侧改动归一化、id 生成或嵌入指纹的算法，**必须**同时：

1. 更新本文件；
2. 重新生成 `fixtures/test-vectors.json`；
3. 让另一侧的测试在**同一份 fixtures** 上通过。

> 为什么需要它：P2P 场景下「两个节点摄入同一段落」必须得到**同一个 chunk_id**，
> 跨节点去重才是精确的而不是启发式的（见 `docs/p2p-rag-design.md` §4.2）。
> 而 `embed_fp` 不一致时的静默失败是整个方案的头号故障源（§5.1）。

共享 fixtures（三件套，两侧都必须消费）：

| 文件 | 内容 | 生成方式 |
|---|---|---|
| `fixtures/test-vectors.json` | 归一化 / `embed_fp` / `chunker_fp` / `chunk_id` 的期望值 | `tools/py-contract/make_fixtures.py` |
| `fixtures/chunk-parity.json` | 5 组切块边界样本的期望分块 | 同上（基准＝yanbao 真实 `chunk_text`） |
| `fixtures/chunk-fuzz.json` | 100 组**随机化**语料的期望分块（差分测试） | 同上（固定 seed，可复现） |

> fixture 里记录的是 yanbao-mcp 的**有效** `CHUNK_SIZE` / `CHUNK_OVERLAP`
> （可被其 `.env` 覆盖）。两侧测试必须按 fixture 里的值调用切块函数，
> 不得依赖各自的默认值——否则环境一改就会假绿/假红。
>
> 切块基准**必须**来自 yanbao 的真实实现；`make_fixtures.py` 拿不到它时
> **直接失败**（不静默降级），只有显式 `--allow-fallback` 才允许用契约自带实现，
> 并会在 fixture 的 `source` 字段标注。

---

## 1. 术语与编码约定

| 项 | 约定 |
|---|---|
| 字符串编码 | 全部 UTF-8；哈希输入一律 `utf-8` 编码后交给 SHA-256 |
| 长度语义 | **Unicode 码点数**（code point），不是 UTF-16 码元。Python `len(str)` 天然满足；TS 侧必须用码点计数（`Array.from(s).length`），**不得**直接用 `String.length` |
| 字段分隔符 | 哈希载荷中用 `U+001F`（INFORMATION SEPARATOR ONE）作为字段分隔符 |
| 哈希算法 | SHA-256（Python `hashlib.sha256` / Node `crypto.createHash('sha256')`） |

---

## 2. 文本归一化 `normalize_text`

顺序固定，**不得调整**：

1. **NFKC** 规范化（`unicodedata.normalize('NFKC', s)` / `s.normalize('NFKC')`）。
2. **删除零宽字符**：`U+200B` `U+200C` `U+200D` `U+FEFF`。
3. **空白映射为半角空格**：把下列字符全部替换成 `U+0020`
   `U+0009` `U+000A` `U+000B` `U+000C` `U+000D` `U+0020` `U+0085` `U+00A0`
   `U+1680` `U+2000`–`U+200A` `U+2028` `U+2029` `U+202F` `U+205F` `U+3000`。
   （NFKC 之后 `U+00A0`/`U+3000` 等大多已被折叠为普通空格，此步是幂等的兜底。）
4. **连续空格折叠为一个空格**。
5. **去除首尾空格**。

> 注意：Python 的 `re` `\s` 与 JS 的 `\s` 字符集**并不完全一致**
> （JS 额外包含 `U+FEFF`、部分 `U+200B` 区段，Python 又包含 `U+001C`–`U+001F`）。
> 因此**不得**用 `\s` 正则实现第 3/4 步，必须使用上面显式列出的字符集合。

> 注意：**归一化保留词间空白**，只把它折叠成单个空格，不删除。
> 因此 `产能扩张` 与 `产能　扩张`（表意空格）归一化后是 `产能扩张` 与 `产能 扩张`，
> **chunk_id 不同**。这是有意为之：空白是文本的一部分，删掉它会让
> 「产能 扩张」与「产能扩张」在 id 上无法区分。若将来确认要忽略空白，
> 必须同时改契约、重新生成 fixtures，并让两侧测试一起变红。

> 注意：两端「去首尾空白」用的是**显式字符集**（Python `str.strip()` 的等价物），
> 不是 JS 的 `trim()`——后者会额外去掉 `U+FEFF`，与 Python 不一致。

---

## 3. 嵌入指纹 `embed_fp`

输入是 5 个字符串，按此顺序用 `|` 连接：

```
model | version | quant | dim | norm
```

| 字段 | 含义 | yanbao-mcp 当前取值 |
|---|---|---|
| `model` | 模型仓库名 | `BAAI/bge-small-zh-v1.5` |
| `version` | 模型版本/修订 | `v1.5`（生产应锁 HF commit sha） |
| `quant` | 向量量化方式 | `fp32` |
| `dim` | 向量维度，十进制字符串 | `512` |
| `norm` | 归一化方式 | `l2` |

```
embed_fp = sha256_hex("model|version|quant|dim|norm".encode('utf-8'))[:16]
```

`embed_fp` 出现在三处且必须完全一致：**advert**（公告）、**request**、**response**
（见设计文档 §5.1）。不一致 → **直接拒答并计数**，不得降级、不得重试。

---

## 4. 内容寻址 `chunk_id`

```
payload   = domain + "\u001F" + normalize_text(text) + "\u001F" + embed_fp
chunk_id  = "c" + sha256_hex(payload.encode('utf-8'))[:32]
```

- `domain` 是语料域标识（如 `yanbao-reports`），**必须**参与哈希。
- 文本参与哈希的是**归一化后**的文本，因此仅空白/全半角差异不会导致 id 不同。
- `embed_fp` 参与哈希，因此换嵌入模型后同一段落的 id 自然不同，两代索引不会混淆。
- 32 个十六进制字符 = 128 bit，对内容寻址足够。

---

## 5. 切块契约

- **切块算法以 Python 侧（yanbao-mcp `yanbao/extractor.py:chunk_text`）为准**，
  TS 侧 `packages/core/src/chunking.ts` 是等价移植。
- 规则：段落（`\n\n`）感知；单段超长时优先在 `\n 。 ！ ？ ； ， . ` 空格处断，
  断不开才硬切；相邻 chunk 之间保留上一 chunk 尾部片段作为重叠；
  每个 chunk 的字符数**硬性**不超过 `CHUNK_SIZE`（默认 512）。
- 重叠预算：`CHUNK_OVERLAP`（默认 64）字符，且必须放得下新片段。
- **长度上限是码点数**，不是 UTF-16 码元数。
- 切块边界的一致性由 `fixtures/chunk-parity.json`（定向样本）与
  `fixtures/chunk-fuzz.json`（100 组随机化语料，覆盖硬切 / 句读断开 / 重叠块 /
  首尾剥离 / Unicode 边界）锁定，两侧都必须通过。

---

## 6. 语料快照（dump）格式

yanbao-mcp 侧导出、TS 节点消费。目录形如：

```
corpus/
  manifest.json
  chunks.jsonl
```

### `manifest.json`

```jsonc
{
  "format": "p2p-rag-corpus",
  "format_version": 1,
  "domain": "yanbao-reports",
  "embed_fp": "…16 hex…",
  "embed": { "model": "…", "version": "…", "quant": "fp32", "dim": 512, "norm": "l2" },
  "chunker_fp": "…",              // 切块参数指纹（见下）
  "chunk_size": 512,
  "chunk_overlap": 64,
  "chunk_count": 12345,
  "vector_count": 12000,
  "vector_coverage": 0.97123,     // vector_count / chunk_count
  "has_vectors": true,
  "source": { "kind": "yanbao-sqlite", "db_path": "…", "generated_at": "2026-12-29T…Z" },
  "warnings": []
}
```

> `chunk_count` / `vector_count` / `has_vectors` 是**声明值**，
> 消费侧（`Corpus.verify()`）必须把它们与实际载入的内容比对，
> 不一致一律报错——否则被截断或拼接过的快照也会「自洽」地通过校验。

> `chunker_fp` = `sha256("chunker-v1|<chunk_size>|<chunk_overlap>")[:16]`。
> 它**不参与 chunk_id**（chunk_id 只按设计文档 §4.2 由
> `domain ‖ normalized_text ‖ embed_fp` 派生），但要随 advert 一起广播：
> 两个节点若切块参数不同，chunk 文本就不同、id 也就不同，
> 跨节点去重会**静默失效**。广播 `chunker_fp` 正是为了让这一类不一致
> 在协议层被看见，而不是在召回率上体现出来。

> `announce_interval_ms` = 公告周期（毫秒）。**节点自身默认 1000**（第 26.5 轮由 30000 下调，
> 让冷发现落在 3s 预算内）；客户端据此推导「路由表静默窗口」=
> `max(--settle, 观察到的最大公告周期)`；字段缺失或非法一律**回落 30000**（协议层兜底值，
> 刻意保守取大 —— 窗口算小会早退、漏持有者）。与 chunk 契约无关（不参与 chunk_id），
> 但任何实现 advert 的节点都必须带这个字段，否则等待窗口只能靠两端各自硬编码常量对齐，必然漂移。

### `chunks.jsonl`（每行一条）

```jsonc
{
  "chunk_id": "c…32 hex…",
  "domain": "yanbao-reports",
  "embed_fp": "…16 hex…",
  "text": "归一化前的原始 chunk 文本",
  "vector": [0.0123, …],          // 可选；has_vectors=false 时省略
  "source": {
    "info_code": "…", "title": "…", "chunk_index": 3,
    "report_date": "2026-01-01", "stock_code": "600988", "org": "…"
  }
}
```

- `text` 存**归一化前**的原文（可读、可回溯）；`chunk_id` 由归一化后的文本计算。
- `vector` 存 float32 精度的十进制展开（`%.6f` 级别精度即可，TS 侧再转 float32）。
- `vector` **允许部分缺失**：语料可能只被部分向量化（嵌入中断 / 模型缺失）。
  缺失的 chunk 仍参与 id 校验，但不参与向量检索；覆盖率写进
  `vector_coverage`，并作为 `warnings` 显式提示——不得把部分覆盖当成 100%。

---

## 7. 不变量清单（两侧都必须是测试）

| # | 不变量 |
|---|---|
| I1 | 同一 `(domain, text, embed_fp)` 在两种语言下得到完全相同的 `chunk_id` |
| I2 | 同一组嵌入参数在两种语言下得到完全相同的 `embed_fp` |
| I3 | 归一化结果在两种语言下逐字符相同（含 NFKC、全角、零宽、不换行空格） |
| I4 | 切块结果在两种语言下逐块相同（`fixtures/chunk-parity.json` + `fixtures/chunk-fuzz.json` 随机化差分） |
| I5 | 切块结果中每个 chunk 的码点数 ≤ `CHUNK_SIZE` |
| I6 | 嵌入/写入失败必须**显式抛错**，不得静默返回空结果（设计文档 Phase 0 验收④；yanbao 侧同名不变量见 `yanbao/search.py:102`） |
| I7 | 快照 manifest 的声明值（`chunk_count` / `vector_count` / `has_vectors`）必须与实际载入内容一致，不一致即报错 |
| I8 | 部分向量化是**允许**的：缺向量的 chunk 只参与 id 校验，不参与向量检索；覆盖率必须显式暴露，不得被当成 100% |

---

## 8. 相关

- 总体设计：`docs/p2p-rag-design.md`
- 契约实现：Python `tools/py-contract/rag_contract.py`、TS `packages/core/src/contract.ts`
- 一致性测试：`tools/py-contract/test_contract.py`、`packages/core/test/*.test.ts`
