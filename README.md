# rowguard

Zero-LLM silent data-loss & pipeline conservation gate for data engineers and AI coding agents.

## Why rowguard?

When an AI coding agent—or a hurried hotfix—repairs XML, CSV, or JSON schema drift by catching parse exceptions and skipping failing rows (`try { ... } catch { continue }`, `.map(...).filter(Boolean)`, `on_bad_lines="skip"`), **CI turns green while records silently vanish**.

`rowguard` enforces **conservation of records** deterministically and 100% locally with zero paid API keys:

1. **AST Silent-Drop Code Auditor (`scan`)** — Uses the TypeScript Compiler API (`.ts`/`.tsx`/`.js`/`.mjs`/`.cjs`) plus Python and SQL structural analyzers to flag catch-and-skip loops, nullable `.map().filter(Boolean)` chains, swallowed promise rejections, silent numeric/JSON coercions, dead-branch drops, weak `length > 0` pipeline tests, and `on_bad_lines="skip"` flags.
2. **Data Conservation & Drift Profiler (`compare`)** — Parses **XML, CSV, TSV, JSON, and NDJSON** (single files or sharded directories) without external dependencies, computes `input == output + dead_letter` accounting, identifies exact missing record keys, flags field-nullification/placeholder spikes (`"N/A"`, `null`, `""`), and detects stratified cohort drop skew.
3. **Deterministic Schema-Drift Chaos Runner (`drift-test`)** — Synthesizes reproducible schema-drift mutations (XML namespace prefixes, attribute migration, wrapper shifts, malformed decimals, CDATA/UTF-8 edge cases, CSV jagged columns, JSON case drift, malformed NDJSON lines) and runs your actual pipeline command to verify it either **fails loudly** or **routes every failed row to a dead-letter queue** instead of exiting `0` while dropping rows.
4. **Tamper-Evident Receipts & SARIF 2.1.0** — Emits cryptographic SHA-256 conservation receipts (`verify-receipt`) and GitHub Code Scanning SARIF 2.1.0 output.

## Quick Start

```bash
npm install
npm run typecheck
npm test
```

Initialize a starter `.rowguard.json` policy:

```bash
npx rowguard init
```

### 1. Scan Pipeline Code for Silent-Drop Patterns

```bash
npx rowguard scan . --strict
npx rowguard scan src --format sarif > rowguard.sarif
```

Verified output on `rowguard` itself:

```text
rowguard scan [PASS] — 15 file(s) scanned, 0 finding(s) (0 error, 0 warning)
```

### 2. Verify Dataset Conservation (`compare`)

```bash
npx rowguard compare \
  --input data/raw.xml \
  --output data/clean.json \
  --dlq data/dlq.json \
  --receipt .rowguard/receipt.json
```

Verified output when 2 of 4 XML rows silently vanish across a regional cohort:

```text
rowguard compare [FAIL]
  Input (xml):  4 records  [1df63974ac8f]
  Output (json): 2 records  [38334069a0e7]
  Dead-letter:    0 records
  Unaccounted:    2 dropped (50%) | accounted=50%
  Key field:      id
  Missing keys:   ES-101, ES-102
  Cohort drop skew:
    - region="galicia": 2/2 dropped (100%)
    - region="madrid": 0/2 dropped (0%)
  Violations:
    - [CONSERVATION_DROP] Conservation invariant violated: 2 of 4 records (50%) silently dropped (output=2, dlq=0, maxDropRatePct=0%). Missing keys: ES-101, ES-102.
    - [COHORT_SKEW] Stratified drop skew on region="galicia": 2/2 dropped (100% vs 50% overall).
```

Verify a saved receipt before merging or deploying:

```bash
npx rowguard verify-receipt .rowguard/receipt.json
```

### 3. Test Schema-Drift Resilience (`drift-test`)

Run a live pipeline script against deterministic schema drift:

```bash
npx rowguard drift-test \
  --input samples/raw.xml \
  --cmd "node ingest.mjs --input {input} --output {output} --dlq {dlq}" \
  --seed 42 \
  --mutations 6
```

