"""诊断（第二步）：Python 侧的向量本身是否与文本一一对应。

若「文本几乎相同的两条」在 Python 侧向量差异很大 → 说明 yanbao 存的向量与文本
不是同一份输入（数据侧问题）；若 Python 侧向量几乎一致 → 问题出在 TS 侧的
tokenizer / 编码路径。

同时把 TS 侧对同一条文本的两种可能输入（原文 vs 原文+常见清洗）都算出来留档。
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]


def cos(a: list[float], b: list[float]) -> float:
    if len(a) != len(b):
        raise SystemExit(f"维度不一致 {len(a)} vs {len(b)}")
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def main() -> int:
    corpus = REPO_ROOT / "corpus" / "yanbao-head" / "chunks.jsonl"
    recs = []
    with open(corpus, encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            rec = json.loads(line)
            if rec.get("vector"):
                recs.append(rec)
            if len(recs) >= 16:
                break

    def show(i: int, j: int, label: str) -> None:
        a = recs[i]["text"]
        b = recs[j]["text"]
        va = recs[i]["vector"]
        vb = recs[j]["vector"]
        print(f"--- {label} (#{i} vs #{j}) ---")
        print(f"  文本相同: {a == b}")
        print(f"  文本A: {a[:70]!r}")
        print(f"  文本B: {b[:70]!r}")
        print(f"  Python 向量余弦: {cos(va, vb):.6f}")
        print(f"  前5维 A: {[round(x, 5) for x in va[:5]]}")
        print(f"  前5维 B: {[round(x, 5) for x in vb[:5]]}")

    show(5, 9, "长度相同、仅大小写不同")
    show(14, 15, "文本完全相同（不同研报）")
    show(1, 2, "文本完全相同（不同研报，对得上的一组）")
    show(12, 13, "长度相同、结构相近")

    print("\n--- 全部 16 条的 Python 向量两两相似度矩阵（抽样） ---")
    for i in range(len(recs)):
        row = []
        for j in range(len(recs)):
            row.append(f"{cos(recs[i]['vector'], recs[j]['vector']):.2f}")
        print(f"#{i:<2} " + " ".join(row))

    return 0


if __name__ == "__main__":
    sys.exit(main())
