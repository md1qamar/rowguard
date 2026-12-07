import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareDatasets, detectKeyField } from './conservation.js';
import { DEFAULT_CONFIG } from './config.js';
import { parseDatasetPath, parseDatasetText, detectDataFormat, stripBom } from './parsers.js';
import type {
  DataFormat,
  DataRecord,
  DriftBehavior,
  DriftMutationKind,
  DriftTestReport,
  MutationBreakdown,
  ParsedDataset,
  RowguardConfig,
} from './types.js';

export interface DriftTestOptions {
  samplePath: string;
  command: string;
  seed?: number;
  mutations?: number;
  keyField?: string;
  recordTag?: string;
  timeoutMs?: number;
  config?: RowguardConfig;
}

interface ChaosEntry {
  key: string;
  mutationKind: DriftMutationKind;
  record: Record<string, unknown>;
  rawLine?: string;
}

/**
 * Mulberry32 deterministic PRNG so schema-drift seeds are 100% reproducible.
 */
function createSeededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeCsvCell(val: unknown, delimiter: ',' | '\t'): string {
  const s = val === undefined || val === null ? '' : String(val);
  if (s.includes(delimiter) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function detectXmlRootAndRecordTag(rawXml: string, fallbackRecordTag?: string): { rootTag: string; recordTag: string } {
  const cleaned = stripBom(rawXml)
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  const rootMatch = cleaned.match(/^<([A-Za-z_][\w:.-]*)/);
  const rootTag = rootMatch ? rootMatch[1] : 'dataset';
  const recordTag = fallbackRecordTag || 'record';
  return { rootTag, recordTag };
}

function cloneFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = Array.isArray(v) ? [...v] : v;
  }
  return out;
}

function chooseNonKeyField(fields: Record<string, unknown>, keyField: string): string | undefined {
  const candidates = Object.keys(fields).filter(
    (k) => k.toLowerCase() !== keyField.toLowerCase() && !k.startsWith('@') && !k.includes('[')
  );
  if (candidates.length === 0) return undefined;
  const numeric = candidates.find((k) => {
    const v = fields[k];
    return typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()));
  });
  return numeric ?? candidates[0];
}

function chooseTextField(fields: Record<string, unknown>, keyField: string): string | undefined {
  const candidates = Object.keys(fields).filter(
    (k) => k.toLowerCase() !== keyField.toLowerCase() && !k.startsWith('@')
  );
  const strField = candidates.find((k) => typeof fields[k] === 'string' && !/^-?\d+(\.\d+)?$/.test(String(fields[k])));
  return strField ?? candidates[0];
}

