"""生成跨语言共享测试向量。

输出（仓库根目录下）：
  fixtures/test-vectors.json   —— 归一化 / embed_fp / chunk_id 的期望值
  fixtures/chunk-parity.json   —— 切块边界期望值（以 yanbao-mcp 真实切块器为准）
  fixtures/chunk-fuzz.json     —— 随机化差分语料（yanbao 真实切块器 vs TS 移植版）

用法：
    python tools/py-contract/make_fixtures.py
    python tools/py-contract/make_fixtures.py --fuzz-cases 200 --seed 7
    python tools/py-contract/make_fixtures.py --allow-fallback   # 拿不到 yanbao 时降级
    python tools/py-contract/make_fixtures.py --yanbao-root /path/to/yanbao-mcp

设计要点：
- 切块基准**必须**来自 yanbao-mcp 的真实 `chunk_text`；拿不到时默认直接失败，
  只有显式 `--allow-fallback` 才允许降级到契约自带实现（降级会在 fixture 里标注 source）。
- fixture 里记录 yanbao 的**有效** CHUNK_SIZE / CHUNK_OVERLAP（.env 可覆盖），
  两侧测试必须按 fixture 里的值调用，否则环境一改就假绿/假红。
- yanbao-mcp 的位置**不写死**：按 `--yanbao-root` → 环境变量 `YANBAO_ROOT`
  → 仓库同级目录 `<父目录>/yanbao-mcp` 的顺序解析（见 paths.py）。
"""

from __future__ import annotations

import argparse
import json
import random
import sys
import types
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))

from paths import missing_hint, resolve_yanbao_root  # noqa: E402
from rag_contract import (  # noqa: E402
    CHUNK_OVERLAP,
    CHUNK_SIZE,
    chunk_id,
    chunk_text,
    chunker_fp,
    embed_fp,
    normalize_text,
)

# 用 chr() 构造，避免源码里的组合音节 / 兼容字符被编辑器自动规范化成另一种形式
NFC_CAFE = "caf" + chr(0x00E9)          # café（预组合）
NFD_CAFE = "cafe" + chr(0x0301)         # café（组合音节，NFKC 后回到预组合）
NFC_CAFE_UPPER = "CAF" + chr(0x00C9)      # CAFÉ（预组合）
NFD_CAFE_UPPER = "CAFE" + chr(0x0301)     # CAFÉ（组合音节）
ANGSTROM_SIGN = chr(0x212B)              # Å（兼容字符 → NFKC 归一为 Å）

DEFAULT_FUZZ_CASES = 100
DEFAULT_FUZZ_SEED = 20261118

EMBED_CASES = [
    {
        "name": "yanbao-baseline",
        "model": "BAAI/bge-small-zh-v1.5",
        "version": "v1.5",
        "quant": "fp32",
        "dim": 512,
        "norm": "l2",
    },
    {
        "name": "bge-m3-design-example",
        "model": "BAAI/bge-m3",
        "version": "1.2.0",
        "quant": "fp16",
        "dim": 1024,
        "norm": "l2",
    },
]

