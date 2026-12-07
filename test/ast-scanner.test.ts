import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { scanDirectory } from '../src/ast-scanner.js';
import { formatScanReport } from '../src/formatters.js';

function withTempWorkspace(files: Record<string, string>, fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rowguard-ast-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('AST silent-drop scanner', () => {
  it('flags TS/JS silent-drop rules SD001 through SD007 accurately', () => {
    withTempWorkspace(
      {
        'src/pipeline.ts': `
export async function ingestRecords(rows: string[], fetchMeta: (id: string) => Promise<unknown>) {
  const out = [];
  for (const raw of rows) {
    try {
      out.push(JSON.parse(raw));
    } catch {
      continue;
    }
  }

  const mapped = rows
    .map((r) => {
      try {
        return JSON.parse(r);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const enriched = await Promise.all(rows.map((id) => fetchMeta(id).catch(() => null)));

  const qty = parseInt(rows[0] ?? '', 10) || 0;

  return { out, mapped, enriched, qty };
}

export function transformRow(row: { id?: string }) {
  if (!row.id) return null;
  return row.id.trim();
}

export const csvOpts = {
  ignoreErrors: true,
};
`,
        'test/pipeline.test.ts': `
import assert from 'node:assert/strict';
import { test } from 'node:test';
test('ingest pipeline parses xml records', () => {
  const rows = [{ id: '1' }];
  assert.ok(rows.length > 0);
});
`,
      },
      (dir) => {
        const report = scanDirectory(dir, { strict: true });
        assert.equal(report.passed, false);
        const rules = new Set(report.findings.map((f) => f.ruleId));
        assert.ok(rules.has('SD001'), 'expected SD001 loop-catch-skip');
        assert.ok(rules.has('SD002'), 'expected SD002 nullable-map-filter');
        assert.ok(rules.has('SD003'), 'expected SD003 swallowed-rejection');
        assert.ok(rules.has('SD004'), 'expected SD004 silent-coercion-fallback');
        assert.ok(rules.has('SD005'), 'expected SD005 silent-dead-branch');
        assert.ok(rules.has('SD006'), 'expected SD006 weak-pipeline-assertion');
        assert.ok(rules.has('SD007'), 'expected SD007 unbounded-skip-option');

        const sarif = JSON.parse(formatScanReport(report, 'sarif')) as {
          version: string;
          runs: Array<{ tool: { driver: { name: string } }; results: unknown[] }>;
        };
        assert.equal(sarif.version, '2.1.0');
        assert.equal(sarif.runs[0].tool.driver.name, 'rowguard');
        assert.equal(sarif.runs[0].results.length, report.findings.length);
      }
    );
  });

  it('does NOT false-positive when catch routes records to DLQ, rethrows, or uses rowguard-ignore', () => {
    withTempWorkspace(
      {
        'src/safe-pipeline.ts': `
export function parseBatch(rows: string[]) {
  const valid = [];
  const dlq = [];
  for (const raw of rows) {
    try {
      valid.push(JSON.parse(raw));
    } catch (err) {
      dlq.push({ raw, error: String(err) });
      continue;
    }
  }
  return { valid, dlq };
}

export function strictParse(rows: string[]) {
  const out = [];
  for (const raw of rows) {
    try {
      out.push(JSON.parse(raw));
    } catch (err) {
      throw new Error('Malformed row: ' + String(err));
    }
  }
  return out;
}

export function intentionalIgnore(rows: string[]) {
  const out = [];
  for (const raw of rows) {
    try {
      out.push(JSON.parse(raw));
    // rowguard-ignore SD001
    } catch {
      continue;
    }
  }
  return out;
}
`,
        'test/safe-pipeline.test.ts': `
import assert from 'node:assert/strict';
import { test } from 'node:test';
test('parseBatch conserves all input rows across valid + dlq', () => {
  const input = ['{"id":1}', 'bad'];
  const valid = [{ id: 1 }];
  const dlq = ['bad'];
  assert.equal(valid.length + dlq.length, input.length);
});
`,
      },
      (dir) => {
        const report = scanDirectory(dir, { strict: true });
        assert.equal(report.passed, true);
        assert.equal(report.findings.length, 0);
      }
    );
  });

  it('detects Python and SQL silent-drop patterns accurately', () => {
    withTempWorkspace(
      {
        'etl/load_data.py': `
import pandas as pd

def load_csv(path):
    return pd.read_csv(path, on_bad_lines="skip")

def parse_xml_rows(rows):
    out = []
    for row in rows:
        try:
            out.append(int(row))
        except Exception:
            continue
    return out
`,
        'etl/safe_load.py': `
def parse_with_dlq(rows):
    out = []
    dlq = []
    for row in rows:
        try:
            out.append(int(row))
        except ValueError as err:
            dlq.append((row, str(err)))
            continue
    return out, dlq
`,
        'etl/bulk_copy.sql': `
COPY public.open_data FROM '/tmp/data.csv' WITH (ON_ERROR = CONTINUE);
`,
      },
      (dir) => {
        const report = scanDirectory(dir, { strict: true });
        assert.equal(report.passed, false);
        const pyFindings = report.findings.filter((f) => f.file.endsWith('load_data.py'));
        const safeFindings = report.findings.filter((f) => f.file.endsWith('safe_load.py'));
        const sqlFindings = report.findings.filter((f) => f.file.endsWith('bulk_copy.sql'));
        assert.ok(pyFindings.some((f) => f.ruleId === 'SD007'));
        assert.ok(pyFindings.some((f) => f.ruleId === 'SD001'));
        assert.equal(safeFindings.length, 0);
        assert.ok(sqlFindings.some((f) => f.ruleId === 'SD007'));
      }
    );
  });
});
