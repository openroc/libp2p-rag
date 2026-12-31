"""把 yanbao-mcp 的 SQLite 语料导出成 p2p-rag 的语料快照（契约 §6）。

路线 A 的分工：
  - yanbao-mcp 负责「语料工厂」：下载、PDF 抽取、切块、嵌入、本地检索（中心化基线）
  - 本脚本负责把它的库导出成 **内容寻址** 的 dump，供 TS 节点消费

真实库体量参考（yanbao-mcp 的 reports.db）：
  592,354 个 chunk × 512 维 float32 → 带向量的 JSONL 约 2.7 GB。
  因此导出是**流式**的：边读边写，不在内存里堆全部向量。

yanbao-mcp 的位置**不写死**：按 `--yanbao-root` / `--db` → 环境变量
`YANBAO_ROOT` / `YANBAO_DB_PATH` → 仓库同级目录 `<父目录>/yanbao-mcp` 的顺序解析
（详见 tools/py-contract/paths.py）。

用法：
    python tools/export_corpus.py --out corpus/yanbao-reports
    python tools/export_corpus.py --out corpus/fake --fake 200     # 不依赖真实语料的冒烟
    python tools/export_corpus.py --out corpus/yanbao-head --limit 5000
    python tools/export_corpus.py --yanbao-root /path/to/yanbao-mcp \\
        --db /path/to/yanbao-mcp/data/reports.db --out corpus/yanbao-reports
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
import sqlite3
import struct
import sys
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "tools" / "py-contract"))

from paths import missing_hint, resolve_db_path, resolve_yanbao_root  # noqa: E402
from rag_contract import chunk_id, chunker_fp, embed_fp  # noqa: E402

DEFAULT_MODEL = "BAAI/bge-small-zh-v1.5"
DEFAULT_VERSION = "v1.5"
DEFAULT_QUANT = "fp32"
DEFAULT_DIM = 512
DEFAULT_NORM = "l2"
DEFAULT_CHUNK_SIZE = 512
DEFAULT_CHUNK_OVERLAP = 64

BATCH_SIZE = 5000


def _yanbao_chunk_params(root: Path | None) -> tuple[int, int] | None:
    """读取 yanbao 实际使用的切块参数（可被 .env 覆盖）。"""
    try:
        if root is None or not root.exists():
            return None
        if str(root) not in sys.path:
            sys.path.insert(0, str(root))
        from yanbao import config as yanbao_config  # noqa: E402

        return int(yanbao_config.CHUNK_SIZE), int(yanbao_config.CHUNK_OVERLAP)
    except Exception:
        return None


def _connect_ro(db_path: Path) -> sqlite3.Connection:
    if not db_path.exists():
        raise FileNotFoundError(
            f"找不到 yanbao 数据库：{db_path}\n"
            "先在 yanbao-mcp 里跑 `yanbao download` + `yanbao index --full` 生成语料，"
            "或用 --fake 模式做管线冒烟。\n"
            f"{missing_hint()}"
        )
    conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def _enable_sqlite_vec(conn: sqlite3.Connection) -> None:
    """加载 sqlite-vec 扩展。

    yanbao 的 `chunk_vectors` 是 vec0 虚表，**没有** sqlite-vec 扩展就连表都打不开
    （报错：no such module: vec0）。
    """
    try:
        import sqlite_vec
    except ImportError as exc:
        raise RuntimeError(
            "读取 chunk_vectors 需要 sqlite-vec 扩展：pip install sqlite-vec\n"
            "（本仓库 .venv 已装，用 .venv/Scripts/python.exe 跑本脚本）"
        ) from exc
    conn.enable_load_extension(True)
    try:
        sqlite_vec.load(conn)
    finally:
        conn.enable_load_extension(False)


def _parse_vec(raw: object, dim: int) -> list[float]:
    """解析 vec0 里的向量。

    实测（sqlite-vec 0.1.x）：`SELECT embedding FROM chunk_vectors` 返回的是
    **float32 小端 BLOB**，不是文本。旧版本/某些路径可能返回 JSON 文本
    "[0.1,0.2,...]"，两种都要支持，否则真实语料一读就崩。
    """
    if isinstance(raw, (bytes, bytearray, memoryview)):
        data = bytes(raw)
        if len(data) % 4 != 0:
            raise ValueError(f"向量字节数 {len(data)} 不是 4 的倍数，不是 float32 数组")
        values = list(struct.unpack(f"<{len(data) // 4}f", data))
    elif isinstance(raw, str):
        values = [float(x) for x in raw.strip().strip("[]").split(",") if x.strip()]
    else:
        raise TypeError(f"无法解析的向量类型：type(raw).__name__")

    if dim and len(values) != dim:
        raise ValueError(f"向量维度 {len(values)} 与声明的 dim={dim} 不一致")
    return values


def _fake_records(count: int, dim: int, domain: str) -> list[dict]:
    """确定性伪语料，用于管线冒烟（不依赖真实研报库）。"""
    rng = random.Random(20261229)
    records = []
    for i in range(count):
        text = (
            f"第{i}段合成研报片段：产能规划、订单能见度与价格趋势的描述，"
            f"用于验证导出→校验→检索管线。\n\n"
            f"指标 {rng.randint(1, 999)}，同比 {rng.randint(-30, 60)}%。"
        )
        vec = [rng.gauss(0, 1) for _ in range(dim)]
        norm = math.sqrt(sum(v * v for v in vec)) or 1.0
        vec = [v / norm for v in vec]
        records.append(
            {
                "text": text,
                "vector": vec,
                "source": {
                    "info_code": f"FAKE{i:06d}",
                    "title": f"合成研报 {i}",
                    "chunk_index": 0,
                    "report_date": "2026-12-29",
                    "stock_code": "",
                    "org": "synthetic",
                },
            }
        )
    return records


def _iter_db_records(
    conn: sqlite3.Connection,
    include_vectors: bool,
    dim: int,
    limit: int | None,
    warnings: list[str],
):
    """流式产出真实语料的 chunk 记录。

    分批读取 text_chunks（keyset 分页），每批再用 `chunk_id IN (...)` 取回向量。
    全量在内存里堆积（59 万 × 512 维）会吃掉 ~10 GB，必须流式。
    """
    reports = {
        r["info_code"]: dict(r)
        for r in conn.execute(
            "SELECT info_code, title, stock, stock_code, industry, org, report_date FROM reports"
        )
    }
    if not reports:
        raise RuntimeError("数据库里没有 reports 记录，先执行 yanbao index")

    has_vec_table = conn.execute(
        "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='chunk_vectors'"
    ).fetchone()[0]
    if include_vectors and not has_vec_table:
        warnings.append("库中没有 chunk_vectors 表，导出为无向量快照")
        include_vectors = False

    missing_reports = 0
    vectored = 0
    total = 0
    last_id = -1

    while True:
        take = BATCH_SIZE if limit is None else min(BATCH_SIZE, limit - total)
        if take <= 0:
            break
        rows = conn.execute(
            "SELECT chunk_id, info_code, chunk_index, chunk_text FROM text_chunks "
            "WHERE chunk_id > ? ORDER BY chunk_id LIMIT ?",
            (last_id, take),
        ).fetchall()
        if not rows:
            break
        last_id = rows[-1]["chunk_id"]

        vectors: dict[int, list[float]] = {}
        if include_vectors:
            ids = [r["chunk_id"] for r in rows]
            placeholders = ",".join("?" * len(ids))
            for row in conn.execute(
                f"SELECT chunk_id, embedding FROM chunk_vectors WHERE chunk_id IN ({placeholders})",
                ids,
            ):
                try:
                    vectors[row["chunk_id"]] = _parse_vec(row["embedding"], dim)
                except (ValueError, TypeError) as exc:
                    warnings.append(
                        f"chunk {row['chunk_id']} 的向量无法解析（{exc}），已跳过"
                    )

        for row in rows:
            info_code = row["info_code"]
            meta = reports.get(info_code)
            if meta is None:
                missing_reports += 1
                continue
            vector = vectors.get(row["chunk_id"]) if include_vectors else None
            if vector is not None:
                vectored += 1
            total += 1
            yield {
                "text": row["chunk_text"],
                "vector": vector,
                "source": {
                    "info_code": info_code,
                    "title": meta.get("title") or "",
                    "chunk_index": row["chunk_index"],
                    "report_date": meta.get("report_date") or "",
                    "stock_code": meta.get("stock_code") or "",
                    "org": meta.get("org") or "",
                    "yanbao_chunk_id": row["chunk_id"],
                },
            }

    if missing_reports:
        warnings.append(
            f"{missing_reports} 个 chunk 的所属研报不在 reports 表中，已跳过"
        )
    if include_vectors and total and vectored < total:
        warnings.append(
            f"向量覆盖不完整：{vectored}/{total} 条 chunk 有向量，"
            "其余在 TS 侧只参与 id 校验、不参与向量检索"
        )


def main() -> int:
    parser = argparse.ArgumentParser(description="导出 yanbao 语料为 p2p-rag 快照")
    parser.add_argument(
        "--yanbao-root",
        default=None,
        help="yanbao-mcp 仓库根目录（默认：环境变量 YANBAO_ROOT → 仓库同级 yanbao-mcp 目录）",
    )
    parser.add_argument(
        "--db",
        type=Path,
        default=None,
        help="yanbao SQLite 路径（默认：环境变量 YANBAO_DB_PATH → <yanbao-root>/data/reports.db）",
    )
    parser.add_argument("--out", type=Path, required=True, help="输出目录")
    parser.add_argument("--domain", default="yanbao-reports", help="语料域标识")
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--version", default=DEFAULT_VERSION)
    parser.add_argument("--quant", default=DEFAULT_QUANT)
    parser.add_argument("--dim", type=int, default=DEFAULT_DIM)
    parser.add_argument("--norm", default=DEFAULT_NORM)
    parser.add_argument("--chunk-size", type=int, default=DEFAULT_CHUNK_SIZE)
    parser.add_argument("--chunk-overlap", type=int, default=DEFAULT_CHUNK_OVERLAP)
    parser.add_argument("--no-vectors", action="store_true", help="不导出向量")
    parser.add_argument("--fake", type=int, default=0, help="生成 N 条合成语料（冒烟用）")
    parser.add_argument(
        "--limit", type=int, default=None, help="最多导出多少条 chunk（真实库调试用）"
    )
    parser.add_argument(
        "--partial-vectors",
        action="store_true",
        help="冒烟用：让部分 chunk 缺向量，用于验证部分向量化路径",
    )
    parser.add_argument(
        "--chunk-params-from",
        choices=("yanbao", "cli"),
        default="yanbao",
        help="切块参数来源：yanbao=读 yanbao 的实际配置（默认），cli=用命令行参数",
    )
    args = parser.parse_args()

    warnings: list[str] = []

    # yanbao-mcp 的位置：命令行 → 环境变量 → 同级目录；解析不到就显式报错
    # （--fake 冒烟模式不碰真实语料，不需要数据库）
    yanbao_root = resolve_yanbao_root(args.yanbao_root)
    explicit_root = args.yanbao_root or os.environ.get("YANBAO_ROOT")
    if yanbao_root is None and explicit_root:
        raise SystemExit(
            f"[error] 指定的 yanbao-mcp 路径不存在或不是目录：{explicit_root}\n"
            f"{missing_hint()}"
        )
    db_path = resolve_db_path(args.db, yanbao_root)
    if db_path is None and not args.fake:
        raise SystemExit(f"[error] 找不到 yanbao 数据库。\n{missing_hint()}")
    args.db = db_path

    # 切块参数必须与 yanbao 实际使用的值一致，否则 chunker_fp 是假的
    chunk_size, chunk_overlap = args.chunk_size, args.chunk_overlap
    if args.chunk_params_from == "yanbao" and not args.fake:
        yanbao_params = _yanbao_chunk_params(yanbao_root)
        if yanbao_params:
            chunk_size, chunk_overlap = yanbao_params
        else:
            warnings.append(
                "读不到 yanbao 的切块参数，改用默认值 "
                f"{chunk_size}/{chunk_overlap}（chunk 文本来自 yanbao 现有切块结果，"
                "因此 chunker_fp 仅供广播参考）"
            )

    fp = embed_fp(args.model, args.version, args.quant, args.dim, args.norm)

    args.out.mkdir(parents=True, exist_ok=True)
    chunks_path = args.out / "chunks.jsonl"
    chunk_count = 0
    vector_count = 0

    with open(chunks_path, "w", encoding="utf-8") as fh:
        if args.fake:
            records = _fake_records(args.fake, args.dim, args.domain)
            if args.partial_vectors:
                # 每 3 条丢 1 条向量：模拟「语料只被部分向量化」
                for i, record in enumerate(records):
                    if i % 3 == 0:
                        record["vector"] = None
                warnings.append(
                    f"冒烟模式：已丢弃部分向量（约 {len(records) // 3} 条），"
                    "用于验证部分向量化路径"
                )
            source = {"kind": "synthetic", "generated_at": _now()}
            stream = iter(records)
        else:
            conn = _connect_ro(args.db)
            try:
                _enable_sqlite_vec(conn)
                stream = _iter_db_records(
                    conn,
                    include_vectors=not args.no_vectors,
                    dim=args.dim,
                    limit=args.limit,
                    warnings=warnings,
                )
                source = {
                    "kind": "yanbao-sqlite",
                    "db_path": str(args.db),
                    "generated_at": _now(),
                }
            except Exception:
                conn.close()
                raise

        try:
            for record in stream:
                vector = record.get("vector")
                # 维度自检：向量维度必须与声明一致，否则说明 embed 配置对不上
                if vector and len(vector) != args.dim:
                    raise RuntimeError(
                        f"向量维度 {len(vector)} 与声明的 dim={args.dim} 不一致，"
                        "多半是 embed_fp 配错了模型"
                    )
                payload: dict = {
                    "chunk_id": chunk_id(args.domain, record["text"], fp),
                    "domain": args.domain,
                    "embed_fp": fp,
                    "text": record["text"],
                    "source": record["source"],
                }
                if vector:
                    payload["vector"] = [round(v, 6) for v in vector]
                    vector_count += 1
                chunk_count += 1
                fh.write(json.dumps(payload, ensure_ascii=False) + "\n")
        finally:
            if not args.fake:
                conn.close()

    if chunk_count == 0:
        raise RuntimeError(
            "导出结果为空：数据库里没有可用 chunk，先执行 yanbao index --full"
        )

    manifest = {
        "format": "p2p-rag-corpus",
        "format_version": 1,
        "domain": args.domain,
        "embed_fp": fp,
        "embed": {
            "model": args.model,
            "version": args.version,
            "quant": args.quant,
            "dim": args.dim,
            "norm": args.norm,
        },
        "chunker_fp": chunker_fp(chunk_size, chunk_overlap),
        "chunk_size": chunk_size,
        "chunk_overlap": chunk_overlap,
        "chunk_count": chunk_count,
        "vector_count": vector_count,
        "vector_coverage": round(vector_count / chunk_count, 6) if chunk_count else 0,
        "has_vectors": vector_count > 0,
        "source": source,
        "warnings": warnings,
    }
    (args.out / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    print(f"[ok] {args.out/'manifest.json'}")
    print(f"[ok] {chunks_path}  chunks={chunk_count} vectors={vector_count}")
    print(f"     embed_fp={fp} domain={args.domain}")
    for w in warnings:
        print(f"     [warn] {w}")
    return 0


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


if __name__ == "__main__":
    raise SystemExit(main())