TEXT_CASES = [
    {
        "name": "plain-ascii",
        "domain": "yanbao-reports",
        "text": "Revenue grew 12% YoY to RMB 3.4bn; gross margin expanded 180bps.",
    },
    {
        "name": "cjk-mixed",
        "domain": "yanbao-reports",
        "text": "公司发布2026年半年报，营收同比增长12.3%，归母净利润为3.42亿元。\n"
                "产能方面，光伏硅片产能提升至8GW，订单能见度延伸至2027年上半年。",
    },
    {
        "name": "nfkc-fullwidth",
        "domain": "yanbao-reports",
        "text": "ＮＥＴ　ＲＥＶＥＮＵＥ：１２３．４５亿元（同比＋６．７％）　ＰＥ＝２５．３倍",
    },
    {
        "name": "ligature-and-circle",
        "domain": "yanbao-reports",
        "text": "ﬁrst coöperate ① ② ③ Ⅳ ⅔",
    },
    {
        "name": "zero-width",
        "domain": "yanbao-reports",
        "text": "产\u200b能利\u200d率\ufeff与订\u200c单量",
    },
    {
        "name": "nbsp-and-various-spaces",
        "domain": "yanbao-reports",
        "text": "价格\u00a0区间\u3000稳定　库存\u202f周转",
    },
    {
        "name": "astral-emoji",
        "domain": "yanbao-reports",
        "text": "出货指引：📈 12GW；风险提示：⚠️ 单一客户依赖",
    },
    {
        "name": "same-id-after-normalize",
        "domain": "yanbao-reports",
        "text": "产能扩张",
        "normalize_equivalent_variants": [
            "产能扩张",
            "  产能扩张  ",
            "产\u200b能扩张",
            "产能\ufeff扩张",
        ],
    },
    {
        # 归一化只折叠空白，不删除词间空白：内部空白不同 → 不同 id（契约 §2）
        "name": "internal-whitespace-differs",
        "domain": "yanbao-reports",
        "text": "产能扩张",
        "differs_from": ["产能　扩张", "产能\u00a0扩张"],
    },
    # ---- 以下为 Unicode 覆盖面补充 ----
    {
        # NFD 组合音节 → NFKC 组合成 NFC，两种写法必须同 id
        # 用显式转义写 NFD，避免源码里的组合音节被编辑器自动改成预组合形式
        "name": "nfd-vs-nfc",
        "domain": "yanbao-reports",
        "text": NFC_CAFE,
        "normalize_equivalent_variants": [
            NFC_CAFE,
            NFD_CAFE,
            "  " + NFC_CAFE + "  ",
        ],
        "differs_from": [NFC_CAFE_UPPER, NFD_CAFE_UPPER],
    },
    {
        # 兼容字符：数学花体 / 圈数字 / 罗马数字 / 兼容汉字
        "name": "compatibility-symbols",
        "domain": "yanbao-reports",
        "text": "𝔘𝔫𝔦𝔠𝔬𝔡𝔢 ㍿ Ⅻ ㉑ ｱｲｳ",
    },
    {
        # 角符号 U+212B → Å；带圈 @ → @
        "name": "angstrom-and-at",
        "domain": "yanbao-reports",
        "text": ANGSTROM_SIGN + " 温度 ∠ 角度 Ⓐ ⓐ ＠邮箱",
    },
    {
        # 行分隔符 / 段分隔符（U+2028 / U+2029）在归一化里被映射成空格
        "name": "line-and-paragraph-separator",
        "domain": "yanbao-reports",
        "text": "营收\u2028增长\u2029回落",
    },
    {
        # 双向文本 + 阿拉伯数字（多字节、多书写系统）
        "name": "rtl-and-arabic",
        "domain": "yanbao-reports",
        "text": "Revenue עברית ١٢٣ ٣٫٤",
    },
    {
        # 只有零宽字符 → 归一化后为空串
        "name": "only-zero-width",
        "domain": "yanbao-reports",
        "text": "\u200b\u200c\u200d\ufeff",
    },
    {
        # 只有空白 → 归一化后为空串
        "name": "only-whitespace",
        "domain": "yanbao-reports",
        "text": "\u00a0\u3000\u2003\u2009 \t\n",
    },
    {
        # 软连字符 U+00AD 不是空白，NFKC 也不删除 → 必须原样保留
        "name": "soft-hyphen-preserved",
        "domain": "yanbao-reports",
        "text": "co\u00adoperate",
    },
]

CHUNK_SAMPLES = [
    (
        "short-paragraph",
        "公司发布2026年半年报，营收同比增长12.3%，归母净利润为3.42亿元。",
    ),
    (
        "multi-paragraph",
        "公司发布2026年半年报，营收同比增长12.3%。\n\n"
        "产能方面，光伏硅片产能提升至8GW。\n\n"
        "订单方面，长协订单覆盖未来四个季度，交付节奏稳定。",
    ),
    (
        "long-paragraph-over-limit",
        "公司在2026年半年报中表示，"
        + "上游原材料价格自二季度以来回落至合理区间，主要产品毛利率环比改善。" * 40
        + "管理层对全年指引维持谨慎乐观。",
    ),
    (
        "mixed-separators",
        "第一节：产能。产线布局持续推进；第二节：订单。可见订单充足；"
        "第三节：价格，产品价格保持稳定，第四部分：库存，库存周转天数下降。",
    ),
    (
        "astral-and-cjk",
        "📈 出货量创新高，产能利用率维持高位；⚠️ 需关注海外需求波动。",
    ),
]

