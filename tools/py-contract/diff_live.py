"""切块**实时**差分测试：yanbao-mcp 真实切块器 vs TS 移植版。

`fixtures/chunk-fuzz.json` 是快照式差分（生成那一刻的 yanbao 行为被固化下来），
yanbao 之后改了切块逻辑也不会被发现。本脚本做的是**实时**差分：

    1. 用固定 seed 现场生成 N 组随机语料；
    2. 调 yanbao-mcp 的真实 `chunk_text` 算出期望分块；
    3. 把同样的语料交给 TS 移植版（packages/core/src/chunking.ts）算分块；
    4. 逐块比对，有差异就报错退出。

用法：
    python tools/py-contract/diff_live.py
    python tools/py-contract/diff_live.py --cases 300 --seed 42
    python tools/py-contract/diff_live.py --yanbao-root /path/to/yanbao-mcp
"""

from __future__ import annotations

import argparse
import json
import random
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))

from make_fixtures import (  # noqa: E402
    DEFAULT_FUZZ_CASES,
    DEFAULT_FUZZ_SEED,
    _fuzz_text,
    _yanbao_chunker,
)
from paths import missing_hint, resolve_yanbao_root  # noqa: E402

CHUNK_DUMP = REPO_ROOT / "packages" / "core" / "src" / "chunk_dump.ts"


def _ts_chunks(cases: list[dict], size: int, overlap: int) -> list[dict]:
    """调用 TS 切块器（跨进程），返回每个 case 的分块列表。"""
    payload = {
        "chunk_size": size,
        "chunk_overlap": overlap,
        "cases": cases,
    }
    with tempfile.NamedTemporaryFile(
        "w", suffix=".json", encoding="utf-8", delete=False
    ) as fh:
        json.dump(payload, fh, ensure_ascii=False)
        tmp_path = Path(fh.name)
    try:
        proc = subprocess.run(
            ["node", str(CHUNK_DUMP), str(tmp_path)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            cwd=str(REPO_ROOT),
        )
        if proc.returncode != 0:
            raise RuntimeError(f"TS 切块器执行失败：{proc.stderr.strip()}")
        return json.loads(proc.stdout)["cases"]
    finally:
        tmp_path.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="切块实时差分测试")
    parser.add_argument("--cases", type=int, default=DEFAULT_FUZZ_CASES)
    parser.add_argument("--seed", type=int, default=DEFAULT_FUZZ_SEED)
    parser.add_argument(
        "--allow-fallback",
        action="store_true",
        help="拿不到 yanbao 真实切块器时降级为契约自带实现（默认直接失败）",
    )
    parser.add_argument(
        "--yanbao-root",
        default=None,
        help="yanbao-mcp 仓库根（默认按 环境变量 → 仓库同级目录 解析）",
    )
    args = parser.parse_args()

    root = resolve_yanbao_root(args.yanbao_root)
    if root is None:
        print(f"[fail] {missing_hint()}", file=sys.stderr)
        return 2

    chunker, source, chunk_size, chunk_overlap = _yanbao_chunker(
        args.allow_fallback, root
    )

    rng = random.Random(args.seed)
    texts = [_fuzz_text(rng) for _ in range(args.cases)]
    cases = [{"name": f"live-{i:04d}", "text": t} for i, t in enumerate(texts)]

    expected = [chunker(t) for t in texts]
    actual = _ts_chunks(cases, chunk_size, chunk_overlap)

    mismatches = []
    for case, exp, act in zip(cases, expected, actual):
        exp_payload = [{"text": c, "length": n} for c, n in exp]
        act_payload = act["chunks"]
        if exp_payload != act_payload:
            mismatches.append(
                {
                    "name": case["name"],
                    "expected": exp_payload,
                    "actual": act_payload,
                }
            )

    print(f"[info] 源={source} size={chunk_size} overlap={chunk_overlap} seed={args.seed}")
    print(f"[info] 比对 {len(cases)} 组随机语料")
    if mismatches:
        print(f"[fail] {len(mismatches)} 组不一致，前 3 组：")
        for m in mismatches[:3]:
            print(f"  - {m['name']}")
            print(f"    expected: {json.dumps(m['expected'], ensure_ascii=False)[:300]}")
            print(f"    actual  : {json.dumps(m['actual'], ensure_ascii=False)[:300]}")
        return 1

    print("[ok] TS 切块器与 yanbao 真实切块器逐块一致")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