Verified output catching a pipeline whose clean baseline passes `4/4` (`exit=0`) while silently dropping `30%` of drifted records with `exit=0`:

```text
rowguard drift-test [FAIL] behavior=SILENT_DROP format=xml seed=42
  Baseline: exit=0, 4/4 conserved
  Drifted:  exit=0, injected=10, output=7, dlq=0, unaccounted=3 (30%)
  Mutation breakdown:
    - xml-attr-migration     injected=1 out=0 dlq=0 dropped=1 (100%) lost=[rg-mut-2]
    - xml-malformed-number   injected=1 out=0 dlq=0 dropped=1 (100%) lost=[rg-mut-4]
    - xml-namespace-prefix   injected=1 out=0 dlq=0 dropped=1 (100%) lost=[rg-mut-1]
    - clean-control          injected=4 out=4 dlq=0 dropped=0 (0%)
    - xml-missing-optional   injected=1 out=1 dlq=0 dropped=0 (0%)
    - xml-unicode-cdata      injected=1 out=1 dlq=0 dropped=0 (0%)
    - xml-wrapper-shift      injected=1 out=1 dlq=0 dropped=0 (0%)
  Verdict: Pipeline exited 0 while silently dropping 3 of 10 records (30%).
```

### 4. Unified CI Gate (`check`)

```bash
npx rowguard check --path src --input data/raw.xml --output data/clean.json --dlq data/dlq.json --format markdown
```

## Static Audit Rules

| Rule | Severity | Name | What It Catches |
| --- | --- | --- | --- |
| `SD001` | error | `loop-catch-skip` | `try/catch` or `except` inside loops/mappers skipping records without `throw`/`raise` or DLQ sink |
| `SD002` | error | `nullable-map-filter` | `.map(...return null...).filter(Boolean)` or Python `is not None` parse comprehensions |
| `SD003` | error | `swallowed-rejection` | `.catch(() => null \| [] \| {})` suppressing async record failures |
| `SD004` | warning | `silent-coercion-fallback` | Numeric/JSON parse failures coerced into `0`, `""`, or `{}` |
| `SD005` | warning | `silent-dead-branch` | Early `return`/`return null` in ingest functions without rejection accounting |
| `SD006` | warning | `weak-pipeline-assertion` | Pipeline tests asserting `length > 0` without conservation equality |
| `SD007` | error | `unbounded-skip-option` | `on_bad_lines="skip"`, `ignoreErrors: true`, `ON ERROR CONTINUE` |

Suppress intentional skips explicitly with `// rowguard-ignore SD001` or `# rowguard-ignore SD001`.

## Architecture

- [`src/parsers.ts`](src/parsers.ts) — Dependency-free RFC 4180 CSV/TSV, XML (CDATA, entities, attributes, namespaces), JSON, and NDJSON parsers with parse-error capture and directory shard aggregation.
- [`src/conservation.ts`](src/conservation.ts) — Primary-key diffing, `input == output + dlq` accounting, field nullification/placeholder drift, and stratified cohort drop-skew metrics.
- [`src/ast-scanner.ts`](src/ast-scanner.ts) — TypeScript Compiler API AST visitor plus Python and SQL structural analyzers for rules `SD001`–`SD007`.
- [`src/drift-chaos.ts`](src/drift-chaos.ts) — Mulberry32 seeded schema-drift corpus generator and isolated subprocess test harness.
- [`src/receipt.ts`](src/receipt.ts) — Canonical SHA-256 conservation receipt generator and tamper verifier.
- [`src/formatters.ts`](src/formatters.ts) — `text`, `json`, `markdown`, and SARIF 2.1.0 report renderers.
- [`SKILL.md`](SKILL.md) — Agent Skill definition for Claude Code, Cursor, Codex, and Antigravity.

## License

MIT — Copyright (c) 2026 `md1qamar`. See [LICENSE](LICENSE).