# ---- 随机化差分语料 ----
# 目标是覆盖 yanbao `chunk_text` 的全部分支：
#   - 段落切分（\n\n）
#   - 超长段落硬切 / 句读处断开
#   - 重叠块构建（含「上一片段超长 → 取尾部」分支）
#   - 首尾空白剥离（含 Python str.strip() 的全部空白字符）
#   - Unicode 边界（emoji 代理对、零宽、NBSP、表意空格、组合音节）
FUZZ_FRAGMENTS = [
    "公司发布2026年半年报，营收同比增长12.3%，归母净利润为3.42亿元。",
    "产能方面，光伏硅片产能提升至8GW，产能利用率维持高位。",
    "订单方面，长协订单覆盖未来四个季度，交付节奏稳定。",
    "第一节：产能。产线布局持续推进；第二节：订单。可见订单充足。",
    "产品价格保持稳定，库存周转天数下降，经营性现金流改善。",
    "Revenue grew 12% YoY to RMB 3.4bn; gross margin expanded 180bps.",
    "上游原材料价格自二季度以来回落至合理区间，主要产品毛利率环比改善。",
    "管理层对全年指引维持谨慎乐观，强调将继续聚焦主业投入。",
    "📈 出货量创新高，产能利用率维持高位；⚠️ 需关注海外需求波动。",
    "①②③ Ⅳ ⅔ ﬁrst coöperate 𝔘𝔫𝔦𝔠𝔬𝔡𝔢 ㍿",
    "价格\u00a0区间\u3000稳定\u202f库存\u2009周转",
    "产\u200b能利\u200d率\ufeff与订\u200c单量",
    "行分隔\u2028段分隔\u2029混排",
    "café é́ combining",
    "\u00a0\u3000\u2003\u202f\u205f\u1680\u0085",
    "!!!???;;;,,,....",
    "—–―‖「」『』",
    "Ω α β γ δ π",
    "０１２３４５６７８９",
    "a",
]

FUZZ_JOINERS = [
    "\n\n",
    "\n",
    "。",
    "；",
    "，",
    " ",
    "\u00a0",
    "\u3000",
    "\u2003",
    "",
]

FUZZ_EDGES = [
    "",
    " ",
    "\u00a0",
    "\u3000",
    "\u200b",
    "\ufeff",
    "\n",
    "\u2028",
    "\t",
    "\u001c",
]


def _install_pypdf_stub() -> None:
    """yanbao.extractor 顶层 import pypdf，但切块器根本不用它。

    为了让 fixture 生成保持「零第三方依赖」，在缺 pypdf 时注入一个
    只够 import 成功的占位模块（真正调用 PdfReader 会直接抛错）。
    """
    stub = types.ModuleType("pypdf")

    class _MissingPdfReader:  # pragma: no cover - 仅占位
        def __init__(self, *args: object, **kwargs: object) -> None:
            raise RuntimeError("pypdf 未安装：真实提取 PDF 需要安装 pypdf")

    stub.PdfReader = _MissingPdfReader  # type: ignore[attr-defined]
    sys.modules["pypdf"] = stub


