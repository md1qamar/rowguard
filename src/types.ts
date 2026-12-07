export type DataFormat = 'csv' | 'tsv' | 'json' | 'ndjson' | 'xml';

export type OutputFormat = 'text' | 'json' | 'markdown' | 'sarif';

export type Severity = 'error' | 'warning' | 'info';

export type RuleId =
  | 'SD001'
  | 'SD002'
  | 'SD003'
  | 'SD004'
  | 'SD005'
  | 'SD006'
  | 'SD007';

export interface RuleDefinition {
  id: RuleId;
  name: string;
  severity: Severity;
  summary: string;
  remediation: string;
}

export interface DataRecord {
  index: number;
  fields: Record<string, unknown>;
  tagName?: string;
}

export interface DatasetParseError {
  file: string;
  line: number;
  message: string;
  snippet?: string;
}

export interface ParsedDataset {
  sourcePath: string;
  format: DataFormat;
  records: DataRecord[];
  fields: string[];
  parseErrors: DatasetParseError[];
  sha256: string;
  byteLength: number;
  recordTag?: string;
}

export interface FieldDriftMetric {
  field: string;
  inputNonEmptyCount: number;
  outputNonEmptyCount: number;
  inputFillRatePct: number;
  outputFillRatePct: number;
  nullSpikePct: number;
  inputPlaceholderCount: number;
  outputPlaceholderCount: number;
  placeholderSpikeCount: number;
  dominantInputType: string;
  dominantOutputType: string;
  typeChanged: boolean;
}

export interface CohortSkewMetric {
  groupField: string;
  cohortValue: string;
  inputCount: number;
  outputCount: number;
  deadLetterCount: number;
  unaccountedDropCount: number;
  dropRatePct: number;
}

export type ViolationCode =
  | 'CONSERVATION_DROP'
  | 'SILENT_ZERO_OUTPUT'
  | 'FIELD_NULL_SPIKE'
  | 'PLACEHOLDER_COERCION_SPIKE'
  | 'COHORT_SKEW'
  | 'INPUT_PARSE_ERROR'
  | 'OUTPUT_PARSE_ERROR'
  | 'DLQ_PARSE_ERROR'
  | 'PHANTOM_DUPLICATE';

export interface ConservationViolation {
  code: ViolationCode;
  severity: Severity;
  message: string;
  detail?: Record<string, unknown>;
}

export interface ConservationReport {
  passed: boolean;
  inputPath: string;
  outputPath: string;
  deadLetterPath?: string;
  inputFormat: DataFormat;
  outputFormat: DataFormat;
  inputSha256: string;
  outputSha256: string;
  deadLetterSha256?: string;
  keyField?: string;
  groupField?: string;
  inputCount: number;
  outputCount: number;
  deadLetterCount: number;
  accountedCount: number;
  unaccountedDropCount: number;
  phantomGainCount: number;
  dropRatePct: number;
  accountedRatePct: number;
  missingKeys: string[];
  duplicateOutputKeys: string[];
  deadLetterKeys: string[];
  inputParseErrors: DatasetParseError[];
  outputParseErrors: DatasetParseError[];
  deadLetterParseErrors: DatasetParseError[];
  fieldDrift: FieldDriftMetric[];
  cohortSkew: CohortSkewMetric[];
  violations: ConservationViolation[];
}

export interface CodeFinding {
  ruleId: RuleId;
  ruleName: string;
  severity: Severity;
  file: string;
  line: number;
  column: number;
  language: 'typescript' | 'javascript' | 'python' | 'sql' | 'config';
  message: string;
  snippet: string;
  remediation: string;
}

export interface ScanReport {
  passed: boolean;
  targetPath: string;
  scannedFiles: number;
  findings: CodeFinding[];
  countsByRule: Record<string, number>;
  countsBySeverity: Record<Severity, number>;
}

export type DriftMutationKind =
  | 'clean-control'
  | 'xml-namespace-prefix'
  | 'xml-attr-migration'
  | 'xml-wrapper-shift'
  | 'xml-malformed-number'
  | 'xml-unicode-cdata'
  | 'xml-missing-optional'
  | 'csv-extra-column'
  | 'csv-missing-column'
  | 'csv-quoted-delimiter'
  | 'csv-decimal-comma'
  | 'csv-missing-required'
  | 'json-key-case-drift'
  | 'json-scalar-to-array'
  | 'json-stringified-number'
  | 'json-missing-field'
  | 'ndjson-malformed-line';

export type DriftBehavior =
  | 'ACCOUNTED'
  | 'FAIL_LOUD'
  | 'SILENT_DROP'
  | 'SILENT_CORRUPTION'
  | 'EXEC_ERROR';

export interface MutationBreakdown {
  mutationKind: DriftMutationKind;
  injectedCount: number;
  outputCount: number;
  deadLetterCount: number;
  unaccountedDropCount: number;
  dropRatePct: number;
  lostKeys: string[];
}

export interface DriftTestReport {
  passed: boolean;
  behavior: DriftBehavior;
  format: DataFormat;
  seed: number;
  command: string;
  keyField: string;
  baseline: {
    exitCode: number;
    inputCount: number;
    outputCount: number;
    deadLetterCount: number;
    unaccountedDropCount: number;
    stderrPreview: string;
  };
  drifted: {
    exitCode: number;
    injectedCount: number;
    cleanControlCount: number;
    mutatedCount: number;
    outputCount: number;
    deadLetterCount: number;
    unaccountedDropCount: number;
    dropRatePct: number;
    maxFieldNullSpikePct: number;
    stderrPreview: string;
  };
  mutationBreakdown: MutationBreakdown[];
  reasons: string[];
}

export interface ConservationReceipt {
  schemaVersion: '1.0.0';
  tool: 'rowguard';
  generatedAt: string;
  passed: boolean;
  inputPath: string;
  outputPath: string;
  deadLetterPath?: string;
  inputSha256: string;
  outputSha256: string;
  deadLetterSha256?: string;
  inputCount: number;
  outputCount: number;
  deadLetterCount: number;
  unaccountedDropCount: number;
  dropRatePct: number;
  violations: ConservationViolation[];
  digestSha256: string;
}

export interface ReceiptVerificationResult {
  valid: boolean;
  receiptPath: string;
  digestMatches: boolean;
  filesVerified: {
    inputMatches: boolean | null;
    outputMatches: boolean | null;
    deadLetterMatches: boolean | null;
  };
  reasons: string[];
}

export interface RowguardConfig {
  maxDropRatePct: number;
  maxUnaccountedDrops: number;
  maxFieldNullSpikePct: number;
  maxPlaceholderSpikeCount: number;
  maxCohortSkewPct: number;
  allowPhantomGain: boolean;
  failOnScanWarnings: boolean;
  ignoreDirs: string[];
  ignoreRules: RuleId[];
  severityOverrides: Partial<Record<RuleId, Severity>>;
}

export interface CheckReport {
  passed: boolean;
  scan: ScanReport;
  conservation?: ConservationReport;
  receipt?: ConservationReceipt;
}
