"""诊断（第三步）：yanbao 的 chunk 向量是「chunk 级」还是「页级」？

线索：语料快照里文本不同的两条 chunk，Python 侧向量余弦 = 1.000000（完全相同）。
若同一研报（info_code）内的所有 chunk 都共享同一向量，则说明
chunk_vectors 实际存的是**页面级**向量，被赋给了该页切出的每个 chunk。

这直接影响 p2p-rag 的检索口径与评测集设计，必须查清而不是猜。

用法：
  .venv/Scripts/python.exe tools/diagnose_vector_granularity.py --reports 3 --chunks 6
  .venv/Scripts/python.exe tools/diagnose_vector_granularity.py --db <reports.db 路径> --reports 3

数据库路径**不写死**：按 `--db` → 环境变量 `YANBAO_DB_PATH`
→ `<仓库同级 yanbao-mcp>/data/reports.db` 的顺序解析（见 tools/py-contract/paths.py）。
"""

from __future__ import annotations

import argparse
import math
import sqlite3
import struct
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "tools" / "py-contract"))

from paths import missing_hint, resolve_db_path, resolve_yanbao_root  # noqa: E402


def parse_vec(raw: object) -> list[float]:
    if isinstance(raw, (bytes, bytearray, memoryview)):
        data = bytes(raw)
        return list(struct.unpack(f"<{len(data) // 4}f", data))
    if isinstance(raw, str):
        return [float(x) for x in raw.strip().strip("[]").split(",") if x.strip()]
    raise TypeError(type(raw))


def cos(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument(
        "--db",
        default=None,
        help="yanbao SQLite 路径（默认：环境变量 YANBAO_DB_PATH → <仓库同级 yanbao-mcp>/data/reports.db）",
    )
    ap.add_argument("--reports", type=int, default=3)
    ap.add_argument("--chunks", type=int, default=6)
    args = ap.parse_args()

    db_path = resolve_db_path(args.db, resolve_yanbao_root())
    if db_path is None:
        raise SystemExit(f"[error] 找不到 yanbao 数据库。\n{missing_hint()}")

    conn = sqlite3.connect(f"file:{Path(db_path).as_posix()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row

    # chunk_vectors 是 vec0 虚表，必须加载 sqlite-vec 扩展才能查
    try:
        import sqlite_vec

        conn.enable_load_extension(True)
        sqlite_vec.load(conn)
        conn.enable_load_extension(False)
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(
            f"读取 chunk_vectors 需要 sqlite-vec 扩展：{exc}\n"
            "请用 .venv/Scripts/python.exe 运行（本仓库 .venv 已装 sqlite-vec）"
        ) from exc

    infos = conn.execute(
        "SELECT info_code, title FROM reports ORDER BY info_code LIMIT ?",
        (args.reports,),
    ).fetchall()

    for info in infos:
        code = info["info_code"]
        rows = conn.execute(
            "SELECT chunk_id, chunk_index, chunk_text FROM text_chunks "
            "WHERE info_code = ? ORDER BY chunk_index LIMIT ?",
            (code, args.chunks),
        ).fetchall()
        if not rows:
            continue
        print(f"\n=== {code}  {info['title'][:40]}  chunks={len(rows)} ===")
        vecs = []
        for r in rows:
            vrow = conn.execute(
                "SELECT embedding FROM chunk_vectors WHERE chunk_id = ?", (r["chunk_id"],)
            ).fetchone()
            if vrow is None:
                print(f"  idx={r['chunk_index']} 无向量")
                continue
            v = parse_vec(vrow["embedding"])
            vecs.append((r["chunk_index"], r["chunk_text"], v))
            print(f"  idx={r['chunk_index']:>2} text_len={len(r['chunk_text']):>5} head={r['chunk_text'][:50]!r}")

        if len(vecs) >= 2:
            for i in range(len(vecs)):
                for j in range(i + 1, len(vecs)):
                    c = cos(vecs[i][2], vecs[j][2])
                    flag = "相同" if c > 0.99999 else "不同"
                    print(f"    idx{vecs[i][0]} vs idx{vecs[j][0]}: 余弦={c:.6f}  [{flag}]")

    conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
