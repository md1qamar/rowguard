import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DataFormat, DataRecord, DatasetParseError, ParsedDataset } from './types.js';

const SUPPORTED_EXTS = new Set(['.csv', '.tsv', '.json', '.ndjson', '.jsonl', '.xml']);

export interface ParseOptions {
  format?: DataFormat;
  recordTag?: string;
}

/**
 * Strips a leading UTF-8 BOM if present.
 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Computes SHA-256 hex digest of a buffer or string.
 */
export function sha256Hex(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Detects dataset format from file extension or content sniffing.
 */
export function detectDataFormat(filePath: string, content?: string): DataFormat {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.csv') return 'csv';
  if (ext === '.tsv') return 'tsv';
  if (ext === '.xml') return 'xml';
  if (ext === '.ndjson' || ext === '.jsonl') return 'ndjson';
  if (ext === '.json') return 'json';

  if (content !== undefined) {
    const trimmed = stripBom(content).trimStart();
    if (trimmed.startsWith('<')) return 'xml';
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length > 1 && lines.every((l) => l.trim().startsWith('{'))) {
        try {
          JSON.parse(trimmed);
          return 'json';
        } catch {
          return 'ndjson';
        }
      }
      return 'json';
    }
    const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? '';
    if (firstLine.includes('\t') && !firstLine.includes(',')) return 'tsv';
  }
  return 'csv';
}

/**
 * Flattens nested plain objects using dot notation while preserving primitives and arrays.
 */
export function flattenRecordFields(
  input: Record<string, unknown>,
  prefix = '',
  out: Record<string, unknown> = {}
): Record<string, unknown> {
  for (const [key, val] of Object.entries(input)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (val !== null && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date)) {
      const entries = Object.entries(val as Record<string, unknown>);
      if (entries.length === 0) {
        out[fullKey] = val;
      } else {
        flattenRecordFields(val as Record<string, unknown>, fullKey, out);
      }
    } else {
      out[fullKey] = val;
    }
  }
  return out;
}

/**
 * Parses CSV or TSV text according to RFC 4180 without silently dropping jagged or malformed rows.
 */
export function parseDelimitedText(
  rawText: string,
  delimiter: ',' | '\t',
  sourceName = '<memory>'
): { records: DataRecord[]; fields: string[]; parseErrors: DatasetParseError[] } {
  const text = stripBom(rawText);
  const parseErrors: DatasetParseError[] = [];
  const rows: Array<{ line: number; cells: string[] }> = [];

  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;
  let line = 1;
  let rowStartLine = 1;
  let cellStarted = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentCell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') line++;
        currentCell += ch;
      }
      continue;
    }

    if (ch === '"' && !cellStarted && currentCell.length === 0) {
      inQuotes = true;
      cellStarted = true;
      continue;
    }

    if (ch === delimiter) {
      currentRow.push(currentCell);
      currentCell = '';
      cellStarted = false;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      currentRow.push(currentCell);
      const isBlankRow = currentRow.length === 1 && currentRow[0].trim() === '';
      if (!isBlankRow) {
        rows.push({ line: rowStartLine, cells: currentRow });
      }
      currentRow = [];
      currentCell = '';
      cellStarted = false;
      line++;
      rowStartLine = line;
      continue;
    }

    cellStarted = true;
    currentCell += ch;
  }

  if (inQuotes) {
    parseErrors.push({
      file: sourceName,
      line: rowStartLine,
      message: 'Unclosed quoted CSV/TSV field at end of file',
      snippet: currentCell.slice(0, 80),
    });
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell);
    const isBlankRow = currentRow.length === 1 && currentRow[0].trim() === '';
    if (!isBlankRow) {
      rows.push({ line: rowStartLine, cells: currentRow });
    }
  }

  if (rows.length === 0) {
    return { records: [], fields: [], parseErrors };
  }

  const headers = rows[0].cells.map((h, idx) => {
    const clean = h.trim();
    return clean.length > 0 ? clean : `col_${idx}`;
  });

  const records: DataRecord[] = [];
  const fieldSet = new Set<string>(headers);

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (row.cells.length !== headers.length) {
      parseErrors.push({
        file: sourceName,
        line: row.line,
        message: `Column count mismatch: expected ${headers.length}, got ${row.cells.length}`,
        snippet: row.cells.join(delimiter).slice(0, 100),
      });
    }

    const fields: Record<string, unknown> = {};
    for (let c = 0; c < headers.length; c++) {
      fields[headers[c]] = c < row.cells.length ? row.cells[c] : undefined;
    }
    for (let c = headers.length; c < row.cells.length; c++) {
      const extraKey = `_extra_${c}`;
      fields[extraKey] = row.cells[c];
      fieldSet.add(extraKey);
    }

    records.push({ index: records.length, fields });
  }

  return { records, fields: [...fieldSet], parseErrors };
}

