"""契约一致性测试（Python 侧）。

与 TS 侧 `packages/core/test/*.test.ts` 跑**同一份** fixtures：
任一侧改动算法，另一侧必须失败。

用法：
    python tools/py-contract/test_contract.py
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))

from rag_contract import (  # noqa: E402
    chunk_id,
    chunk_text,
    chunker_fp,
    embed_fp,
    normalize_text,
)

FIXTURES = REPO_ROOT / "fixtures"


def _load(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


class ContractVectorsTest(unittest.TestCase):
    """契约 I1 / I2 / I3：与 TS 侧共享的期望值。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.vectors = _load("test-vectors.json")

    def test_embed_fp_matches(self) -> None:
        cases = [c for c in self.vectors["cases"] if c["kind"] == "embed_fp"]
        self.assertTrue(cases, "fixture 里应有 embed_fp 用例")
        for case in cases:
            with self.subTest(case=case["name"]):
                actual = embed_fp(
                    case["input"]["model"],
                    case["input"]["version"],
                    case["input"]["quant"],
                    case["input"]["dim"],
                    case["input"]["norm"],
                )
                self.assertEqual(actual, case["expected_embed_fp"])

    def test_chunker_fp_matches(self) -> None:
        cases = [c for c in self.vectors["cases"] if c["kind"] == "chunker_fp"]
        self.assertTrue(cases, "fixture 里应有 chunker_fp 用例")
        for case in cases:
            with self.subTest(case=case["name"]):
                self.assertEqual(
                    chunker_fp(
                        case["input"]["chunk_size"],
                        case["input"]["chunk_overlap"],
                    ),
                    case["expected_chunker_fp"],
                )

    def test_normalize_matches(self) -> None:
        cases = [c for c in self.vectors["cases"] if c["kind"] == "chunk_id"]
        self.assertTrue(cases, "fixture 里应有 chunk_id 用例")
        for case in cases:
            with self.subTest(case=case["name"]):
                self.assertEqual(
                    normalize_text(case["input"]["text"]),
                    case["expected_normalized"],
                )

    def test_chunk_id_matches(self) -> None:
        cases = [c for c in self.vectors["cases"] if c["kind"] == "chunk_id"]
        for case in cases:
            with self.subTest(case=case["name"]):
                self.assertEqual(
                    chunk_id(
                        case["input"]["domain"],
                        case["input"]["text"],
                        case["input"]["embed_fp"],
                    ),
                    case["expected_chunk_id"],
                )

    def test_equivalent_variants_share_id(self) -> None:
        for case in self.vectors["cases"]:
            for variant in case.get("equivalent_variants", []):
                with self.subTest(case=case["name"], variant=variant["text"]):
                    self.assertEqual(
                        chunk_id(
                            case["input"]["domain"],
                            variant["text"],
                            case["input"]["embed_fp"],
                        ),
                        variant["expected_chunk_id"],
                    )

    def test_internal_whitespace_differs(self) -> None:
        """归一化保留词间空白：内部空白不同 → 不同 id。"""
        for case in self.vectors["cases"]:
            for variant in case.get("different_variants", []):
                with self.subTest(case=case["name"], variant=variant["text"]):
                    self.assertNotEqual(
                        chunk_id(
                            case["input"]["domain"],
                            variant["text"],
                            case["input"]["embed_fp"],
                        ),
                        case["expected_chunk_id"],
                    )


class ChunkParityTest(unittest.TestCase):
    """契约 I4 / I5：切块边界与 yanbao-mcp 真实切块器一致。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.parity = _load("chunk-parity.json")
        cls.fuzz = _load("chunk-fuzz.json")

    def _assert_parity(
        self,
        sample: dict,
        size: int,
        overlap: int,
    ) -> None:
        actual = chunk_text(sample["text"], size, overlap)
        expected = sample["expected_chunks"]
        self.assertEqual(len(actual), len(expected), f"{sample['name']} chunk 数量不一致")
        for i, (a, e) in enumerate(zip(actual, expected)):
            self.assertEqual(a[0], e["text"], f"chunk {i} 文本不一致")
            self.assertEqual(a[1], e["length"], f"chunk {i} 长度不一致")

    def test_chunk_parity(self) -> None:
        for sample in self.parity["samples"]:
            with self.subTest(sample=sample["name"]):
                self._assert_parity(
                    sample, self.parity["chunk_size"], self.parity["chunk_overlap"]
                )

    def test_chunk_fuzz(self) -> None:
        """随机化差分：100 组随机语料与 yanbao 真实切块器逐块一致。"""
        cases = self.fuzz["cases"]
        self.assertTrue(cases, "fuzz fixture 不应为空")
        for sample in cases:
            with self.subTest(sample=sample["name"]):
                self._assert_parity(
                    sample, self.fuzz["chunk_size"], self.fuzz["chunk_overlap"]
                )

    def test_chunk_size_limit(self) -> None:
        limit = self.parity["chunk_size"]
        for sample in self.parity["samples"]:
            for _text, length in chunk_text(
                sample["text"], self.parity["chunk_size"], self.parity["chunk_overlap"]
            ):
                self.assertLessEqual(length, limit, sample["name"])

        fuzz_limit = self.fuzz["chunk_size"]
        for sample in self.fuzz["cases"]:
            for _text, length in chunk_text(
                sample["text"], self.fuzz["chunk_size"], self.fuzz["chunk_overlap"]
            ):
                self.assertLessEqual(length, fuzz_limit, sample["name"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