def _load_yanbao_chunker(root: Path):
    """加载 yanbao-mcp 的真实切块器，返回 (函数, source, size, overlap)。"""
    if not root.exists():
        raise RuntimeError(f"找不到 yanbao-mcp 仓库：{root}\n{missing_hint()}")
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))

    try:
        from yanbao.extractor import chunk_text as yanbao_chunk_text  # noqa: E402
    except ModuleNotFoundError as exc:
        if exc.name != "pypdf":
            raise
        print(
            "[warn] pypdf 未安装，注入占位模块以便导入 yanbao.extractor（切块器不依赖 pypdf）",
            file=sys.stderr,
        )
        _install_pypdf_stub()
        from yanbao.extractor import chunk_text as yanbao_chunk_text  # noqa: E402

    from yanbao.config import CHUNK_OVERLAP as YANBAO_OVERLAP  # noqa: E402
    from yanbao.config import CHUNK_SIZE as YANBAO_SIZE  # noqa: E402

    return (
        yanbao_chunk_text,
        "yanbao-mcp:yanbao/extractor.py:chunk_text",
        int(YANBAO_SIZE),
        int(YANBAO_OVERLAP),
    )


def _yanbao_chunker(allow_fallback: bool, root: Path | None):
    """优先使用 yanbao-mcp 的真实切块器作为基准。

    拿不到时：默认直接失败；显式 --allow-fallback 才降级到契约自带实现。
    """
    try:
        if root is None:
            raise RuntimeError(
                "解析不到 yanbao-mcp 仓库位置（--yanbao-root / YANBAO_ROOT / 同级目录都没命中）"
            )
        return _load_yanbao_chunker(root)
    except Exception as exc:  # pragma: no cover - 环境相关
        if not allow_fallback:
            raise SystemExit(
                f"[error] 无法加载 yanbao 真实切块器：{exc}\n"
                "        切块基准必须来自 yanbao-mcp，不允许静默降级。\n"
                f"        {missing_hint()}\n"
                "        若确实要降级，显式加 --allow-fallback（fixture 会标注 source）。"
            ) from exc
        print(
            f"[warn] 无法导入 yanbao 切块器（{exc}），降级为契约自带实现",
            file=sys.stderr,
        )
        return chunk_text, "rag_contract.chunk_text", CHUNK_SIZE, CHUNK_OVERLAP


def build_vectors(chunk_size: int, chunk_overlap: int) -> dict:
    cases = []
    for embed in EMBED_CASES:
        fp = embed_fp(
            embed["model"],
            embed["version"],
            embed["quant"],
            embed["dim"],
            embed["norm"],
        )
        cases.append(
            {
                "kind": "embed_fp",
                "name": embed["name"],
                "input": {
                    "model": embed["model"],
                    "version": embed["version"],
                    "quant": embed["quant"],
                    "dim": embed["dim"],
                    "norm": embed["norm"],
                },
                "expected_embed_fp": fp,
            }
        )

    for size, overlap in ((chunk_size, chunk_overlap), (256, 32)):
        cases.append(
            {
                "kind": "chunker_fp",
                "name": f"chunker-{size}-{overlap}",
                "input": {"chunk_size": size, "chunk_overlap": overlap},
                "expected_chunker_fp": chunker_fp(size, overlap),
            }
        )

    fp = embed_fp(
        EMBED_CASES[0]["model"],
        EMBED_CASES[0]["version"],
        EMBED_CASES[0]["quant"],
        EMBED_CASES[0]["dim"],
        EMBED_CASES[0]["norm"],
    )
    for case in TEXT_CASES:
        normalized = normalize_text(case["text"])
        entry = {
            "kind": "chunk_id",
            "name": case["name"],
            "input": {
                "domain": case["domain"],
                "text": case["text"],
                "embed_fp": fp,
            },
            "expected_normalized": normalized,
            "expected_chunk_id": chunk_id(case["domain"], case["text"], fp),
        }
        if "normalize_equivalent_variants" in case:
            entry["equivalent_variants"] = [
                {
                    "text": v,
                    "expected_chunk_id": chunk_id(case["domain"], v, fp),
                }
                for v in case["normalize_equivalent_variants"]
            ]
        if "differs_from" in case:
            entry["different_variants"] = [
                {
                    "text": v,
                    "expected_chunk_id": chunk_id(case["domain"], v, fp),
                }
                for v in case["differs_from"]
            ]
        cases.append(entry)

    return {
        "format": "p2p-rag-contract-vectors",
        "format_version": 1,
        "chunk_size": chunk_size,
        "chunk_overlap": chunk_overlap,
        "default_embed": EMBED_CASES[0],
        "cases": cases,
    }


