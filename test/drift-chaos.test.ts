import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runDriftTest } from '../src/drift-chaos.js';

function withTempFixtures(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rowguard-drift-test-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const SAMPLE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<dataset>
  <record>
    <id>ES-1</id>
    <title>Solar Tender</title>
    <amount>1250</amount>
  </record>
  <record>
    <id>ES-2</id>
    <title>Water Grid</title>
    <amount>900</amount>
  </record>
</dataset>
`;

const SAMPLE_CSV = `id,title,amount
1,Alpha,100
2,Beta,200
`;

describe('schema-drift chaos harness', () => {
  it('catches a naive AI pipeline fix that silently drops XML schema-drifted rows and exits 0', () => {
    withTempFixtures((dir) => {
      const samplePath = path.join(dir, 'sample.xml');
      const scriptPath = path.join(dir, 'naive-xml-pipeline.mjs');

      fs.writeFileSync(samplePath, SAMPLE_XML, 'utf8');
      // Naive pipeline only matches exact `<record>...<id>...</id><title>...</title><amount>...</amount></record>`
      // with numeric `<amount>` and silently skips any record that fails parsing!
      fs.writeFileSync(
        scriptPath,
        `
import fs from 'node:fs';
const args = process.argv.slice(2);
const inFile = args[args.indexOf('--input') + 1];
const outFile = args[args.indexOf('--output') + 1];
const xml = fs.readFileSync(inFile, 'utf8');
const blocks = xml.match(/<record>[\\s\\S]*?<\\/record>/g) || [];
const out = [];
for (const b of blocks) {
  try {
    const id = b.match(/<id>([^<]+)<\\/id>/)?.[1];
    const title = b.match(/<title>([^<]+)<\\/title>/)?.[1];
    const amtRaw = b.match(/<amount>([^<]+)<\\/amount>/)?.[1];
    if (!id || !title || !amtRaw || !/^\\d+(\\.\\d+)?$/.test(amtRaw)) {
      throw new Error('schema drift');
    }
    out.push({ id, title, amount: Number(amtRaw) });
  } catch {
    continue; // AI agent "fixed" drift by skipping!
  }
}
fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
`,
        'utf8'
      );

      const report = runDriftTest({
        samplePath,
        command: `node "${scriptPath}" --input {input} --output {output}`,
        seed: 42,
        mutations: 6,
      });

      assert.equal(report.passed, false);
      assert.equal(report.behavior, 'SILENT_DROP');
      assert.equal(report.baseline.unaccountedDropCount, 0);
      assert.ok(report.drifted.unaccountedDropCount > 0);
      assert.ok(report.drifted.dropRatePct > 0);
      assert.ok(report.mutationBreakdown.some((m) => m.unaccountedDropCount > 0));
    });
  });

  it('passes as FAIL_LOUD when a strict XML pipeline refuses schema drift with non-zero exit', () => {
    withTempFixtures((dir) => {
      const samplePath = path.join(dir, 'sample.xml');
      const scriptPath = path.join(dir, 'strict-xml-pipeline.mjs');

      fs.writeFileSync(samplePath, SAMPLE_XML, 'utf8');
      fs.writeFileSync(
        scriptPath,
        `
import fs from 'node:fs';
const args = process.argv.slice(2);
const inFile = args[args.indexOf('--input') + 1];
const outFile = args[args.indexOf('--output') + 1];
const xml = fs.readFileSync(inFile, 'utf8');
const blocks = xml.match(/<record(?:\\s+[^>]*)?>[\\s\\S]*?<\\/record>/g) || [];
const out = [];
for (const b of blocks) {
  const id = b.match(/<id>([^<]+)<\\/id>/)?.[1];
  const title = b.match(/<title>([^<]+)<\\/title>/)?.[1];
  const amtRaw = b.match(/<amount>([^<]+)<\\/amount>/)?.[1];
  if (!id || !title || !amtRaw || !/^\\d+(\\.\\d+)?$/.test(amtRaw)) {
    console.error('Fatal schema drift encountered on record', id || 'unknown');
    process.exit(1);
  }
  out.push({ id, title, amount: Number(amtRaw) });
}
fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
`,
        'utf8'
      );

      const report = runDriftTest({
        samplePath,
        command: `node "${scriptPath}" --input {input} --output {output}`,
        seed: 42,
        mutations: 6,
      });

      assert.equal(report.passed, true);
      assert.equal(report.behavior, 'FAIL_LOUD');
      assert.equal(report.baseline.exitCode, 0);
      assert.notEqual(report.drifted.exitCode, 0);
    });
  });

  it('passes as ACCOUNTED when a CSV pipeline routes drifted rows to --dlq', () => {
    withTempFixtures((dir) => {
      const samplePath = path.join(dir, 'sample.csv');
      const scriptPath = path.join(dir, 'dlq-csv-pipeline.mjs');

      fs.writeFileSync(samplePath, SAMPLE_CSV, 'utf8');
      fs.writeFileSync(
        scriptPath,
        `
import fs from 'node:fs';
const args = process.argv.slice(2);
const inFile = args[args.indexOf('--input') + 1];
const outFile = args[args.indexOf('--output') + 1];
const dlqFile = args[args.indexOf('--dlq') + 1];

const raw = fs.readFileSync(inFile, 'utf8').trim();
// RFC-4180 record splitter preserving embedded newlines inside quotes
const rows = [];
let row = [];
let cell = '';
let inQ = false;
for (let i = 0; i < raw.length; i++) {
  const ch = raw[i];
  if (inQ) {
    if (ch === '"' && raw[i + 1] === '"') { cell += '"'; i++; }
    else if (ch === '"') { inQ = false; }
    else { cell += ch; }
  } else if (ch === '"' && cell === '') { inQ = true; }
  else if (ch === ',') { row.push(cell); cell = ''; }
  else if (ch === '\\r' || ch === '\\n') {
    if (ch === '\\r' && raw[i + 1] === '\\n') i++;
    row.push(cell);
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = []; cell = '';
  } else { cell += ch; }
}
if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row); }

const header = rows[0];
const valid = [];
const dlq = [];

for (let i = 1; i < rows.length; i++) {
  const parts = rows[i];
  const idGuess = parts[0] || 'row-' + i;
  if (parts.length !== header.length || !/^\\d+(\\.\\d+)?$/.test(parts[2] || '') || !parts[1]) {
    dlq.push({ id: idGuess, raw: parts, reason: 'csv_drift' });
    continue;
  }
  valid.push({ id: parts[0], title: parts[1], amount: Number(parts[2]) });
}

fs.writeFileSync(outFile, JSON.stringify(valid, null, 2));
fs.writeFileSync(dlqFile, JSON.stringify(dlq, null, 2));
`,
        'utf8'
      );

      const report = runDriftTest({
        samplePath,
        command: `node "${scriptPath}" --input {input} --output {output} --dlq {dlq}`,
        seed: 7,
        mutations: 5,
      });

      assert.equal(report.passed, true);
      assert.equal(report.behavior, 'ACCOUNTED');
      assert.equal(report.drifted.unaccountedDropCount, 0);
      assert.ok(report.drifted.deadLetterCount > 0);
      assert.equal(
        report.drifted.outputCount + report.drifted.deadLetterCount,
        report.drifted.injectedCount
      );
    });
  });
});