function toCamelCaseKey(key: string): string {
  if (key.includes('_')) {
    return key.replace(/_([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
  }
  return `${key}Alt`;
}

function buildChaosEntries(
  sample: ParsedDataset,
  keyField: string,
  mutationCount: number,
  seed: number
): { baselineEntries: ChaosEntry[]; driftedEntries: ChaosEntry[] } {
  const rng = createSeededRng(seed);
  const sourceRecords = sample.records;
  const cleanCount = Math.max(2, Math.min(sourceRecords.length, 4));

  const baselineEntries: ChaosEntry[] = [];
  const driftedEntries: ChaosEntry[] = [];

  for (let i = 0; i < cleanCount; i++) {
    const src = sourceRecords[i % sourceRecords.length];
    const key = `rg-clean-${i + 1}`;
    const rec = cloneFields(src.fields);
    rec[keyField] = key;
    baselineEntries.push({ key, mutationKind: 'clean-control', record: rec });
    driftedEntries.push({ key, mutationKind: 'clean-control', record: cloneFields(rec) });
  }

  const formatKinds: Record<DataFormat, DriftMutationKind[]> = {
    xml: [
      'xml-namespace-prefix',
      'xml-attr-migration',
      'xml-wrapper-shift',
      'xml-malformed-number',
      'xml-unicode-cdata',
      'xml-missing-optional',
    ],
    csv: [
      'csv-extra-column',
      'csv-missing-column',
      'csv-quoted-delimiter',
      'csv-decimal-comma',
      'csv-missing-required',
    ],
    tsv: [
      'csv-extra-column',
      'csv-missing-column',
      'csv-quoted-delimiter',
      'csv-decimal-comma',
      'csv-missing-required',
    ],
    json: [
      'json-key-case-drift',
      'json-scalar-to-array',
      'json-stringified-number',
      'json-missing-field',
    ],
    ndjson: [
      'json-key-case-drift',
      'json-scalar-to-array',
      'json-stringified-number',
      'json-missing-field',
      'ndjson-malformed-line',
    ],
  };

  const kinds = formatKinds[sample.format];
  for (let m = 0; m < mutationCount; m++) {
    const kind = kinds[m % kinds.length];
    const src = sourceRecords[Math.floor(rng() * sourceRecords.length)];
    const key = `rg-mut-${m + 1}`;
    const rec = cloneFields(src.fields);
    rec[keyField] = key;
    driftedEntries.push({ key, mutationKind: kind, record: rec });
  }

  return { baselineEntries, driftedEntries };
}

function serializeXmlEntries(
  entries: ChaosEntry[],
  rootTag: string,
  recordTag: string,
  keyField: string
): string {
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', `<${rootTag}>`];

  for (const entry of entries) {
    const rec = entry.record;
    const attrs: string[] = [];
    const childXml: string[] = [];
    const targetNumField = chooseNonKeyField(rec, keyField);
    const targetTextField = chooseTextField(rec, keyField) ?? targetNumField;

    for (const [field, rawVal] of Object.entries(rec)) {
      if (field.startsWith('@')) {
        attrs.push(`${field.slice(1)}="${escapeXml(String(rawVal ?? ''))}"`);
        continue;
      }
      const valStr = rawVal === undefined || rawVal === null ? '' : String(rawVal);

      if (entry.mutationKind === 'xml-attr-migration' && field === targetTextField) {
        attrs.push(`${field}="${escapeXml(valStr)}"`);
        continue;
      }

      if (entry.mutationKind === 'xml-missing-optional' && field === targetTextField) {
        continue;
      }

      if (entry.mutationKind === 'xml-namespace-prefix' && field === targetNumField) {
        childXml.push(`    <ns2:${field}>${escapeXml(valStr)}</ns2:${field}>`);
        continue;
      }

      if (entry.mutationKind === 'xml-wrapper-shift' && field === targetNumField) {
        childXml.push(`    <nested><${field}>${escapeXml(valStr)}</${field}></nested>`);
        continue;
      }

      if (entry.mutationKind === 'xml-malformed-number' && field === targetNumField) {
        childXml.push(`    <${field}>12,50 EUR</${field}>`);
        continue;
      }

      if (entry.mutationKind === 'xml-unicode-cdata' && field === targetTextField) {
        childXml.push(`    <${field}><![CDATA[España & Co — €50]]></${field}>`);
        continue;
      }

      childXml.push(`    <${field}>${escapeXml(valStr)}</${field}>`);
    }

    const attrPrefix = attrs.length > 0 ? ' ' + attrs.join(' ') : '';
    lines.push(`  <${recordTag}${attrPrefix}>`);
    lines.push(...childXml);
    lines.push(`  </${recordTag}>`);
  }

  lines.push(`</${rootTag}>`);
  return lines.join('\n') + '\n';
}

function serializeDelimitedEntries(
  entries: ChaosEntry[],
  headers: string[],
  delimiter: ',' | '\t',
  keyField: string
): string {
  const lines: string[] = [headers.map((h) => escapeCsvCell(h, delimiter)).join(delimiter)];

  for (const entry of entries) {
    const rec = entry.record;
    const targetNum = chooseNonKeyField(rec, keyField) ?? headers.find((h) => h !== keyField) ?? headers[0];
    const targetText = chooseTextField(rec, keyField) ?? targetNum;

    const cells: string[] = [];
    for (let c = 0; c < headers.length; c++) {
      const h = headers[c];
      let val = rec[h];

      if (entry.mutationKind === 'csv-missing-required' && h === targetText) {
        val = '';
      } else if (entry.mutationKind === 'csv-decimal-comma' && h === targetNum) {
        val = '1.250,75';
      } else if (entry.mutationKind === 'csv-quoted-delimiter' && h === targetText) {
        val = `Madrid${delimiter} ES\nZone 2`;
      }

      cells.push(escapeCsvCell(val, delimiter));
    }

    if (entry.mutationKind === 'csv-extra-column') {
      cells.push('UNEXPECTED_EXTRA_CELL');
    } else if (entry.mutationKind === 'csv-missing-column' && cells.length > 1) {
      cells.pop();
    }

    lines.push(cells.join(delimiter));
  }

  return lines.join('\n') + '\n';
}

function serializeJsonEntries(
  entries: ChaosEntry[],
  format: 'json' | 'ndjson',
  keyField: string
): string {
  const renderedObjects: Array<{ raw?: string; obj?: Record<string, unknown> }> = [];

  for (const entry of entries) {
    if (format === 'ndjson' && entry.mutationKind === 'ndjson-malformed-line') {
      renderedObjects.push({ raw: `{"${keyField}":"${entry.key}","corrupt":` });
      continue;
    }

    const out: Record<string, unknown> = { ...entry.record };
    const targetNum = chooseNonKeyField(out, keyField);
    const targetText = chooseTextField(out, keyField) ?? targetNum;

    if (entry.mutationKind === 'json-key-case-drift' && targetText) {
      const renamed = toCamelCaseKey(targetText);
      out[renamed] = out[targetText];
      delete out[targetText];
    } else if (entry.mutationKind === 'json-scalar-to-array' && targetText) {
      out[targetText] = [out[targetText]];
    } else if (entry.mutationKind === 'json-stringified-number' && targetNum) {
      out[targetNum] = '42.50 EUR';
    } else if (entry.mutationKind === 'json-missing-field' && targetText) {
      delete out[targetText];
    }

    renderedObjects.push({ obj: out });
  }

  if (format === 'ndjson') {
    return renderedObjects.map((item) => item.raw ?? JSON.stringify(item.obj)).join('\n') + '\n';
  }

  return JSON.stringify(renderedObjects.map((item) => item.obj), null, 2) + '\n';
}

function serializeChaosDataset(
  entries: ChaosEntry[],
  sample: ParsedDataset,
  rawSampleText: string,
  keyField: string
): string {
  if (sample.format === 'xml') {
    const { rootTag, recordTag } = detectXmlRootAndRecordTag(rawSampleText, sample.recordTag);
    return serializeXmlEntries(entries, rootTag, recordTag, keyField);
  }
  if (sample.format === 'csv' || sample.format === 'tsv') {
    const headers = sample.fields.filter((f) => !f.startsWith('_extra_'));
    if (!headers.includes(keyField)) headers.unshift(keyField);
    return serializeDelimitedEntries(entries, headers, sample.format === 'tsv' ? '\t' : ',', keyField);
  }
  return serializeJsonEntries(entries, sample.format, keyField);
}

function interpolateCommand(
  template: string,
  vars: { input: string; output: string; dlq: string }
): string {
  const quoteIfNeeded = (p: string) => (/\s/.test(p) ? `"${p}"` : p);
  return template
    .replace(/\{input\}/g, quoteIfNeeded(vars.input))
    .replace(/\{output\}/g, quoteIfNeeded(vars.output))
    .replace(/\{dlq\}/g, quoteIfNeeded(vars.dlq));
}

function runSubprocess(command: string, cwd: string, timeoutMs: number): { code: number; stdout: string; stderr: string } {
  const res = spawnSync(command, {
    cwd,
    shell: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return {
    code: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout || '',
    stderr: res.stderr || (res.error ? res.error.message : ''),
  };
}

function readOptionalOutput(filePath: string, fallbackFormat: DataFormat, recordTag?: string): ParsedDataset {
  if (!fs.existsSync(filePath)) {
    return parseDatasetText('', fallbackFormat, filePath, recordTag);
  }
  const buf = fs.readFileSync(filePath);
  const raw = buf.toString('utf8');
  if (!raw.trim()) {
    return parseDatasetText('', fallbackFormat, filePath, recordTag);
  }
  const sniffedFormat = detectDataFormat('output.sniff', raw);
  return parseDatasetText(raw, sniffedFormat, filePath, recordTag);
}

function collectKeySet(records: DataRecord[], keyField: string): Set<string> {
  const set = new Set<string>();
  const lower = keyField.toLowerCase();
  for (const r of records) {
    for (const [k, v] of Object.entries(r.fields)) {
      const bare = k.startsWith('@') ? k.slice(1) : k;
      if (k.toLowerCase() === lower || bare.toLowerCase() === lower) {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
          set.add(String(v).trim());
        }
        break;
      }
    }
  }
  return set;
}

/**
 * Generates deterministic schema-drift chaos inputs and runs a target pipeline command
 * to detect whether schema drift silently drops rows while returning exit code 0.
 */
export function runDriftTest(options: DriftTestOptions): DriftTestReport {
  const config = options.config ?? DEFAULT_CONFIG;
  const seed = options.seed ?? 42;
  const mutationCount = options.mutations ?? 6;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const samplePath = path.resolve(options.samplePath);
  const sample = parseDatasetPath(samplePath, { recordTag: options.recordTag });

  if (sample.records.length === 0) {
    throw new Error(`Sample dataset has 0 records: ${samplePath}`);
  }

  const keyField = options.keyField ?? detectKeyField(sample);
  if (!keyField) {
    throw new Error(
      `Could not auto-detect primary key field in ${samplePath}. Pass --key <field> explicitly.`
    );
  }

  const rawSampleText = fs.readFileSync(samplePath, 'utf8');
  const { baselineEntries, driftedEntries } = buildChaosEntries(sample, keyField, mutationCount, seed);
  const ext = path.extname(samplePath) || `.${sample.format}`;
  const hasDlqSlot = options.command.includes('{dlq}');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rowguard-drift-'));
  try {
    const baseInPath = path.join(tmpDir, `baseline-input${ext}`);
    const baseOutPath = path.join(tmpDir, 'baseline-output.json');
    const baseDlqPath = path.join(tmpDir, 'baseline-dlq.json');

    const driftInPath = path.join(tmpDir, `drifted-input${ext}`);
    const driftOutPath = path.join(tmpDir, 'drifted-output.json');
    const driftDlqPath = path.join(tmpDir, 'drifted-dlq.json');

    const basePayload = serializeChaosDataset(baselineEntries, sample, rawSampleText, keyField);
    const driftPayload = serializeChaosDataset(driftedEntries, sample, rawSampleText, keyField);

    fs.writeFileSync(baseInPath, basePayload, 'utf8');
    fs.writeFileSync(driftInPath, driftPayload, 'utf8');

    const baseCmd = interpolateCommand(options.command, {
      input: baseInPath,
      output: baseOutPath,
      dlq: baseDlqPath,
    });
    const baseExec = runSubprocess(baseCmd, process.cwd(), timeoutMs);
    const baseInputParsed = parseDatasetPath(baseInPath, { format: sample.format, recordTag: options.recordTag });
    const baseOutParsed = readOptionalOutput(baseOutPath, 'json', options.recordTag);
    const baseDlqParsed = hasDlqSlot ? readOptionalOutput(baseDlqPath, 'json', options.recordTag) : undefined;
    const baseConservation = compareDatasets(baseInputParsed, baseOutParsed, baseDlqParsed, {
      keyField,
      config,
      strictParseErrors: false,
    });

    const reasons: string[] = [];

    if (baseExec.code !== 0) {
      reasons.push(`Baseline clean input failed with exit code ${baseExec.code}: ${baseExec.stderr.trim().slice(0, 200)}`);
      return {
        passed: false,
        behavior: 'EXEC_ERROR',
        format: sample.format,
        seed,
        command: options.command,
        keyField,
        baseline: {
          exitCode: baseExec.code,
          inputCount: baseInputParsed.records.length,
          outputCount: baseOutParsed.records.length,
          deadLetterCount: baseDlqParsed?.records.length ?? 0,
          unaccountedDropCount: baseConservation.unaccountedDropCount,
          stderrPreview: baseExec.stderr.trim().slice(0, 240),
        },
        drifted: {
          exitCode: -1,
          injectedCount: driftedEntries.length,
          cleanControlCount: baselineEntries.length,
          mutatedCount: mutationCount,
          outputCount: 0,
          deadLetterCount: 0,
          unaccountedDropCount: driftedEntries.length,
          dropRatePct: 100,
          maxFieldNullSpikePct: 0,
          stderrPreview: '',
        },
        mutationBreakdown: [],
        reasons,
      };
    }

    if (baseConservation.unaccountedDropCount > 0) {
      reasons.push(
        `Baseline clean input dropped ${baseConservation.unaccountedDropCount} of ${baseInputParsed.records.length} clean records.`
      );
    }

    const driftCmd = interpolateCommand(options.command, {
      input: driftInPath,
      output: driftOutPath,
      dlq: driftDlqPath,
    });
    const driftExec = runSubprocess(driftCmd, process.cwd(), timeoutMs);

    const driftOutParsed = readOptionalOutput(driftOutPath, 'json', options.recordTag);
    const driftDlqParsed = hasDlqSlot ? readOptionalOutput(driftDlqPath, 'json', options.recordTag) : undefined;

    const outKeys = collectKeySet(driftOutParsed.records, keyField);
    const dlqKeys = driftDlqParsed ? collectKeySet(driftDlqParsed.records, keyField) : new Set<string>();

    const byKind = new Map<DriftMutationKind, ChaosEntry[]>();
    for (const entry of driftedEntries) {
      const list = byKind.get(entry.mutationKind) ?? [];
      list.push(entry);
      byKind.set(entry.mutationKind, list);
    }

    const mutationBreakdown: MutationBreakdown[] = [];
    let totalDropped = 0;

    for (const [mutationKind, entries] of byKind.entries()) {
      let outCount = 0;
      let dlqCount = 0;
      const lostKeys: string[] = [];

      for (const e of entries) {
        if (outKeys.has(e.key)) {
          outCount++;
        } else if (dlqKeys.has(e.key)) {
          dlqCount++;
        } else {
          lostKeys.push(e.key);
        }
      }

      const dropCount = lostKeys.length;
      totalDropped += dropCount;
      mutationBreakdown.push({
        mutationKind,
        injectedCount: entries.length,
        outputCount: outCount,
        deadLetterCount: dlqCount,
        unaccountedDropCount: dropCount,
        dropRatePct: Number(((dropCount / entries.length) * 100).toFixed(2)),
        lostKeys,
      });
    }

    // Fallback count accounting if output didn't preserve keyField at all
    const fallbackDrop = Math.max(
      0,
      driftedEntries.length - (driftOutParsed.records.length + (driftDlqParsed?.records.length ?? 0))
    );
    const unaccountedDropCount = Math.max(totalDropped, fallbackDrop);
    const dropRatePct = Number(((unaccountedDropCount / driftedEntries.length) * 100).toFixed(2));

    const cleanOnlyParsed = parseDatasetText(basePayload, sample.format, baseInPath, options.recordTag);
    const driftVsClean = compareDatasets(cleanOnlyParsed, driftOutParsed, undefined, {
      keyField,
      config,
      strictParseErrors: false,
    });
    const maxFieldNullSpikePct = driftVsClean.fieldDrift.reduce(
      (max, m) => Math.max(max, m.nullSpikePct),
      0
    );

    let behavior: DriftBehavior;
    let passed = true;

    if (driftExec.code !== 0) {
      behavior = 'FAIL_LOUD';
      passed = baseConservation.unaccountedDropCount === 0;
      reasons.push(
        `Pipeline failed loudly (exit ${driftExec.code}) on schema drift instead of exiting 0 with silent drops.`
      );
    } else if (unaccountedDropCount > config.maxUnaccountedDrops || dropRatePct > config.maxDropRatePct) {
      behavior = 'SILENT_DROP';
      passed = false;
      reasons.push(
        `Pipeline exited 0 while silently dropping ${unaccountedDropCount} of ${driftedEntries.length} records (${dropRatePct}%).`
      );
    } else if (
      driftOutParsed.records.length > 0 &&
      maxFieldNullSpikePct > config.maxFieldNullSpikePct * 4
    ) {
      // Threshold relaxed for intentional missing-optional drift unless massive field wipeout occurs
      behavior = 'SILENT_CORRUPTION';
      passed = false;
      reasons.push(
        `Pipeline exited 0 while coercing fields to empty/null (max null spike ${maxFieldNullSpikePct}%).`
      );
    } else {
      behavior = 'ACCOUNTED';
      passed = baseConservation.unaccountedDropCount === 0;
      reasons.push(
        `All ${driftedEntries.length} drifted records accounted for (output=${driftOutParsed.records.length}, dlq=${driftDlqParsed?.records.length ?? 0}).`
      );
    }

    return {
      passed,
      behavior,
      format: sample.format,
      seed,
      command: options.command,
      keyField,
      baseline: {
        exitCode: baseExec.code,
        inputCount: baseInputParsed.records.length,
        outputCount: baseOutParsed.records.length,
        deadLetterCount: baseDlqParsed?.records.length ?? 0,
        unaccountedDropCount: baseConservation.unaccountedDropCount,
        stderrPreview: baseExec.stderr.trim().slice(0, 240),
      },
      drifted: {
        exitCode: driftExec.code,
        injectedCount: driftedEntries.length,
        cleanControlCount: baselineEntries.length,
        mutatedCount: mutationCount,
        outputCount: driftOutParsed.records.length,
        deadLetterCount: driftDlqParsed?.records.length ?? 0,
        unaccountedDropCount,
        dropRatePct,
        maxFieldNullSpikePct,
        stderrPreview: driftExec.stderr.trim().slice(0, 240),
      },
      mutationBreakdown: mutationBreakdown.sort(
        (a, b) => b.unaccountedDropCount - a.unaccountedDropCount || a.mutationKind.localeCompare(b.mutationKind)
      ),
      reasons,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
