"""外部语料工厂（yanbao-mcp）的路径解析。

**为什么单独抽一个模块**：仓库里有 4 个 Python 工具需要 yanbao-mcp 的仓库根与
SQLite 路径（导出语料、生成切块基准、两个诊断脚本）。此前它们各自写死
`C:\\work\\yanbao-mcp` 这类**本机绝对路径** —— 换一台机器就全部失效，
公开仓库里还会暴露本地目录结构。

**解析优先级**（先命中先用）：

1. 命令行显式参数 `--yanbao-root` / `--db`
2. 环境变量 `YANBAO_ROOT` / `YANBAO_DB_PATH`
3. 仓库同级目录 `<仓库父目录>/yanbao-mcp`（两个仓库并排放的常见布局）
4. `<仓库父目录>/yanbao-mcp/data/reports.db`（数据库默认位置）

**显式指定的路径无效时直接报错**，不回退到自动探测 —— 用户点名了 A 目录却
静默去读 B 目录，比报错难查得多。只有**完全没指定**时才去探测同级目录。

**解析不出来就显式报错**，不做静默降级 —— 本项目的硬规矩是
「失败必须显式」，静默用一个错的路径比报错难查得多。

用法示例：

```bash
# 自动探测（同级目录布局）
python tools/export_corpus.py --out corpus/yanbao-reports

# 显式指定
python tools/export_corpus.py --yanbao-root /path/to/yanbao-mcp --out corpus/yanbao-reports

# 用环境变量
YANBAO_ROOT=/path/to/yanbao-mcp YANBAO_DB_PATH=/path/to/reports.db \\
  python tools/export_corpus.py --out corpus/yanbao-reports
```
"""

from __future__ import annotations

import os
from pathlib import Path

# 仓库根：tools/py-contract/paths.py → 上两级
REPO_ROOT = Path(__file__).resolve().parents[2]

# 同级目录布局下的 yanbao-mcp 候选位置
SIBLING_ROOT = REPO_ROOT.parent / "yanbao-mcp"


def _candidate_roots(explicit: str | Path | None) -> list[Path]:
    """按优先级列出 yanbao-mcp 仓库根的候选路径（不去重、不校验存在性）。"""
    out: list[Path] = []
    if explicit:
        out.append(Path(explicit).expanduser())
    env = os.environ.get("YANBAO_ROOT")
    if env:
        out.append(Path(env).expanduser())
    out.append(SIBLING_ROOT)
    # 去重（保留首次出现顺序）
    seen: set[str] = set()
    uniq: list[Path] = []
    for p in out:
        key = str(p)
        if key not in seen:
            seen.add(key)
            uniq.append(p)
    return uniq


def resolve_yanbao_root(explicit: str | Path | None = None) -> Path | None:
    """解析 yanbao-mcp 仓库根；找不到返回 None（调用方负责显式报错）。

    **显式指定的路径无效时不许静默回退**：命令行 `--yanbao-root` 或环境变量
    `YANBAO_ROOT` 是用户的明确意图，指向不存在的目录应当**直接报错**，
    而不是悄悄改用同级目录 —— 否则用户会以为自己在测 A 仓、实际测的是 B 仓。
    只有「完全没指定」时才去探测仓库同级目录。
    """
    candidates = _candidate_roots(explicit)
    if explicit or os.environ.get("YANBAO_ROOT"):
        # 显式来源：只认它，不回退
        candidates = candidates[:1]
    for cand in candidates:
        try:
            if cand.is_dir():
                return cand.resolve()
        except OSError:  # pragma: no cover - 权限/路径异常
            continue
    return None


def resolve_db_path(
    explicit: str | Path | None = None,
    root: Path | None = None,
) -> Path | None:
    """解析 yanbao SQLite 路径；找不到返回 None。

    顺序：`--db` → `YANBAO_DB_PATH` → `<root>/data/reports.db`。
    显式指定的路径若不存在，一律返回 None（由调用方显式报错），
    **不回退**到自动探测 —— 否则用户点名了 A 库却静默读了 B 库。
    """
    if explicit:
        p = Path(explicit).expanduser()
        return p.resolve() if p.exists() else None
    env = os.environ.get("YANBAO_DB_PATH")
    if env:
        p = Path(env).expanduser()
        return p.resolve() if p.exists() else None
    if root is not None:
        p = root / "data" / "reports.db"
        if p.exists():
            return p.resolve()
    return None


def missing_hint() -> str:
    """给用户的「怎么配」提示（错误信息里用，避免重复写）。"""
    return (
        "找不到 yanbao-mcp 的仓库或数据库。三种配法任选其一：\n"
        f"  1. 命令行：--yanbao-root <yanbao-mcp 仓库根> [--db <reports.db 路径>]\n"
        "  2. 环境变量：YANBAO_ROOT=<yanbao-mcp 仓库根>、YANBAO_DB_PATH=<reports.db 路径>\n"
        f"  3. 目录布局：把 yanbao-mcp 放在 {REPO_ROOT.parent} 下（同名目录 yanbao-mcp）"
    )
