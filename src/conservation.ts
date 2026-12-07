import { DEFAULT_CONFIG } from './config.js';
import type {
  CohortSkewMetric,
  ConservationReport,
  ConservationViolation,
  DataRecord,
  FieldDriftMetric,
  ParsedDataset,
  RowguardConfig,
} from './types.js';

const CANDIDATE_KEY_FIELDS = [
  'id',
  '@id',
  'record_id',
  'recordId',
  'uuid',
  'guid',
  'code',
  'key',
  'slug',
  'sku',
  'row_id',
];

const PLACEHOLDER_STRINGS = new Set(['n/a', 'na', 'null', 'undefined', 'nan', 'none']);

export interface CompareOptions {
  keyField?: string;
  groupField?: string;
  config?: RowguardConfig;
  strictParseErrors?: boolean;
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function isNonEmptyValue(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  return true;
}

function isPlaceholderValue(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  return PLACEHOLDER_STRINGS.has(val.trim().toLowerCase());
}

function classifyValueType(val: unknown): string {
  if (val === undefined || val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  if (typeof val === 'number') return Number.isNaN(val) ? 'nan' : 'number';
  if (typeof val === 'boolean') return 'boolean';
  if (typeof val === 'string') {
    const t = val.trim();
    if (!t) return 'empty';
    if (/^-?\d+(\.\d+)?$/.test(t)) return 'numeric-string';
    return 'string';
  }
  return typeof val;
}

function dominantType(records: DataRecord[], field: string): string {
  const counts = new Map<string, number>();
  for (const r of records) {
    const v = r.fields[field];
    if (!isNonEmptyValue(v)) continue;
    const t = classifyValueType(v);
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  let best = 'empty';
  let bestCount = 0;
  for (const [k, c] of counts.entries()) {
    if (c > bestCount) {
      best = k;
      bestCount = c;
    }
  }
  return best;
}

function extractFieldLookup(record: DataRecord, fieldName: string): unknown {
  if (fieldName in record.fields) return record.fields[fieldName];
  if (`@${fieldName}` in record.fields) return record.fields[`@${fieldName}`];
  const lower = fieldName.toLowerCase();
  for (const [k, v] of Object.entries(record.fields)) {
    const bare = k.startsWith('@') ? k.slice(1) : k;
    const local = bare.includes(':') ? bare.slice(bare.indexOf(':') + 1) : bare;
    if (k.toLowerCase() === lower || bare.toLowerCase() === lower || local.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

/**
 * Auto-detects a primary key field if populated across at least 50% of input records.
 */
export function detectKeyField(input: ParsedDataset, output?: ParsedDataset): string | undefined {
  if (input.records.length === 0) return undefined;
  const availableFields = new Set(input.fields);
  const outputFields = new Set(output?.fields ?? []);

  for (const candidate of CANDIDATE_KEY_FIELDS) {
    const matchedField = [...availableFields].find(
      (f) => f.toLowerCase() === candidate.toLowerCase()
    );
    if (!matchedField) continue;

    let nonEmpty = 0;
    const distinct = new Set<string>();
    for (const rec of input.records) {
      const val = rec.fields[matchedField];
      if (isNonEmptyValue(val)) {
        nonEmpty++;
        distinct.add(String(val).trim());
      }
    }

    const coverage = nonEmpty / input.records.length;
    const uniqueRatio = nonEmpty > 0 ? distinct.size / nonEmpty : 0;
    const existsInOutput =
      outputFields.size === 0 ||
      outputFields.has(matchedField) ||
      [...outputFields].some((f) => f.replace(/^@/, '').toLowerCase() === matchedField.replace(/^@/, '').toLowerCase());

    if (coverage >= 0.5 && uniqueRatio >= 0.8 && existsInOutput) {
      return matchedField;
    }
  }

  return undefined;
}

/**
 * Auto-detects a low-cardinality categorical grouping field for cohort drop-skew checks.
 */
function detectGroupField(input: ParsedDataset, keyField?: string): string | undefined {
  if (input.records.length < 4) return undefined;

  // Check if XML record tag names vary (e.g. <item> vs <ns:item>)
  const distinctTags = new Set(input.records.map((r) => r.tagName).filter(Boolean));
  if (distinctTags.size >= 2 && distinctTags.size <= 20) {
    return '_xmlTag';
  }

  let bestField: string | undefined;
  let bestScore = -1;

  for (const field of input.fields) {
    if (keyField && field.toLowerCase() === keyField.toLowerCase()) continue;
    const values = new Set<string>();
    let nonEmpty = 0;
    for (const rec of input.records) {
      const val = rec.fields[field];
      if (isNonEmptyValue(val)) {
        nonEmpty++;
        values.add(String(val).trim());
      }
    }
    const coverage = nonEmpty / input.records.length;
    if (coverage < 0.7) continue;
    if (values.size < 2 || values.size > Math.min(20, Math.floor(input.records.length / 2))) continue;

    const preferenceBonus = /(region|category|type|variant|source|country|province|status|kind|group)/i.test(field)
      ? 2
      : 1;
    const score = preferenceBonus * coverage;
    if (score > bestScore) {
      bestScore = score;
      bestField = field;
    }
  }

  return bestField;
}

function readCohortValue(rec: DataRecord, groupField: string): string {
  if (groupField === '_xmlTag') {
    return rec.tagName ?? '(unknown)';
  }
  const val = extractFieldLookup(rec, groupField);
  return isNonEmptyValue(val) ? String(val).trim() : '(empty)';
}

function computeFieldDrift(input: ParsedDataset, output: ParsedDataset): FieldDriftMetric[] {
  if (input.records.length === 0) return [];
  const metrics: FieldDriftMetric[] = [];

  for (const field of input.fields) {
    let inNonEmpty = 0;
    let inPlaceholders = 0;
    for (const r of input.records) {
      const v = r.fields[field];
      if (isNonEmptyValue(v)) {
        inNonEmpty++;
        if (isPlaceholderValue(v)) inPlaceholders++;
      }
    }

    let outNonEmpty = 0;
    let outPlaceholders = 0;
    for (const r of output.records) {
      const v = extractFieldLookup(r, field);
      if (isNonEmptyValue(v)) {
        outNonEmpty++;
        if (isPlaceholderValue(v)) outPlaceholders++;
      }
    }

    const inputFillRatePct = round2((inNonEmpty / input.records.length) * 100);
    const outputFillRatePct =
      output.records.length > 0 ? round2((outNonEmpty / output.records.length) * 100) : 0;
    const nullSpikePct = round2(Math.max(0, inputFillRatePct - outputFillRatePct));
    const placeholderSpikeCount = Math.max(0, outPlaceholders - inPlaceholders);

    const domIn = dominantType(input.records, field);
    const domOut = output.records.length > 0 ? dominantType(output.records, field) : 'empty';
    const typeChanged =
      output.records.length > 0 &&
      domIn !== 'empty' &&
      domOut !== 'empty' &&
      domIn !== domOut &&
      !(domIn === 'numeric-string' && domOut === 'number') &&
      !(domIn === 'number' && domOut === 'numeric-string');

    metrics.push({
      field,
      inputNonEmptyCount: inNonEmpty,
      outputNonEmptyCount: outNonEmpty,
      inputFillRatePct,
      outputFillRatePct,
      nullSpikePct,
      inputPlaceholderCount: inPlaceholders,
      outputPlaceholderCount: outPlaceholders,
      placeholderSpikeCount,
      dominantInputType: domIn,
      dominantOutputType: domOut,
      typeChanged,
    });
  }

  return metrics.sort((a, b) => b.nullSpikePct - a.nullSpikePct || a.field.localeCompare(b.field));
}

/**
 * Compares an input dataset against output (+ optional dead-letter) dataset
 * and evaluates conservation invariants, field nullification, and cohort skew.
 */
export function compareDatasets(
  input: ParsedDataset,
  output: ParsedDataset,
  deadLetter?: ParsedDataset,
  options: CompareOptions = {}
): ConservationReport {
  const config = options.config ?? DEFAULT_CONFIG;
  const keyField = options.keyField ?? detectKeyField(input, output);
  const groupField = options.groupField ?? detectGroupField(input, keyField);

  const inputCount = input.records.length;
  const outputCount = output.records.length;
  const deadLetterCount = deadLetter?.records.length ?? 0;
  const accountedCount = outputCount + deadLetterCount;

  const missingKeys: string[] = [];
  const duplicateOutputKeys: string[] = [];
  const deadLetterKeys: string[] = [];

  const outputKeySet = new Set<string>();
  const dlqKeySet = new Set<string>();

  if (keyField) {
    const outCounts = new Map<string, number>();
    for (const rec of output.records) {
      const val = extractFieldLookup(rec, keyField);
      if (isNonEmptyValue(val)) {
        const k = String(val).trim();
        outputKeySet.add(k);
        outCounts.set(k, (outCounts.get(k) ?? 0) + 1);
      }
    }
    for (const [k, count] of outCounts.entries()) {
      if (count > 1) duplicateOutputKeys.push(k);
    }

    if (deadLetter) {
      for (const rec of deadLetter.records) {
        const val = extractFieldLookup(rec, keyField);
        if (isNonEmptyValue(val)) {
          const k = String(val).trim();
          dlqKeySet.add(k);
          deadLetterKeys.push(k);
        }
      }
    }

    for (const rec of input.records) {
      const val = extractFieldLookup(rec, keyField);
      if (isNonEmptyValue(val)) {
        const k = String(val).trim();
        if (!outputKeySet.has(k) && !dlqKeySet.has(k)) {
          missingKeys.push(k);
        }
      }
    }
  }

  const countShortfall = Math.max(0, inputCount - accountedCount);
  const unaccountedDropCount = Math.max(countShortfall, missingKeys.length);
  const phantomGainCount = Math.max(0, accountedCount - inputCount);
  const dropRatePct = inputCount > 0 ? round2((unaccountedDropCount / inputCount) * 100) : 0;
  const accountedRatePct = inputCount > 0 ? round2(((inputCount - unaccountedDropCount) / inputCount) * 100) : 100;

  const fieldDrift = computeFieldDrift(input, output);

  const cohortSkew: CohortSkewMetric[] = [];
  if (groupField && keyField) {
    const cohortStats = new Map<
      string,
      { inputCount: number; outputCount: number; deadLetterCount: number; dropped: number }
    >();

    for (const rec of input.records) {
      const cohort = readCohortValue(rec, groupField);
      const entry = cohortStats.get(cohort) ?? {
        inputCount: 0,
        outputCount: 0,
        deadLetterCount: 0,
        dropped: 0,
      };
      entry.inputCount++;

      const keyVal = extractFieldLookup(rec, keyField);
      const k = isNonEmptyValue(keyVal) ? String(keyVal).trim() : '';
      if (k && outputKeySet.has(k)) {
        entry.outputCount++;
      } else if (k && dlqKeySet.has(k)) {
        entry.deadLetterCount++;
      } else {
        entry.dropped++;
      }
      cohortStats.set(cohort, entry);
    }

    for (const [cohortValue, st] of cohortStats.entries()) {
      const cohortDropRate = st.inputCount > 0 ? round2((st.dropped / st.inputCount) * 100) : 0;
      cohortSkew.push({
        groupField,
        cohortValue,
        inputCount: st.inputCount,
        outputCount: st.outputCount,
        deadLetterCount: st.deadLetterCount,
        unaccountedDropCount: st.dropped,
        dropRatePct: cohortDropRate,
      });
    }
    cohortSkew.sort((a, b) => b.dropRatePct - a.dropRatePct || b.unaccountedDropCount - a.unaccountedDropCount);
  }

  const violations: ConservationViolation[] = [];

  if (options.strictParseErrors !== false) {
    if (input.parseErrors.length > 0) {
      violations.push({
        code: 'INPUT_PARSE_ERROR',
        severity: 'error',
        message: `Input dataset has ${input.parseErrors.length} parse error(s) (first at line ${input.parseErrors[0].line}: ${input.parseErrors[0].message})`,
      });
    }
    if (output.parseErrors.length > 0) {
      violations.push({
        code: 'OUTPUT_PARSE_ERROR',
        severity: 'error',
        message: `Output dataset has ${output.parseErrors.length} parse error(s) (first at line ${output.parseErrors[0].line}: ${output.parseErrors[0].message})`,
      });
    }
    if (deadLetter && deadLetter.parseErrors.length > 0) {
      violations.push({
        code: 'DLQ_PARSE_ERROR',
        severity: 'error',
        message: `Dead-letter dataset has ${deadLetter.parseErrors.length} parse error(s)`,
      });
    }
  }

  if (inputCount > 0 && outputCount === 0 && deadLetterCount === 0) {
    violations.push({
      code: 'SILENT_ZERO_OUTPUT',
      severity: 'error',
      message: `Silent zero-output failure: input had ${inputCount} record(s), but output and dead-letter both contain 0 records.`,
    });
  } else if (unaccountedDropCount > config.maxUnaccountedDrops || dropRatePct > config.maxDropRatePct) {
    const keyPreview =
      missingKeys.length > 0
        ? ` Missing keys: ${missingKeys.slice(0, 8).join(', ')}${missingKeys.length > 8 ? ` (+${missingKeys.length - 8} more)` : ''}.`
        : '';
    violations.push({
      code: 'CONSERVATION_DROP',
      severity: 'error',
      message: `Conservation invariant violated: ${unaccountedDropCount} of ${inputCount} records (${dropRatePct}%) silently dropped (output=${outputCount}, dlq=${deadLetterCount}, maxDropRatePct=${config.maxDropRatePct}%).${keyPreview}`,
      detail: { unaccountedDropCount, dropRatePct, inputCount, outputCount, deadLetterCount },
    });
  }

  if (!config.allowPhantomGain && (phantomGainCount > 0 || duplicateOutputKeys.length > 0)) {
    violations.push({
      code: 'PHANTOM_DUPLICATE',
      severity: 'error',
      message: `Phantom record gain or duplicate key detected: phantomGain=${phantomGainCount}, duplicateOutputKeys=${duplicateOutputKeys.length}.`,
      detail: { phantomGainCount, duplicateOutputKeys: duplicateOutputKeys.slice(0, 10) },
    });
  }

  if (outputCount > 0) {
    for (const metric of fieldDrift) {
      if (metric.nullSpikePct > config.maxFieldNullSpikePct) {
        violations.push({
          code: 'FIELD_NULL_SPIKE',
          severity: 'error',
          message: `Field "${metric.field}" fill rate dropped from ${metric.inputFillRatePct}% to ${metric.outputFillRatePct}% (-${metric.nullSpikePct}% null spike, max allowed ${config.maxFieldNullSpikePct}%).`,
          detail: { field: metric.field, nullSpikePct: metric.nullSpikePct },
        });
      }
      if (metric.placeholderSpikeCount > config.maxPlaceholderSpikeCount) {
        violations.push({
          code: 'PLACEHOLDER_COERCION_SPIKE',
          severity: 'error',
          message: `Field "${metric.field}" gained ${metric.placeholderSpikeCount} placeholder value(s) ("N/A"/"null"/"NaN") in output.`,
          detail: { field: metric.field, placeholderSpikeCount: metric.placeholderSpikeCount },
        });
      }
    }
  }

  for (const cohort of cohortSkew) {
    if (
      cohort.inputCount >= 2 &&
      cohort.unaccountedDropCount > 0 &&
      cohort.dropRatePct - dropRatePct > config.maxCohortSkewPct
    ) {
      violations.push({
        code: 'COHORT_SKEW',
        severity: 'error',
        message: `Stratified drop skew on ${cohort.groupField}="${cohort.cohortValue}": ${cohort.unaccountedDropCount}/${cohort.inputCount} dropped (${cohort.dropRatePct}% vs ${dropRatePct}% overall).`,
        detail: { ...cohort },
      });
    }
  }

  const passed = violations.filter((v) => v.severity === 'error').length === 0;

  return {
    passed,
    inputPath: input.sourcePath,
    outputPath: output.sourcePath,
    deadLetterPath: deadLetter?.sourcePath,
    inputFormat: input.format,
    outputFormat: output.format,
    inputSha256: input.sha256,
    outputSha256: output.sha256,
    deadLetterSha256: deadLetter?.sha256,
    keyField,
    groupField,
    inputCount,
    outputCount,
    deadLetterCount,
    accountedCount,
    unaccountedDropCount,
    phantomGainCount,
    dropRatePct,
    accountedRatePct,
    missingKeys,
    duplicateOutputKeys,
    deadLetterKeys,
    inputParseErrors: input.parseErrors,
    outputParseErrors: output.parseErrors,
    deadLetterParseErrors: deadLetter?.parseErrors ?? [],
    fieldDrift,
    cohortSkew,
    violations,
  };
}
