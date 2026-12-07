import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCli } from '../src/cli.js';
import { verifyConservationReceipt } from '../src/receipt.js';

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rowguard-cli-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('CLI & tamper-evident receipt workflow', () => {
  it('supports init, rules, compare with receipt, verify-receipt, and detects post-receipt tampering', () => {
    withTempDir((dir) => {
      const initRes = runCli(['init', dir]);
      assert.equal(initRes.code, 0);
      assert.ok(fs.existsSync(path.join(dir, '.rowguard.json')));

      const rulesRes = runCli(['rules', '--format', 'json']);
      assert.equal(rulesRes.code, 0);
      const rulesJson = JSON.parse(rulesRes.stdout) as Record<string, { id: string }>;
      assert.equal(rulesJson.SD001.id, 'SD001');

      const inPath = path.join(dir, 'input.csv');
      const outPath = path.join(dir, 'output.json');
      const receiptPath = path.join(dir, 'receipt.json');

      fs.writeFileSync(inPath, 'id,name\n1,Alice\n2,Bob\n', 'utf8');
      fs.writeFileSync(
        outPath,
        JSON.stringify([
          { id: '1', name: 'Alice' },
          { id: '2', name: 'Bob' },
        ]),
        'utf8'
      );

      const cmpRes = runCli([
        'compare',
        '--input',
        inPath,
        '--output',
        outPath,
        '--receipt',
        receiptPath,
        '--format',
        'markdown',
      ]);
      assert.equal(cmpRes.code, 0);
      assert.ok(cmpRes.stdout.includes('PASS'));
      assert.ok(fs.existsSync(receiptPath));

      const verifyOk = runCli(['verify-receipt', receiptPath]);
      assert.equal(verifyOk.code, 0);
      assert.ok(verifyOk.stdout.includes('VALID'));

      // Tamper with output file after receipt generation
      fs.writeFileSync(outPath, JSON.stringify([{ id: '1', name: 'Alice' }]), 'utf8');
      const verifyTampered = verifyConservationReceipt(receiptPath);
      assert.equal(verifyTampered.valid, false);
      assert.equal(verifyTampered.filesVerified.outputMatches, false);

      const verifyCliFail = runCli(['verify-receipt', receiptPath]);
      assert.equal(verifyCliFail.code, 1);
    });
  });

  it('runs unified check across source code and dataset comparison', () => {
    withTempDir((dir) => {
      const srcDir = path.join(dir, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(
        path.join(srcDir, 'ok.ts'),
        'export function parseRows(x: string[]) { return x.map((r) => JSON.parse(r)); }\n',
        'utf8'
      );
      const inFile = path.join(dir, 'in.ndjson');
      const outFile = path.join(dir, 'out.ndjson');
      fs.writeFileSync(inFile, '{"id":"a","x":1}\n{"id":"b","x":2}\n', 'utf8');
      fs.writeFileSync(outFile, '{"id":"a","x":1}\n', 'utf8');

      const checkFail = runCli(['check', '--path', srcDir, '--input', inFile, '--output', outFile, '--format', 'sarif']);
      assert.equal(checkFail.code, 1);
      const sarif = JSON.parse(checkFail.stdout) as { version: string; runs: Array<{ results: unknown[] }> };
      assert.equal(sarif.version, '2.1.0');
      assert.ok(sarif.runs[0].results.length >= 1);
    });
  });

  it('returns exit code 2 on missing required arguments or unknown command', () => {
    const missing = runCli(['compare']);
    assert.equal(missing.code, 2);

    const unknown = runCli(['bogus-cmd']);
    assert.equal(unknown.code, 2);
  });
});
