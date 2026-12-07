import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compareDatasets } from '../src/conservation.js';
import { parseDatasetText } from '../src/parsers.js';

describe('conservation & field-drift engine', () => {
  it('catches the classic 38% silent row-drop scenario across XML input and JSON output', () => {
    const xmlRows = Array.from({ length: 100 }, (_, i) => {
      const id = `ES-${String(i + 1).padStart(3, '0')}`;
      const region = i < 38 ? 'galicia-v2' : 'madrid-v1';
      return `<record><id>${id}</id><region>${region}</region><amount>${100 + i}</amount></record>`;
    }).join('\n');

    const input = parseDatasetText(`<dataset>${xmlRows}</dataset>`, 'xml', 'input.xml');
    const surviving = input.records
      .slice(38)
      .map((r) => ({ id: r.fields.id, region: r.fields.region, amount: r.fields.amount }));
    const output = parseDatasetText(JSON.stringify(surviving), 'json', 'output.json');

    const report = compareDatasets(input, output);
    assert.equal(report.passed, false);
    assert.equal(report.inputCount, 100);
    assert.equal(report.outputCount, 62);
    assert.equal(report.unaccountedDropCount, 38);
    assert.equal(report.dropRatePct, 38);
    assert.equal(report.missingKeys.length, 38);
    assert.equal(report.missingKeys[0], 'ES-001');
    assert.ok(report.violations.some((v) => v.code === 'CONSERVATION_DROP'));
    assert.ok(report.violations.some((v) => v.code === 'COHORT_SKEW'));
  });

  it('passes when all unparseable rows are explicitly routed to a dead-letter sink', () => {
    const input = parseDatasetText(
      JSON.stringify([
        { id: '1', region: 'north', amount: 10 },
        { id: '2', region: 'north', amount: 20 },
        { id: '3', region: 'south', amount: 30 },
        { id: '4', region: 'south', amount: 40 },
      ]),
      'json',
      'in.json'
    );
    const output = parseDatasetText(
      JSON.stringify([
        { id: '1', region: 'north', amount: 10 },
        { id: '2', region: 'north', amount: 20 },
        { id: '4', region: 'south', amount: 40 },
      ]),
      'json',
      'out.json'
    );
    const dlq = parseDatasetText(
      JSON.stringify([{ id: '3', reason: 'malformed_tax_code' }]),
      'json',
      'dlq.json'
    );

    const report = compareDatasets(input, output, dlq);
    assert.equal(report.passed, true);
    assert.equal(report.unaccountedDropCount, 0);
    assert.equal(report.deadLetterCount, 1);
    assert.deepEqual(report.deadLetterKeys, ['3']);
  });

  it('detects silent field nullification and placeholder coercion even when 100% of rows survive', () => {
    const input = parseDatasetText(
      JSON.stringify([
        { id: '1', tax_id: 'A111', amount: 50 },
        { id: '2', tax_id: 'B222', amount: 60 },
        { id: '3', tax_id: 'C333', amount: 70 },
        { id: '4', tax_id: 'D444', amount: 80 },
      ]),
      'json',
      'in.json'
    );
    const output = parseDatasetText(
      JSON.stringify([
        { id: '1', tax_id: '', amount: 50 },
        { id: '2', tax_id: null, amount: 60 },
        { id: '3', tax_id: 'N/A', amount: 70 },
        { id: '4', tax_id: 'D444', amount: 80 },
      ]),
      'json',
      'out.json'
    );

    const report = compareDatasets(input, output);
    assert.equal(report.passed, false);
    assert.equal(report.unaccountedDropCount, 0);
    assert.ok(report.violations.some((v) => v.code === 'FIELD_NULL_SPIKE'));
    const taxMetric = report.fieldDrift.find((f) => f.field === 'tax_id');
    assert.ok(taxMetric);
    assert.equal(taxMetric.inputFillRatePct, 100);
    assert.equal(taxMetric.outputFillRatePct, 50);
    assert.equal(taxMetric.placeholderSpikeCount, 1);
  });

  it('catches silent zero-output failures and duplicate-masked drops', () => {
    const input = parseDatasetText(
      JSON.stringify([
        { id: '1', val: 'a' },
        { id: '2', val: 'b' },
      ]),
      'json',
      'in.json'
    );
    const emptyOut = parseDatasetText('[]', 'json', 'empty.json');
    const zeroReport = compareDatasets(input, emptyOut);
    assert.equal(zeroReport.passed, false);
    assert.ok(zeroReport.violations.some((v) => v.code === 'SILENT_ZERO_OUTPUT'));

    const dupOut = parseDatasetText(
      JSON.stringify([
        { id: '1', val: 'a' },
        { id: '1', val: 'a' },
      ]),
      'json',
      'dup.json'
    );
    const dupReport = compareDatasets(input, dupOut);
    assert.equal(dupReport.passed, false);
    assert.equal(dupReport.unaccountedDropCount, 1);
    assert.deepEqual(dupReport.missingKeys, ['2']);
    assert.deepEqual(dupReport.duplicateOutputKeys, ['1']);
    assert.ok(dupReport.violations.some((v) => v.code === 'PHANTOM_DUPLICATE'));
  });
});
