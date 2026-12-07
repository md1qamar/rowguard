---
name: rowguard
description: Zero-LLM silent data-loss & conservation gate for data pipelines and parsers. Audits TypeScript/JavaScript/Python/SQL code for catch-and-skip and nullable-map-filter traps, verifies input-to-output-to-DLQ row conservation across XML/CSV/TSV/JSON/NDJSON, detects field nullification and cohort drop skew, and injects deterministic schema-drift chaos to verify pipelines never exit 0 while silently dropping rows.
---

# rowguard — Prevent Silent Row Drops in Data Pipelines

Use `rowguard` whenever writing, refactoring, or fixing XML, CSV, TSV, JSON, or NDJSON parsers, ETL jobs, or data-ingestion pipelines so CI never turns green while rows silently disappear.

## Agent Verification Protocol

1. **Scan pipeline code for silent-drop AST patterns**:
   ```bash
   npx rowguard scan . --strict
   ```
   Fix all findings before completing your change:
   - `SD001` (`loop-catch-skip`): Route failed rows to an explicit dead-letter sink (`dlq.push(...)` / `quarantine(...)`) or rethrow instead of `catch { continue }` / `return null`.
   - `SD002` (`nullable-map-filter`): Partition parsed output into `{ valid, deadLetter }` instead of `.map(...).filter(Boolean)`.
   - `SD003` (`swallowed-rejection`): Replace `.catch(() => null)` with `Promise.allSettled` + dead-letter tracking.
   - `SD004` (`silent-coercion-fallback`): Reject malformed numbers/dates/JSON instead of coercing failures to `0` or `""`.
   - `SD005` (`silent-dead-branch`): Emit explicit rejections or throw instead of bare early `return`/`continue`.
   - `SD006` (`weak-pipeline-assertion`): Assert `output.length + dlq.length === input.length` in tests rather than `length > 0`.
   - `SD007` (`unbounded-skip-option`): Remove `on_bad_lines="skip"` / `ignoreErrors: true` / `ON ERROR CONTINUE`.

2. **Verify dataset conservation (`input == output + dead_letter`)**:
   ```bash
   npx rowguard compare --input data/raw.xml --output data/clean.json --dlq data/dlq.json --receipt .rowguard/receipt.json
   ```
   Verify `unaccountedDropCount === 0`, zero unexpected `FIELD_NULL_SPIKE`, and zero `COHORT_SKEW`.

3. **Run deterministic schema-drift chaos testing**:
   ```bash
   npx rowguard drift-test --input samples/sample.xml --cmd "node dist/ingest.js --input {input} --output {output} --dlq {dlq}"
   ```
   Confirm the pipeline either routes mutated schema-drift records to `{dlq}` (`ACCOUNTED`) or exits non-zero (`FAIL_LOUD`). Never ship a parser change that reports `SILENT_DROP`.