/**
 * Parses NDJSON / JSONL text line by line while tracking malformed lines.
 */
export function parseNdjsonText(
  rawText: string,
  sourceName = '<memory>'
): { records: DataRecord[]; fields: string[]; parseErrors: DatasetParseError[] } {
  const text = stripBom(rawText);
  const lines = text.split(/\r?\n/);
  const records: DataRecord[] = [];
  const parseErrors: DatasetParseError[] = [];
  const fieldSet = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const obj =
        parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? flattenRecordFields(parsed as Record<string, unknown>)
          : { value: parsed };
      for (const k of Object.keys(obj)) fieldSet.add(k);
      records.push({ index: records.length, fields: obj });
    } catch (err) {
      parseErrors.push({
        file: sourceName,
        line: i + 1,
        message: `Invalid JSON line: ${(err as Error).message}`,
        snippet: trimmed.slice(0, 100),
      });
    }
  }

  return { records, fields: [...fieldSet], parseErrors };
}

const ENVELOPE_KEYS = ['records', 'rows', 'data', 'items', 'results', 'entries', 'dataset'];

/**
 * Parses JSON array or enveloped object dataset.
 */
export function parseJsonText(
  rawText: string,
  sourceName = '<memory>'
): { records: DataRecord[]; fields: string[]; parseErrors: DatasetParseError[] } {
  const text = stripBom(rawText).trim();
  if (!text) {
    return { records: [], fields: [], parseErrors: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      records: [],
      fields: [],
      parseErrors: [
        {
          file: sourceName,
          line: 1,
          message: `Invalid JSON document: ${(err as Error).message}`,
          snippet: text.slice(0, 100),
        },
      ],
    };
  }

  let items: unknown[];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed !== null && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const matchedEnvelope = ENVELOPE_KEYS.find((k) => Array.isArray(obj[k]));
    if (matchedEnvelope) {
      items = obj[matchedEnvelope] as unknown[];
    } else {
      const anyArrayKey = Object.keys(obj).find((k) => Array.isArray(obj[k]));
      items = anyArrayKey ? (obj[anyArrayKey] as unknown[]) : [obj];
    }
  } else {
    items = [{ value: parsed }];
  }

  const records: DataRecord[] = [];
  const fieldSet = new Set<string>();
  for (const item of items) {
    const flat =
      item !== null && typeof item === 'object' && !Array.isArray(item)
        ? flattenRecordFields(item as Record<string, unknown>)
        : { value: item };
    for (const k of Object.keys(flat)) fieldSet.add(k);
    records.push({ index: records.length, fields: flat });
  }

  return { records, fields: [...fieldSet], parseErrors: [] };
}

interface XmlElementNode {
  name: string;
  localName: string;
  attributes: Record<string, string>;
  children: XmlElementNode[];
  textParts: string[];
  line: number;
}

/**
 * Decodes standard XML entities and numeric character references.
 */
export function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#([0-9]+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseXmlAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(rawAttrs)) !== null) {
    const name = match[1];
    const value = decodeXmlEntities(match[2] ?? match[3] ?? '');
    attrs[name] = value;
  }
  return attrs;
}

function localXmlName(qname: string): string {
  const idx = qname.indexOf(':');
  return idx >= 0 ? qname.slice(idx + 1) : qname;
}