def build_chunk_parity(chunker, source: str, chunk_size: int, chunk_overlap: int) -> dict:
    samples = []
    for name, text in CHUNK_SAMPLES:
        chunks = chunker(text)
        samples.append(
            {
                "name": name,
                "text": text,
                "expected_chunks": [{"text": c, "length": n} for c, n in chunks],
            }
        )
    return {
        "format": "p2p-rag-chunk-parity",
        "format_version": 1,
        "source": source,
        "chunk_size": chunk_size,
        "chunk_overlap": chunk_overlap,
        "samples": samples,
    }


def _fuzz_text(rng: random.Random) -> str:
    """随机拼一段文本：片段 + 随机连接符 + 随机首尾空白。"""
    count = rng.randint(1, 7)
    parts = [rng.choice(FUZZ_FRAGMENTS) for _ in range(count)]
    joiner = rng.choice(FUZZ_JOINERS)
    body = joiner.join(parts)
    text = rng.choice(FUZZ_EDGES) + body + rng.choice(FUZZ_EDGES)
    # 约 1/4 的样本故意超长，触发 _split_long / 重叠块分支
    if rng.random() < 0.25:
        text = text * rng.randint(2, 6)
    return text


def build_chunk_fuzz(
    chunker, source: str, chunk_size: int, chunk_overlap: int, cases: int, seed: int
) -> dict:
    rng = random.Random(seed)
    samples = []
    for i in range(cases):
        text = _fuzz_text(rng)
        chunks = chunker(text)
        samples.append(
            {
                "name": f"fuzz-{i:03d}",
                "text": text,
                "expected_chunks": [{"text": c, "length": n} for c, n in chunks],
            }
        )
    return {
        "format": "p2p-rag-chunk-fuzz",
        "format_version": 1,
        "source": source,
        "chunk_size": chunk_size,
        "chunk_overlap": chunk_overlap,
        "seed": seed,
        "cases": samples,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="生成跨语言共享测试向量")
    parser.add_argument(
        "--allow-fallback",
        action="store_true",
        help="拿不到 yanbao 真实切块器时降级为契约自带实现（默认直接失败）",
    )
    parser.add_argument("--fuzz-cases", type=int, default=DEFAULT_FUZZ_CASES)
    parser.add_argument("--seed", type=int, default=DEFAULT_FUZZ_SEED)
    parser.add_argument(
        "--yanbao-root",
        default=None,
        help="yanbao-mcp 仓库根目录（默认：环境变量 YANBAO_ROOT → 仓库同级 yanbao-mcp 目录）",
    )
    args = parser.parse_args()

    yanbao_root = resolve_yanbao_root(args.yanbao_root)
    chunker, source, chunk_size, chunk_overlap = _yanbao_chunker(
        args.allow_fallback, yanbao_root
    )

    fixtures_dir = REPO_ROOT / "fixtures"
    fixtures_dir.mkdir(parents=True, exist_ok=True)

    vectors = build_vectors(chunk_size, chunk_overlap)
    vectors_path = fixtures_dir / "test-vectors.json"
    vectors_path.write_text(
        json.dumps(vectors, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    parity = build_chunk_parity(chunker, source, chunk_size, chunk_overlap)
    parity_path = fixtures_dir / "chunk-parity.json"
    parity_path.write_text(
        json.dumps(parity, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    fuzz = build_chunk_fuzz(
        chunker, source, chunk_size, chunk_overlap, args.fuzz_cases, args.seed
    )
    fuzz_path = fixtures_dir / "chunk-fuzz.json"
    fuzz_path.write_text(json.dumps(fuzz, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"[ok] {vectors_path} ({len(vectors['cases'])} cases)")
    print(
        f"[ok] {parity_path} ({len(parity['samples'])} samples, "
        f"source={parity['source']}, size={chunk_size}, overlap={chunk_overlap})"
    )
    print(
        f"[ok] {fuzz_path} ({len(fuzz['cases'])} cases, seed={fuzz['seed']}, "
        f"source={fuzz['source']})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
