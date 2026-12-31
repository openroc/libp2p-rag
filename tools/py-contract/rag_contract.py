"""检索契约 v1 —— Python 参考实现。

这是 `docs/contracts/retrieval-contract.md` 的权威侧实现，与 TS 侧
`packages/core/src/contract.ts` 必须产生逐字符一致的结果。

只用标准库：既不依赖 sentence-transformers，也不依赖 sqlite-vec，
因此在没有任何第三方包的环境里也能跑一致性测试。

yanbao-mcp 若要接入本契约，只需：

    from rag_contract import chunk_id, embed_fp, normalize_text
"""

from __future__ import annotations

import hashlib
import re
import unicodedata
from typing import Iterable

__all__ = [
    "normalize_text",
    "embed_fp",
    "chunk_id",
    "chunk_text",
    "chunker_fp",
    "FIELD_SEP",
    "ZERO_WIDTH",
    "WHITESPACE",
]

# 哈希载荷的字段分隔符（契约 §1）
FIELD_SEP = "\u001f"

# 切块参数（契约 §5），与 yanbao-mcp 的默认值一致
CHUNK_SIZE = 512
CHUNK_OVERLAP = 64

# 归一化时要删除的零宽字符（契约 §2 步骤 2）
ZERO_WIDTH = "".join(chr(c) for c in (0x200B, 0x200C, 0x200D, 0xFEFF))

# 归一化时映射为半角空格的字符（契约 §2 步骤 3）。
# 显式列举而不是用 \s：Python 与 JS 的 \s 字符集不一致。
WHITESPACE = (
    "\t\n\v\f\r \u0085\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
    "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)

_SPACE_RUN = re.compile(" +")


def normalize_text(text: str) -> str:
    """契约 §2 的文本归一化。"""
    if not text:
        return ""
    s = unicodedata.normalize("NFKC", text)
    if ZERO_WIDTH:
        s = s.translate({ord(c): None for c in ZERO_WIDTH})
    s = s.translate({ord(c): " " for c in WHITESPACE})
    s = _SPACE_RUN.sub(" ", s)
    return s.strip()


def embed_fp(
    model: str,
    version: str,
    quant: str = "fp32",
    dim: int | str = 512,
    norm: str = "l2",
) -> str:
    """契约 §3：嵌入指纹。"""
    payload = "|".join([model, version, quant, str(dim), norm])
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def chunker_fp(
    chunk_size: int = CHUNK_SIZE,
    chunk_overlap: int = CHUNK_OVERLAP,
    version: str = "chunker-v1",
) -> str:
    """切块参数指纹。

    不参与 chunk_id（chunk_id 由内容派生，见契约 §4），
    但要随 advert 广播：切块参数不同 → chunk 文本不同 → 跨节点去重静默失效。
    """
    payload = f"{version}|{chunk_size}|{chunk_overlap}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def chunk_id(domain: str, text: str, embed_fp_value: str) -> str:
    """契约 §4：内容寻址 chunk_id。"""
    payload = FIELD_SEP.join([domain, normalize_text(text), embed_fp_value])
    return "c" + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32]


# --------------------------------------------------------------------------
# 切块（契约 §5）：与 yanbao-mcp `yanbao/extractor.py:chunk_text` 等价
# --------------------------------------------------------------------------

_SEPARATORS = ("\n", "。", "！", "？", "；", "，", ". ", " ")


def _split_long(text: str, limit: int) -> list[str]:
    """把超长段落切成不超过 limit 个码点的片段。

    优先在换行/句读处断开，断不开才硬切。
    """
    if len(text) <= limit:
        return [text]

    pieces: list[str] = []
    remaining = text
    while len(remaining) > limit:
        window = remaining[:limit]
        cut = 0
        for sep in _SEPARATORS:
            idx = window.rfind(sep)
            if idx > limit // 2:
                cut = idx + len(sep)
                break
        if cut <= 0:
            cut = limit
        piece = remaining[:cut].strip()
        if piece:
            pieces.append(piece)
        remaining = remaining[cut:]

    tail = remaining.strip()
    if tail:
        pieces.append(tail)
    return pieces


def _render(segments: list[tuple[str, str]]) -> tuple[str, int]:
    """把 (文本, 前导分隔符) 片段序列渲染成 chunk 文本。

    第一个片段的前导分隔符被丢弃（chunk 不以空白开头）。
    """
    if not segments:
        return "", 0
    parts = [segments[0][0]]
    for text, sep in segments[1:]:
        parts.append(sep)
        parts.append(text)
    rendered = "".join(parts)
    return rendered, len(rendered)


def _build_overlap(
    prev_segments: list[tuple[str, str]], budget: int, max_overlap: int
) -> list[tuple[str, str]]:
    """从上一 chunk 尾部取若干片段作为重叠，且必须放得下新片段。"""
    if max_overlap <= 0 or not prev_segments or budget <= 0:
        return []

    overlap: list[tuple[str, str]] = []
    text_len = 0
    contrib = 0
    for seg in reversed(prev_segments):
        text = seg[0]
        delta = len(text) + (len(overlap[0][1]) if overlap else 0)
        if contrib + delta > budget:
            break
        if text_len + len(text) > max_overlap:
            break
        overlap.insert(0, seg)
        contrib += delta
        text_len += len(text)

    if not overlap:
        take = min(budget, max_overlap)
        if take > 0:
            overlap = [(prev_segments[-1][0][-take:], "")]
    return overlap


def chunk_text(
    text: str, chunk_size: int = CHUNK_SIZE, chunk_overlap: int = CHUNK_OVERLAP
) -> list[tuple[str, int]]:
    """把文本切成不超过 chunk_size 个码点的块。

    Python 的 `len()` 天然是码点数，与契约 §5 的长度语义一致。
    """
    if not text:
        return []

    segments: list[tuple[str, str]] = []
    for para in text.split("\n\n"):
        para = para.strip()
        if not para:
            continue
        for i, piece in enumerate(_split_long(para, chunk_size)):
            segments.append((piece, "\n\n" if i == 0 else "\n"))

    chunks: list[tuple[str, int]] = []
    current: list[tuple[str, str]] = []
    current_len = 0

    for seg in segments:
        seg_text, seg_sep = seg
        if not current:
            current = [seg]
            current_len = len(seg_text)
            continue

        candidate_len = current_len + len(seg_sep) + len(seg_text)
        if candidate_len <= chunk_size:
            current.append(seg)
            current_len = candidate_len
            continue

        rendered, current_len = _render(current)
        chunks.append((rendered, current_len))

        overlap = _build_overlap(
            current, chunk_size - len(seg_sep) - len(seg_text), chunk_overlap
        )
        current = overlap + [seg]
        current_len = _render(current)[1]

    if current:
        chunks.append(_render(current))

    return chunks


def chunk_ids(
    domain: str, chunks: Iterable[tuple[str, int]], embed_fp_value: str
) -> list[str]:
    """对 (文本, 长度) 序列批量算 chunk_id。"""
    return [chunk_id(domain, text, embed_fp_value) for text, _ in chunks]