function countLinesUpTo(text: string, pos: number): number {
  let line = 1;
  for (let i = 0; i < pos; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function parseXmlTree(
  rawText: string,
  sourceName: string
): { roots: XmlElementNode[]; parseErrors: DatasetParseError[] } {
  const text = stripBom(rawText);
  const parseErrors: DatasetParseError[] = [];
  const roots: XmlElementNode[] = [];
  const stack: XmlElementNode[] = [];

  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt === -1) {
      const trailing = text.slice(i).trim();
      if (trailing && stack.length > 0) {
        stack[stack.length - 1].textParts.push(decodeXmlEntities(trailing));
      }
      break;
    }

    if (lt > i) {
      const textChunk = text.slice(i, lt);
      if (stack.length > 0 && textChunk.trim().length > 0) {
        stack[stack.length - 1].textParts.push(decodeXmlEntities(textChunk));
      }
    }

    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      if (end === -1) {
        parseErrors.push({
          file: sourceName,
          line: countLinesUpTo(text, lt),
          message: 'Unclosed XML comment',
        });
        break;
      }
      i = end + 3;
      continue;
    }

    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      if (end === -1) {
        parseErrors.push({
          file: sourceName,
          line: countLinesUpTo(text, lt),
          message: 'Unclosed XML CDATA section',
        });
        break;
      }
      const cdata = text.slice(lt + 9, end);
      if (stack.length > 0) {
        stack[stack.length - 1].textParts.push(cdata);
      }
      i = end + 3;
      continue;
    }

    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      if (end === -1) {
        parseErrors.push({
          file: sourceName,
          line: countLinesUpTo(text, lt),
          message: 'Unclosed XML processing instruction',
        });
        break;
      }
      i = end + 2;
      continue;
    }

    if (text.startsWith('<!', lt)) {
      const end = text.indexOf('>', lt + 2);
      if (end === -1) {
        parseErrors.push({
          file: sourceName,
          line: countLinesUpTo(text, lt),
          message: 'Unclosed XML declaration',
        });
        break;
      }
      i = end + 1;
      continue;
    }

    // Find tag closing `>` outside attribute quotes
    let gt = -1;
    let quote: '"' | "'" | null = null;
    for (let k = lt + 1; k < text.length; k++) {
      const c = text[k];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        gt = k;
        break;
      }
    }

    if (gt === -1) {
      parseErrors.push({
        file: sourceName,
        line: countLinesUpTo(text, lt),
        message: 'Unclosed XML tag delimiter `<`',
        snippet: text.slice(lt, lt + 80),
      });
      break;
    }

    const rawTag = text.slice(lt + 1, gt).trim();
    const line = countLinesUpTo(text, lt);

    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim();
      const top = stack[stack.length - 1];
      if (!top) {
        parseErrors.push({
          file: sourceName,
          line,
          message: `Unexpected closing tag </${closeName}> with empty stack`,
        });
      } else if (top.name !== closeName) {
        parseErrors.push({
          file: sourceName,
          line,
          message: `Mismatched XML closing tag </${closeName}> (expected </${top.name}>)`,
        });
        // Pop until matching tag if present on stack
        const matchIdx = [...stack].reverse().findIndex((n) => n.name === closeName);
        if (matchIdx >= 0) {
          stack.splice(stack.length - 1 - matchIdx);
        } else {
          stack.pop();
        }
      } else {
        stack.pop();
      }
      i = gt + 1;
      continue;
    }

    const selfClosing = rawTag.endsWith('/');
    const tagBody = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = tagBody.search(/\s/);
    const qname = spaceIdx >= 0 ? tagBody.slice(0, spaceIdx) : tagBody;
    const attrStr = spaceIdx >= 0 ? tagBody.slice(spaceIdx + 1) : '';

    if (!qname) {
      parseErrors.push({
        file: sourceName,
        line,
        message: 'Empty XML tag name',
      });
      i = gt + 1;
      continue;
    }

    const node: XmlElementNode = {
      name: qname,
      localName: localXmlName(qname),
      attributes: parseXmlAttributes(attrStr),
      children: [],
      textParts: [],
      line,
    };

    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      roots.push(node);
    }

    if (!selfClosing) {
      stack.push(node);
    }

    i = gt + 1;
  }

  for (const unclosed of stack) {
    parseErrors.push({
      file: sourceName,
      line: unclosed.line,
      message: `Unclosed XML element <${unclosed.name}>`,
    });
  }

  return { roots, parseErrors };
}

