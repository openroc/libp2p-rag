# Contributing to libp2p-rag

Thanks for taking the time. This document is short on purpose — the rules that actually matter are few, and they
exist because the project has a hard failure mode it is designed to avoid.

## Quick setup

```bash
git clone git@github.com:openroc/libp2p-rag.git
cd libp2p-rag
npm install                # Node ≥ 24 (type stripping is on by default; 22.6 needs --experimental-strip-types)
node tools/fetch-model.ts  # ~90 MB embedding model → models/bge-small-zh-v1.5 (not committed)
```

Python **≥ 3.10** is only needed for the contract tests (`npm run test:py`).

## The checks your PR must pass

```bash
npx tsc --noEmit     # type check — 0 errors
npm test             # TS test suite — 99/99
npm run test:py     # Python-side contract tests — 9/9
```

CI (`.github/workflows/ci.yml`) runs exactly these three, plus a **live chunk diff** job that clones the public
`yanbao-mcp` repo and compares its real chunker against the TS port on 100 random documents. If the live diff
breaks, the TS chunker no longer matches the corpus factory — treat that as a protocol-level regression, not a flake.

## Repository layout

| Path | Role |
|---|---|
| `packages/core/` | Corpus + contract core — **zero third-party dependencies**. Normalization, fingerprints, chunking, snapshot loading. |
| `packages/node/` | The P2P node runtime — libp2p + `@huggingface/transformers`. Protocol, advertisements, client fan-out, replica comparison. |
| `tools/` | Corpus factory (Python), the model fetcher (TypeScript), diagnostics. |
| `fixtures/` | Test vectors shared by the TS and Python sides — both sides must consume the **same** files. |
| `docs/` | Design, progress, measurements, caveats, experiment manual (written in Chinese). |
| `docs/skill/p2p-rag-peer/` | The peer-side manual — the single in-repo copy (SKILL.md + protocol.md + troubleshooting.md + embed-query.ts). |

**The peer-side manual lives in exactly one place: `docs/skill/p2p-rag-peer/`.** There is no second copy to keep in
sync — edit that one directly.

## Rules that are not negotiable

These are the invariants the protocol depends on. A change that breaks one is not a bug fix, it is a protocol change.

1. **Length semantics are Unicode code points**, not UTF-16 units and not bytes. Whitespace handling uses an explicit
   character set — never a locale-dependent or regex-implicit one.
2. **Failures are explicit.** Every failure carries an error code. The six protocol error codes are
   `bad_request` / `embed_fp_mismatch` / `domain_not_served` / `no_vectors` / `no_corpus` / `internal_error`.
3. **`hits=[]` with `errors=[]` is illegal.** A silent empty result is the single worst outcome this project exists to
   prevent. "Nobody answered" (`unanswered`), "explicitly refused" and "here are zero hits" are three different
   states and must stay distinguishable.
4. **`errors` (real failures) and `warnings` (scope limits) are separate.** Never fold a caveat into an error, and
   never hide an error inside a warning.
5. **"Not visible" ≠ "does not exist".** Under `snippet` / `idscore` the text never leaves the domain, so
   content-level verification cannot run — report that limit, do not paper over it.
6. **Recompute, never accept.** `chunk_id` is recomputed from `chunkId(domain, normalize(text), embed_fp)`;
   `embed_fp` is derived from the embedding spec; `chunker_fp` from the chunking parameters. No field that can be
   derived is ever taken from outside.
7. **Protocol changes must be backward compatible.** The wire identifier is `/p2p-rag/search/1.0.0`. Additive
   changes are fine; anything that changes the meaning of an existing field needs a new protocol version.
8. **Report three calibers side by side** where a number can be measured more than one way. If you change a
   measurement caliber, say so explicitly in the same paragraph.

## Writing good commits and issues

- Commit subjects: `feat(...)` / `fix(...)` / `docs(...)` / `ci(...)` / `refactor(...)`, one line, imperative.
- The body should say **what changed and what was measured** — including the exact commands you ran and their
  results. "Verified" without a command and an output is not verification.
- If a change alters semantics, the commit body must state the old behavior and the new one side by side.
- Issues should be reproducible: exact command, expected output, actual output, environment (Node / Python version,
  OS). When a failure is environmental, say so and say what you ruled out.

## Adding tests

- TS tests live in `packages/*/test/*.test.ts` and are picked up by the glob in `npm test` — no manifest to update.
  Use `node --test` with the glob form: `node --test "packages/*/test/*.test.ts"`.
- Python contract tests live in `tools/py-contract/test_contract.py` and run against the **shared fixtures** in
  `fixtures/`. If the TS side changes an algorithm, the Python side must fail — that is the point of the shared
  fixtures. Add a case to `fixtures/` and both sides will exercise it.
- A new test needs a failing-then-passing story: run it before the fix and confirm it fails for the right reason.

## Changing the embedding model or the fingerprint scheme

Do not. The embedding semantics are **final** (`lowercasing → NFD diacritic removal → max_length=512 → CLS pooling →
L2 → dim=512`) and the fingerprints are pinned in `docs/contracts/retrieval-contract.md` and in
`tools/fetch-model.ts`. Changing them invalidates every corpus snapshot in existence and breaks cross-peer
compatibility. If you believe the semantics are wrong, open an issue first and discuss it — do not ship it in a PR.

## Regenerating fixtures

```bash
python tools/py-contract/make_fixtures.py --yanbao-root /path/to/yanbao-mcp
```

The generator needs the real `yanbao-mcp` chunker (or an explicit `--allow-fallback`, which stamps the fixture with
its degraded source). Regenerated fixtures must be byte-identical unless you intend a semantic change — check
`git diff` carefully.

## Code of conduct

Participation in this project is governed by [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
