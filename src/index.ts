export { scanDirectory } from './ast-scanner.js';
export type { ScanOptions } from './ast-scanner.js';
export { DEFAULT_CONFIG, RULE_CATALOG, initConfigFile, loadConfig, mergeConfig } from './config.js';
export { compareDatasets, detectKeyField } from './conservation.js';
export type { CompareOptions } from './conservation.js';
export { runDriftTest } from './drift-chaos.js';
export type { DriftTestOptions } from './drift-chaos.js';
export {
  formatCheckReport,
  formatConservationReport,
  formatDriftTestReport,
  formatScanReport,
} from './formatters.js';
export {
  decodeXmlEntities,
  detectDataFormat,
  flattenRecordFields,
  parseDatasetPath,
  parseDatasetText,
  parseDelimitedText,
  parseJsonText,
  parseNdjsonText,
  parseXmlText,
  sha256Hex,
  stripBom,
} from './parsers.js';
export type { ParseOptions } from './parsers.js';
export {
  createConservationReceipt,
  verifyConservationReceipt,
  writeConservationReceipt,
} from './receipt.js';
export type {
  CheckReport,
  CodeFinding,
  CohortSkewMetric,
  ConservationReceipt,
  ConservationReport,
  ConservationViolation,
  DataFormat,
  DataRecord,
  DatasetParseError,
  DriftBehavior,
  DriftMutationKind,
  DriftTestReport,
  FieldDriftMetric,
  MutationBreakdown,
  OutputFormat,
  ParsedDataset,
  ReceiptVerificationResult,
  RowguardConfig,
  RuleDefinition,
  RuleId,
  ScanReport,
  Severity,
  ViolationCode,
} from './types.js';
