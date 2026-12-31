"""诊断：语料快照里的 text 与 yanbao DB 里 chunk_vectors 对应的原始 chunk_text 是否一致。

背景：embed-check 发现少数 chunk 的「TS ONNX 向量 vs Python 存向量」余弦只有 0.77~0.98，
而多数条目精确到 1.000000。若是模型/分词差异，不该出现这种「有的完全一致、有的差一点」的分布；
更可能是**向量与文本不是同一份**（例如 yanbao 编码后重切过块、或编码时用的是另一版文本）。

本脚本对拍：
  快照 text（p2p-rag corpus/yanbao-head/chunks.jsonl）
    vs
  DB text_chunks.chunk_text（按 source.yanbao_chunk_id 定位）

用法：
  .venv/Scripts/python.exe tools/diagnose_vector_text.py --corpus corpus/yanbao-head --limit 16
  .venv/Scripts/python.exe tools/diagnose_vector_text.py --db <reports.db 路径> --limit 16

数据库路径**不写死**：按 `--db` → 环境变量 `YANBAO_DB_PATH`
→ `<仓库同级 yanbao-mcp>/data/reports.db` 的顺序解析（见 tools/py-contract/paths.py）。
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "tools" / "py-contract"))

from paths import missing_hint, resolve_db_path, resolve_yanbao_root  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--corpus", default="corpus/yanbao-head")
    ap.add_argument("--limit", type=int, default=16)
    ap.add_argument(
        "--db",
        default=None,
        help="yanbao SQLite 路径（默认：环境变量 YANBAO_DB_PATH → <仓库同级 yanbao-mcp>/data/reports.db）",
    )
    args = ap.parse_args()

    db_path = resolve_db_path(args.db, resolve_yanbao_root())
    if db_path is None:
        raise SystemExit(f"[error] 找不到 yanbao 数据库。\n{missing_hint()}")

    corpus_dir = REPO_ROOT / args.corpus
    rows = []
    with open(corpus_dir / "chunks.jsonl", encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            rec = json.loads(line)
            if rec.get("vector"):
                rows.append(rec)
            if len(rows) >= args.limit:
                break

    conn = sqlite3.connect(f"file:{Path(db_path).as_posix()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row

    same = 0
    diff = 0
    missing = 0
    for i, rec in enumerate(rows):
        yid = rec.get("source", {}).get("yanbao_chunk_id")
        if yid is None:
            print(f"#{i:<2} 无 yanbao_chunk_id，跳过")
            missing += 1
            continue
        db_row = conn.execute(
            "SELECT chunk_text FROM text_chunks WHERE chunk_id = ?", (yid,)
        ).fetchone()
        if db_row is None:
            print(f"#{i:<2} DB 里没有 chunk {yid}")
            missing += 1
            continue
        db_text = db_row["chunk_text"]
        same_text = db_text == rec["text"]
        if same_text:
            same += 1
        else:
            diff += 1
            print(f"#{i:<2} 文本不一致！")
            print(f"    快照({len(rec['text'])}字): {rec['text'][:90]!r}")
            print(f"    DB  ({len(db_text)}字): {db_text[:90]!r}")
            print(f"    快照={rec['text']!r}")
            print(f"    DB  ={db_text!r}")
        if same_text:
            print(f"#{i:<2} 文本一致 (len={len(rec['text'])})")

    conn.close()
    print(f"\n一致={same} 不一致={diff} 缺失={missing}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
