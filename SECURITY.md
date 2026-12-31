# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| `v0.1.x` | ✅ |
| `< v0.1.0` (no tag) | ❌ |

This project is pre-1.0. The protocol identifier `/p2p-rag/search/1.0.0` describes the **wire protocol version**, not
the maturity of the implementation. Security fixes are only backported to the latest tagged release.

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Use GitHub's private reporting form:

> **Security** → **Report a vulnerability** on this repository
> (<https://github.com/openroc/libp2p-rag/security/advisories/new>)

If private advisories are unavailable to you, open a regular issue that contains **only** a short, non-technical
description plus a way to reach you privately (e.g. "contact: <your email>"), and mark the title with `[security]`.
Do **not** paste exploit details, payloads, or proof-of-concept code into a public issue.

Please include, when you can:

- affected version / commit,
- what an attacker gains (confidentiality / integrity / availability),
- the minimal steps to reproduce,
- whether the issue is already public elsewhere.

### What to expect

| Stage | Target |
|---|---|
| Acknowledgement | within 3 working days |
| Triage (valid / invalid / duplicate) | within 10 working days |
| Fix + release for critical issues | best effort, usually within 2 weeks |

We will credit the reporter in the advisory unless anonymity is requested. Please give us a reasonable window to
ship a fix before disclosing publicly (90 days is our default).

## Scope

**In scope** — anything in this repository that affects a peer node or a client:

- the `/p2p-rag/search/1.0.0` request/response codec and its error codes,
- advertisement construction/parsing and impersonation detection,
- the client fan-out / merge / dedup / receipt-verification path,
- the cross-replica comparison and the fail-closed removal criteria,
- the corpus snapshot loader and its self-consistency check
  (`chunk_id` / `embed_fp` / `chunker_fp` recomputation),
- the generic corpus importer (`import`),
- the local embedding pipeline (`packages/node/src/embed.ts`).

**Out of scope** — by design, not by accident:

- **Absence of authentication or authorization.** A peer will serve any corpus it holds to anyone who asks, and any
  peer can publish an advertisement for any domain. There is no capability token and no identity system yet
  (see "Known boundaries" in the README). Do not expose a node to an untrusted network expecting access control.
- **Traffic analysis and metadata leakage** — domain names are advertised in the clear.
- **The embedding model itself** and the upstream `BAAI/bge-small-zh-v1.5` weights.
- **`yanbao-mcp`** — a separate repository used here only as a corpus factory and central baseline.

## Security model in one paragraph

This project is built around one idea: *never let a silent empty result masquerade as a truthful one*. Concretely, it
means (a) every result carries a recomputed `chunk_id` so a holder cannot hand out content it did not actually
index, (b) receipts are signed so the hit set cannot be tampered with in transit, (c) suspicious hits are removed
outright under three physical criteria rather than being down-ranked, and (d) `hits=[]` with `errors=[]` is not a
legal outcome. Note that these are **integrity** mechanisms, not **confidentiality** mechanisms: under the `snippet`
and `idscore` response modes the text never leaves the domain, and under `full` mode it does — that is the privacy
boundary of the current design.

## Poisoning-resistance disclaimer

The fail-closed removal criteria are deliberately narrow, because a wide net removes legitimate results along with
malicious ones. See `docs/caveats.md` for exactly what is and is not covered, and treat the poisoning experiments in
`docs/results.md` as evidence about a specific setup — not a general security guarantee.
