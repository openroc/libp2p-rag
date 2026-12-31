# libp2p-rag

[![CI](https://github.com/openroc/libp2p-rag/actions/workflows/ci.yml/badge.svg)](https://github.com/openroc/libp2p-rag/actions/workflows/ci.yml)

**P2P distributed RAG and private knowledge sharing**: multiple peers each hold their own private corpus,
form a libp2p network, and serve retrieval to one another. The client fans out across domains, merges and
deduplicates, verifies every hit, and never passes through a central server.

> **English (this file) | [中文版（README.zh-CN.md）](README.zh-CN.md)**
>
> Want to "publish your own corpus as a peer" or "issue a query"? Go straight to
> **`.minimax/skills/p2p-rag-peer/SKILL.md`** (project-level skill: decision table + full serve/query flow +
> output interpretation + troubleshooting). The same manual has a **readable in-repo copy** at
> `docs/skill/p2p-rag-peer/` (the original and the copy must be maintained in sync).

---

## What it does

| Capability | Description |
|---|---|
| **Hold and serve a corpus** (`serve`) | One node can serve multiple domains; every corpus snapshot is **self-checked chunk by chunk** before loading, and the node refuses to start if it is not self-consistent |
| **Cross-peer retrieval** (`query`) | The client fans out across domains to multiple holders, merges and deduplicates, then re-ranks locally to top-k |
| **Centralization-free discovery** | gossipsub signed advertisements + LAN DHT, two planes; the candidate set is the union of both |
| **Verifiable results** | Every `chunk_id` is recomputed (content-level verification) + receipt signatures (integrity of the hit set); tampered hits are dropped and reported as errors |
| **Replica redundancy and cross-checking** | The same corpus is held by multiple replicas; the client compares cross-replica score conflicts / set divergence / tie clusters |
| **Fail-closed poisoning resistance** | Suspicious hits are **removed outright** (on by default); only three physical criteria are accepted as grounds |
| **Three response modes** | `full` (original text) / `snippet` (≤300 B summary) / `idscore` (id + score only, the text never leaves the domain) |
| **Bring your own corpus** (`import`) | Turn third-party RAG corpora (with your own vectors or raw documents) into compliant snapshots |
| **Explicit degradation semantics** | `degraded` (partial answers) / `unanswered` (nobody answered) / explicit refusal are strictly distinguished |

**One hard rule runs through the whole project**: a silent empty result of `hits=[]` **and** `errors=[]` is never allowed.
"Not visible" ≠ "does not exist" — every failure carries an error code, and every warning is exposed separately.

---

## Quick start

### Requirements

- Node.js **≥ 24** (recommended; running `.ts` directly with `node file.ts` relies on **type stripping being on by
  default** — Node 22.6 needs the explicit `--experimental-strip-types` flag; `package.json` declares `engines: >=22.6.0`)
- Run `npm install` at the repository root (`packages/node` depends on libp2p and `@huggingface/transformers`)
- Python **≥ 3.10** (only for the Python-side contract tests, `npm run test:py`)

### Get the embedding model — the one and only entry point

The embedding model (~90 MB) is **not committed** (`models/` is git-ignored). Fetch it with this single command:

```bash
node tools/fetch-model.ts
```

It downloads the fp32 ONNX snapshot of `BAAI/bge-small-zh-v1.5` into `models/bge-small-zh-v1.5`, verifies every file's
SHA256, and then **actually runs the model** to confirm the vectors match the final embedding semantics (the probe
vector hash and `embed_fp` are both pinned). Endpoint order is `HF_ENDPOINT` → `https://huggingface.co` →
`https://hf-mirror.com`, with per-file fallback — direct connections to `huggingface.co` frequently time out.

Useful flags: `--out <dir>` (fetch elsewhere), `--verify-only` (check an existing snapshot without downloading),
`--force` (re-download), `--no-self-check` (skip the "run it" check).

> Do **not** fetch the model by hand from the web. The upstream repo `BAAI/bge-small-zh-v1.5` has **no `onnx/`
> directory** at all, and the quantized/fp16 ONNX variants produce vectors that do not match the corpus snapshot —
> the same fingerprint with a different meaning, which is exactly the silent failure mode this project is designed
> to prevent. `tools/fetch-model.ts` pins the fp32 variant and rejects anything whose hash differs.

### A full loop in 30 seconds

```bash
# One command: advertise → discover → query → verify
node packages/node/src/cli.ts demo --chunks 200 --dim 64
```

### Start two nodes by hand

```bash
# Generate two synthetic corpora
node packages/node/src/cli.ts gen-corpus --domain alpha --out corpus/demo-alpha --chunks 500 --dim 512
node packages/node/src/cli.ts gen-corpus --domain beta  --out corpus/demo-beta  --chunks 500 --dim 512

# Start the nodes (start A first, then let B bootstrap to A)
node packages/node/src/cli.ts serve --corpus alpha=corpus/demo-alpha --port 9001 --announce-interval 2000
node packages/node/src/cli.ts serve --corpus beta=corpus/demo-beta  --port 9002 --bootstrap /ip4/127.0.0.1/tcp/9001
```

After startup you should see: `[node] peer=<peer id>`, `[node] listen /ip4/127.0.0.1/tcp/9001/p2p/<peer id>`,
`[node] 持有域：alpha` (holding domain: alpha), the announcement interval, and the IP-colocation penalty status.

### Issue one query

```bash
# Export a query vector from a corpus directory (it also carries embed_fp)
node packages/node/src/cli.ts gen-vector --corpus corpus/demo-alpha --topic 0 --out corpus/q.json

# Standalone query process
node packages/node/src/cli.ts query --domain alpha --vector corpus/q.json \
  --bootstrap /ip4/127.0.0.1/tcp/9001 --settle 1500 --topic-wait 5000
```

The output looks like:

```
[discovery] routePeers=1 dhtPeers=1 candidates=1
[peer] 12D3Koo… ok hits=3
[unanswered] false
[metrics] queries_sent=1 ok=1 rejected=0 timeout=0 error=0 bytes_down=…
#1 score=0.98 receipt=true content_verified=true c48c2c7a…
```

> **`--bootstrap` does not need a peer id** (`/ip4/127.0.0.1/tcp/9001` is enough).
> For precise addressing append `/p2p/<real peer id>`; take the peer id from the `[node] peer=...` line of the serve log.
> **Never copy placeholders from the docs** (`<A>`, `<peerId>`) — they are not valid peer ids and make every dial fail.

### Publish your own RAG corpus

A third-party peer runs `serve` over **its own** RAG corpus. Two input shapes are supported:

```bash
# ① records mode: chunks and vectors you produced yourself (your own embedding model)
node packages/node/src/cli.ts import --domain acme-rag-v1 --out corpus/acme-rag-v1 \
  --records my-records.jsonl \
  --embed-model acme-embed-v1 --embed-version 1.0.0 --embed-quant fp32 --embed-dim 512 --embed-norm l2

# ①' docs mode: raw documents only (.md/.txt); the tool chunks them and can fill in vectors with a local model
node packages/node/src/cli.ts import --domain acme-docs-v1 --out corpus/acme-docs-v1 \
  --docs ./my-docs --model-dir "$(pwd)/models/bge-small-zh-v1.5"

# ② verify (optional but recommended)
node packages/core/src/cli.ts verify corpus/acme-rag-v1

# ③ serve: the domain must match the `domain` field in the manifest
node packages/node/src/cli.ts serve --corpus acme-rag-v1=corpus/acme-rag-v1 --port 9105 --announce-interval 2000
```

The import tool's semantics are **hard-wired** — there is no way to hand-specify ids or fingerprints:
`chunk_id` is always recomputed, `embed_fp` is always derived from the embedding spec, `chunker_fp` is always
derived from the chunking parameters; vectors must be L2 unit vectors (out-of-tolerance vectors are explicitly
normalized and leave a warning); after writing to disk the snapshot is **self-checked through the server's own load
path**, and the command errors out if that check fails.

**Three hard constraints** (confirmed by measurement):

1. **The snapshot must be self-consistent** — missing chunking parameters or a mismatched `chunk_id` ⇒ refuse to start.
2. **Cross-peer retrieval requires a matching `embed_fp`** — a client that attaches a local corpus with a different
   fingerprint **drops the peer's advertisements outright**; `--embed-fp` only travels in the request body and
   **cannot** get around this.
3. **A corpus without vectors is explicitly refused** (`no_vectors`); it never returns a silent empty hit set.

Note for the querying side: **the query vector must share the server's `embed_fp`**; the client **must not attach a
local corpus with a different fingerprint**. See SKILL.md **§9** for the complete procedure.

---

## Command-line reference

### `packages/node/src/cli.ts` (node side)

| Subcommand | Purpose |
|---|---|
| `demo` | Run the two-node loop end to end in one command (synthetic corpus → advertise → discover → query → verify) |
| `serve` | Start a holder node: `--corpus domain=dir` (repeatable) `--port` `--announce-interval` `--replica-group` `--bootstrap` `--ip-colocation-penalty` `--allow-inconsistent-corpus` |
| `query` | Issue one query: `--domain` `--vector` `--k` `--response-mode` `--bootstrap` `--settle` `--topic-wait` `--timeout` `--embed-fp` `--fail-open` `--self-match-threshold` `--fail-closed-on-divergence` |
| `import` | Turn an external corpus into a compliant snapshot: either `--records` or `--docs` + `--embed-*` + `--chunk-size/--chunk-overlap` + `--model-dir` |
| `gen-corpus` | Generate deterministic synthetic corpora (for tests/demos) |
| `gen-vector` | Export a query vector from a **synthetic** corpus directory (not applicable to real corpora, see below) |

### `packages/core/src/cli.ts` (corpus side)

| Subcommand | Purpose |
|---|---|
| `verify` | Verify that a snapshot is self-consistent (recompute every `chunk_id` + manifest consistency); exits with code 1 if it is not |
| `topk` | Local top-k retrieval (no network needed) |
| `id` / `chunk` | Fetch content by id / by position (debugging) |

### Key parameter semantics

| Parameter | Side | Default | Meaning |
|---|---|---|---|
| `serve --announce-interval` | node | 30000 ms | This node's announcement period, written into the advertisement as `announce_interval_ms`; the client derives its wait window from it |
| `query --settle` | client | 1500 ms | **Lower bound** of the routing-table quiet window (not the final value) |
| `query --topic-wait` | client | 3000 ms | Total discovery budget (upper bound for the timeout) |
| `query --response-mode` | client | `full` | `full` / `snippet` / `idscore`; an illegal value **errors out explicitly** and never falls back silently |

The effective wait window = `max(--settle, the largest announcement period observed on the advertisement plane)`.
So lowering `--settle` does not make queries faster; `--topic-wait` must not be smaller than the announcement period,
otherwise you will be called out by a warning.

> `gen-vector` **only works for synthetic corpora produced by `gen-corpus`** (it needs the `query-vectors.json` inside
> the corpus directory). For real research-report corpora use the skill's `scripts/embed-query.ts` (it reads `dim` and
> `embed_fp` from the manifest instead of inventing them); running `gen-vector` on a synthetic corpus directory
> **errors out with context and exits with code 1**.

---

## Embedding semantics (final — do not change)

The TS side runs the **same model**, `BAAI/bge-small-zh-v1.5` (local fp32 ONNX, no network access), with the
pipeline = **lowercasing** → NFD diacritic removal → `max_length=512` truncation → **CLS pooling** → L2
normalization → dim=512.

The easiest step to get wrong is **lowercasing**: sentence-transformers reads `do_lower_case: true` from
`sentence_bert_config.json`, while the official `tokenizer_config.json` says `false` — without explicit lowercasing
the vectors do not match, and **nothing errors out** (in measurement the cosine still reaches 0.94~0.99, which looks
like "close enough"). After lowercasing, the cosine for chunks of ≤512 tokens is **exactly 1.000000**.

The model directory **must be an absolute path** (transformers.js treats a relative path as a model name and tries to
resolve it remotely, while the error it reports is `tokenizer_config.json was not found` — deeply misleading).

**Cross-peer retrieval requires a matching `embed_fp`** — it is derived from
"model | version | quantization | dimension | normalization", so matching the dimension alone is not enough.

---

## Repository layout

```
packages/core/                 Corpus and contract core (zero third-party dependencies)
  src/contract.ts              Normalization / embed_fp / chunk_id / chunker_fp
  src/chunking.ts              Chunking (equivalent port of the yanbao chunker, Unicode code-point semantics)
  src/index.ts                 Corpus snapshot loading (streaming) / self-consistency check / top-k
  src/shard.ts                 Shard semantics (info_code → domain, recompute chunk_id)
  src/recall.ts                Three-way recall statistics (strict id / denominator-corrected / text-equivalent, shared pure functions)
  src/cli.ts                   verify | topk | id | chunk
packages/node/                 P2P node runtime
  src/protocol.ts              /p2p-rag/search/1.0.0 protocol, message codec, error codes
  src/advert.ts                Advertisement construction / parsing / impersonation detection
  src/node.ts                  Node runtime (gossipsub + LAN DHT + query protocol)
  src/client.ts                Fan-out / merge / dedup / receipts and content verification / hot-path routing cache
  src/replica.ts               Cross-replica comparison + fail-closed removal criteria (pure functions)
  src/embed.ts                 Final embedding implementation (bge-small-zh-v1.5, local ONNX)
  src/import_corpus.ts         Generic corpus import (third-party corpus → compliant snapshot)
  src/metrics.ts               Client instrumentation (request counts / bytes / per-stage latency / p95)
  src/cli.ts                   demo | serve | query | import | gen-corpus | gen-vector
tools/                         Corpus factory, evaluators, report tools (see docs/experiments.md)
  fetch-model.ts               Fetch the embedding model snapshot (the one and only entry point) + hash and self-check
fixtures/                      Test vectors shared by both sides (test-vectors / chunk-parity / chunk-fuzz)
.minimax/skills/p2p-rag-peer/  **Original peer-side manual** (SKILL.md + protocol.md + troubleshooting.md; auto-loaded by the model side)
docs/skill/p2p-rag-peer/       **In-repo copy** of the same manual (maintained in sync with the original)
docs/                          Design, progress, measurements, evaluation manual (see below)
libp2p-notes/                  Reference copies of upstream libp2p files (see NOTICE.md)
LICENSE / NOTICE.md            MIT license / third-party attribution
```

---

## Documentation index

The documents in `docs/` are written in Chinese; this table states which language each one uses.

| File | Content | Language |
|---|---|---|
| **`.minimax/skills/p2p-rag-peer/SKILL.md`** | **Peer-side manual (original, auto-loaded by the model side)**: capability boundary → decision table → serve flow → query flow → line-by-line output interpretation → troubleshooting | Chinese |
| `docs/skill/p2p-rag-peer/` | **In-repo copy** of the same manual (SKILL.md + protocol.md + troubleshooting.md + embed-query.ts), so it can be reviewed together with `docs/`; **must be kept in sync with the original** | Chinese |
| `.minimax/skills/p2p-rag-peer/references/protocol.md` | Protocol field table, the six error codes, advertisement fields, fingerprint formulas | Chinese |
| `.minimax/skills/p2p-rag-peer/references/troubleshooting.md` | "Symptom → cause → action" for discovery / semantics / replica / security-boundary / Windows command-line issues | Chinese |
| `docs/p2p-rag-design.md` | Main design document (approach / protocol / roadmap / kill criteria) | Chinese |
| `docs/contracts/retrieval-contract.md` | Cross-language shared contract (the single alignment basis for TS ↔ Python) | Chinese |
| `docs/progress.md` | Development progress tracker (updated once per work round) | Chinese |
| `docs/results.md` | Aggregated measurements per stage (recall / latency / bytes / degradation / poisoning) | Chinese |
| `docs/caveats.md` | **Semantic traps and important reminders** (how to qualify reported numbers, the applicability boundary of fail-closed, red lines) | Chinese |
| `docs/experiments.md` | Evaluation and experiment manual (developer-facing: build corpora / build eval sets / run evaluations / mount attacks) | Chinese |

---

## Development

```bash
npm install
npm run check          # Type check + full test suite in one go
npm test               # Full TS test suite (99/99)
npx tsc --noEmit       # Type check (0 errors)
npm run test:py        # Python-side contract tests (9/9)
npm run fetch-model    # Fetch the embedding model snapshot (see Quick start)
```

The TS side runs on Node 24's native **type stripping** (`node file.ts`, no build artifacts), so the tsconfig sets
`erasableSyntaxOnly: true` — enums / parameter properties / namespaces and other syntax that Node's type stripping
cannot run are banned, guaranteeing that "tsc passes" = "Node can actually run it".

> The evaluation and experiment workflow (building corpora, building eval sets, running poisoning experiments,
> summarizing reports) is described in **`docs/experiments.md`**.

---

## Known boundaries

- **Not implemented**: capability-token authorization, cross-NAT / relay v2, the Tier1 privacy layer, scaling to ≥50
  nodes, audit trails, and Phase 3 metering/settlement plus MCP packaging.
- **Scale**: the full corpus of 592,354 chunks × 512 dimensions means **all vectors live in memory** on the TS side
  (≈1.2 GB), which is beyond the Tier0 comfort zone; full-scale deployment depends on Tier1 (IVF-PQ), so for now
  use `--limit` to validate on a subset.
- **Security boundary**: poisoning resistance holds in the `full` response mode; under `snippet`/`idscore` the text
  never leaves the domain, so the whole content-level verification is absent — **"not visible" ≠ "does not exist"**.
  See `docs/caveats.md`.

---

## Community

| Where | What |
|---|---|
| [Discussions](https://github.com/openroc/libp2p-rag/discussions) | Questions, use cases, and protocol-level design talks |
| [Issues](https://github.com/openroc/libp2p-rag/issues) | Bugs and feature requests (use the templates) |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Dev setup, the checks a PR must pass, and the invariants that are not negotiable |
| [`SECURITY.md`](SECURITY.md) | How to report a vulnerability privately, and what is explicitly out of scope |
| [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) | Community expectations |

---

## License

**MIT** — see [`LICENSE`](LICENSE).

`libp2p-notes/` contains **copies of upstream libp2p files** (gossipsub spec, gossipsub source, kad-dht README).
They keep their own upstream licenses (MIT OR Apache-2.0), are referenced nowhere in this repository's code,
and are attributed in [`NOTICE.md`](NOTICE.md).
