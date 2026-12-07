import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  detectDataFormat,
  parseDatasetPath,
  parseDatasetText,
  parseDelimitedText,
  parseNdjsonText,
  parseXmlText,
} from '../src/parsers.js';

describe('parsers', () => {
  it('parses RFC 4180 CSV with BOM, quoted delimiters, escaped quotes, embedded newlines, and flags jagged rows', () => {
    const csv =
      '\uFEFFid,company,notes,amount\r\n' +
      '1,"Acme, S.A.","Line 1\nLine ""2""",120.50\r\n' +
      '2,Beta Corp,Clean row,99.00\r\n' +
      '3,Broken Row\r\n';

    const res = parseDelimitedText(csv, ',', 'sample.csv');
    assert.equal(res.records.length, 3);
    assert.deepEqual(res.fields, ['id', 'company', 'notes', 'amount']);
    assert.equal(res.records[0].fields.company, 'Acme, S.A.');
    assert.equal(res.records[0].fields.notes, 'Line 1\nLine "2"');
    assert.equal(res.records[2].fields.id, '3');
    assert.equal(res.records[2].fields.amount, undefined);
    assert.equal(res.parseErrors.length, 1);
    assert.equal(res.parseErrors[0].line, 5);
  });

  it('parses XML with CDATA, entities, attributes, namespaces, and auto-detects repeated record tags', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<licitaciones>
  <contrato id="ES-001" tipo="obras">
    <titulo><![CDATA[Reforma & Pavimento — León]]></titulo>
    <importe>1500.25</importe>
    <organismo>Ayto &amp; Diputación</organismo>
  </contrato>
  <ns2:contrato id="ES-002" tipo="servicios">
    <titulo>Mantenimiento IT</titulo>
    <ns2:importe>820.00</ns2:importe>
    <organismo>Junta Central</organismo>
  </ns2:contrato>
</licitaciones>`;

    const res = parseXmlText(xml, 'contratos.xml');
    assert.equal(res.parseErrors.length, 0);
    assert.equal(res.recordTag, 'contrato');
    assert.equal(res.records.length, 2);
    assert.equal(res.records[0].tagName, 'contrato');
    assert.equal(res.records[0].fields['@id'], 'ES-001');
    assert.equal(res.records[0].fields.titulo, 'Reforma & Pavimento — León');
    assert.equal(res.records[0].fields.organismo, 'Ayto & Diputación');
    assert.equal(res.records[1].tagName, 'ns2:contrato');
    assert.equal(res.records[1].fields['ns2:importe'], '820.00');
  });

  it('records unclosed XML tags in parseErrors instead of silently ignoring corruption', () => {
    const brokenXml = '<dataset><row><id>1</id><val>ok</val></row><row><id>2</id><val>cut';
    const res = parseXmlText(brokenXml, 'broken.xml');
    assert.ok(res.parseErrors.length >= 1);
  });

  it('parses NDJSON and records malformed JSON lines with exact line numbers', () => {
    const ndjson = [
      '{"id":"r1","meta":{"region":"north"},"total":10}',
      '{"id":"r2", BROKEN_JSON',
      '{"id":"r3","meta":{"region":"south"},"total":25}',
    ].join('\n');

    const res = parseNdjsonText(ndjson, 'events.ndjson');
    assert.equal(res.records.length, 2);
    assert.equal(res.records[0].fields['meta.region'], 'north');
    assert.equal(res.parseErrors.length, 1);
    assert.equal(res.parseErrors[0].line, 2);
  });

  it('extracts JSON array envelopes and sniffs formats reliably', () => {
    const jsonText = JSON.stringify({
      source: 'open-data-es',
      records: [
        { id: '1', nested: { price: 12 } },
        { id: '2', nested: { price: 24 } },
      ],
    });
    assert.equal(detectDataFormat('unknown.dat', jsonText), 'json');
    const parsed = parseDatasetText(jsonText, 'json', 'payload.json');
    assert.equal(parsed.records.length, 2);
    assert.equal(parsed.records[0].fields['nested.price'], 12);
  });

  it('loads and aggregates sharded datasets across a directory deterministically', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rowguard-shards-'));
    try {
      fs.writeFileSync(path.join(dir, 'part-01.ndjson'), '{"id":"a","v":1}\n{"id":"b","v":2}\n');
      fs.writeFileSync(path.join(dir, 'part-02.ndjson'), '{"id":"c","v":3}\n');
      const parsed = parseDatasetPath(dir);
      assert.equal(parsed.records.length, 3);
      assert.deepEqual(
        parsed.records.map((r) => r.fields.id),
        ['a', 'b', 'c']
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