function xmlNodeToFields(node: XmlElementNode, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  for (const [k, v] of Object.entries(node.attributes)) {
    const attrKey = prefix ? `${prefix}.@${k}` : `@${k}`;
    out[attrKey] = v;
  }

  if (node.children.length === 0) {
    const textVal = node.textParts.join('').trim();
    if (prefix) {
      out[prefix] = textVal;
    } else if (textVal.length > 0 || Object.keys(node.attributes).length === 0) {
      out.value = textVal;
    }
    return out;
  }

  const nameCounts = new Map<string, number>();
  for (const child of node.children) {
    nameCounts.set(child.name, (nameCounts.get(child.name) ?? 0) + 1);
  }

  const seenIdx = new Map<string, number>();
  for (const child of node.children) {
    const count = nameCounts.get(child.name) ?? 1;
    const idx = seenIdx.get(child.name) ?? 0;
    seenIdx.set(child.name, idx + 1);

    const childKey = count > 1 ? `${child.name}[${idx}]` : child.name;
    const fullKey = prefix ? `${prefix}.${childKey}` : childKey;
    xmlNodeToFields(child, fullKey, out);
  }

  return out;
}

function collectXmlRecordNodes(
  roots: XmlElementNode[],
  recordTag?: string
): { nodes: XmlElementNode[]; detectedTag?: string } {
  if (roots.length === 0) return { nodes: [] };

  if (recordTag) {
    const matched: XmlElementNode[] = [];
    const visit = (n: XmlElementNode) => {
      if (n.name === recordTag || n.localName === recordTag) {
        matched.push(n);
        return;
      }
      for (const c of n.children) visit(c);
    };
    for (const r of roots) visit(r);
    return { nodes: matched, detectedTag: recordTag };
  }

  if (roots.length > 1) {
    return { nodes: roots, detectedTag: roots[0].name };
  }

  let container: XmlElementNode = roots[0];
  // Descend through single wrapper containers until we hit repeated record siblings
  for (let depth = 0; depth < 3; depth++) {
    if (container.children.length === 0) {
      return { nodes: [container], detectedTag: container.name };
    }
    if (container.children.length === 1 && container.children[0].children.length > 0) {
      container = container.children[0];
      continue;
    }
    break;
  }

  const countsByLocal = new Map<string, XmlElementNode[]>();
  for (const child of container.children) {
    const arr = countsByLocal.get(child.localName) ?? [];
    arr.push(child);
    countsByLocal.set(child.localName, arr);
  }

  let bestLocal: string | undefined;
  let bestNodes: XmlElementNode[] = [];
  for (const [local, arr] of countsByLocal.entries()) {
    if (arr.length > bestNodes.length) {
      bestLocal = local;
      bestNodes = arr;
    }
  }

  if (bestNodes.length >= 2) {
    return { nodes: bestNodes, detectedTag: bestLocal };
  }

  // Fallback: if container has children with sub-elements, treat children as records
  const structuredChildren = container.children.filter((c) => c.children.length > 0 || Object.keys(c.attributes).length > 0);
  if (structuredChildren.length > 0) {
    return { nodes: structuredChildren, detectedTag: structuredChildren[0].localName };
  }

  return { nodes: [container], detectedTag: container.name };
}

/**
 * Parses XML dataset text into flat DataRecords while preserving namespace & attribute drift.
 */
export function parseXmlText(
  rawText: string,
  sourceName = '<memory>',
  recordTag?: string
): { records: DataRecord[]; fields: string[]; parseErrors: DatasetParseError[]; recordTag?: string } {
  const { roots, parseErrors } = parseXmlTree(rawText, sourceName);
  const { nodes, detectedTag } = collectXmlRecordNodes(roots, recordTag);
  const records: DataRecord[] = [];
  const fieldSet = new Set<string>();

  for (const node of nodes) {
    const fields = xmlNodeToFields(node);
    for (const k of Object.keys(fields)) fieldSet.add(k);
    records.push({
      index: records.length,
      tagName: node.name,
      fields,
    });
  }

  return { records, fields: [...fieldSet], parseErrors, recordTag: detectedTag };
}

/**
 * Parses raw text in a specific format without touching disk.
 */
export function parseDatasetText(
  rawText: string,
  format: DataFormat,
  sourceName = '<memory>',
  recordTag?: string
): ParsedDataset {
  let records: DataRecord[] = [];
  let fields: string[] = [];
  let parseErrors: DatasetParseError[] = [];
  let resolvedTag = recordTag;

  if (format === 'csv') {
    ({ records, fields, parseErrors } = parseDelimitedText(rawText, ',', sourceName));
  } else if (format === 'tsv') {
    ({ records, fields, parseErrors } = parseDelimitedText(rawText, '\t', sourceName));
  } else if (format === 'ndjson') {
    ({ records, fields, parseErrors } = parseNdjsonText(rawText, sourceName));
  } else if (format === 'json') {
    ({ records, fields, parseErrors } = parseJsonText(rawText, sourceName));
  } else if (format === 'xml') {
    const res = parseXmlText(rawText, sourceName, recordTag);
    records = res.records;
    fields = res.fields;
    parseErrors = res.parseErrors;
    resolvedTag = res.recordTag;
  }

  const buf = Buffer.from(rawText, 'utf8');
  return {
    sourcePath: sourceName,
    format,
    records,
    fields,
    parseErrors,
    sha256: sha256Hex(buf),
    byteLength: buf.byteLength,
    recordTag: resolvedTag,
  };
}

function collectDataFiles(dirPath: string): string[] {
  const results: string[] = [];
  const visit = (current: string) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile() && SUPPORTED_EXTS.has(path.extname(entry.name).toLowerCase())) {
        results.push(full);
      }
    }
  };
  visit(dirPath);
  return results;
}

/**
 * Loads and parses a file or directory of sharded dataset files from disk.
 */
export function parseDatasetPath(targetPath: string, options: ParseOptions = {}): ParsedDataset {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Dataset path does not exist: ${resolved}`);
  }

  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    const buf = fs.readFileSync(resolved);
    const rawText = buf.toString('utf8');
    const format = options.format ?? detectDataFormat(resolved, rawText);
    const parsed = parseDatasetText(rawText, format, resolved, options.recordTag);
    return {
      ...parsed,
      sha256: sha256Hex(buf),
      byteLength: buf.byteLength,
    };
  }

  if (!stat.isDirectory()) {
    throw new Error(`Unsupported dataset path type: ${resolved}`);
  }

  const files = collectDataFiles(resolved);
  if (files.length === 0) {
    return {
      sourcePath: resolved,
      format: options.format ?? 'json',
      records: [],
      fields: [],
      parseErrors: [],
      sha256: sha256Hex(''),
      byteLength: 0,
      recordTag: options.recordTag,
    };
  }

  const allRecords: DataRecord[] = [];
  const fieldSet = new Set<string>();
  const allErrors: DatasetParseError[] = [];
  const hashChunks: string[] = [];
  let totalBytes = 0;
  let primaryFormat: DataFormat | undefined = options.format;
  let resolvedTag = options.recordTag;

  for (const file of files) {
    const buf = fs.readFileSync(file);
    const rawText = buf.toString('utf8');
    const fmt = options.format ?? detectDataFormat(file, rawText);
    if (!primaryFormat) primaryFormat = fmt;
    const part = parseDatasetText(rawText, fmt, file, options.recordTag);
    if (!resolvedTag && part.recordTag) resolvedTag = part.recordTag;

    for (const rec of part.records) {
      allRecords.push({
        index: allRecords.length,
        tagName: rec.tagName,
        fields: rec.fields,
      });
    }
    for (const f of part.fields) fieldSet.add(f);
    allErrors.push(...part.parseErrors);
    hashChunks.push(`${path.relative(resolved, file).replace(/\\/g, '/')}:${sha256Hex(buf)}`);
    totalBytes += buf.byteLength;
  }

  return {
    sourcePath: resolved,
    format: primaryFormat ?? 'json',
    records: allRecords,
    fields: [...fieldSet],
    parseErrors: allErrors,
    sha256: sha256Hex(hashChunks.join('\n')),
    byteLength: totalBytes,
    recordTag: resolvedTag,
  };
}
