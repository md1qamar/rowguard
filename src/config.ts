import fs from 'node:fs';
import path from 'node:path';
import type { RowguardConfig, RuleDefinition, RuleId, Severity } from './types.js';

export const DEFAULT_CONFIG: RowguardConfig = {
  maxDropRatePct: 0,
  maxUnaccountedDrops: 0,
  maxFieldNullSpikePct: 5,
  maxPlaceholderSpikeCount: 2,
  maxCohortSkewPct: 10,
  allowPhantomGain: false,
  failOnScanWarnings: false,
  ignoreDirs: [
    '.git',
    'node_modules',
    'dist',
    'dist-test',
    'build',
    'coverage',
    '.venv',
    'venv',
    '__pycache__',
    '.rowguard',
  ],
  ignoreRules: [],
  severityOverrides: {},
};

export const RULE_CATALOG: Record<RuleId, RuleDefinition> = {
  SD001: {
    id: 'SD001',
    name: 'loop-catch-skip',
    severity: 'error',
    summary:
      'Exception caught inside a record loop/iterator and skipped (`continue`/`return null`/`pass`) without rethrowing or writing to a dead-letter sink.',
    remediation:
      'Route failed records to an explicit dead-letter sink (`dlq.push(record)` / `quarantine(...)`), increment a checked error counter, or fail loudly.',
  },
  SD002: {
    id: 'SD002',
    name: 'nullable-map-filter',
    severity: 'error',
    summary:
      'Fallible `.map(...)` returning `null`/`undefined` chained into `.filter(Boolean)` or null-stripping comprehension, silently dropping unparseable rows.',
    remediation:
      'Partition results into `{ valid, deadLetter }` instead of filtering nulls after a fallible parse.',
  },
  SD003: {
    id: 'SD003',
    name: 'swallowed-rejection',
    severity: 'error',
    summary:
      'Async pipeline step suppresses rejection with `.catch(() => null | [] | {} | undefined)`, causing silent loss in batch promises.',
    remediation:
      'Use `Promise.allSettled` and route rejected records to dead-letter storage or fail the batch.',
  },
  SD004: {
    id: 'SD004',
    name: 'silent-coercion-fallback',
    severity: 'warning',
    summary:
      'Parser or numeric/date conversion swallows failure into empty/default fallback (`|| 0`, `?? ""`, or catch `{}`), hiding schema drift as null/zero values.',
    remediation:
      'Validate parsed fields explicitly against schema constraints and reject or quarantine malformed records.',
  },
  SD005: {
    id: 'SD005',
    name: 'silent-dead-branch',
    severity: 'warning',
    summary:
      'Early `return`/`continue` on missing/empty record field inside an ingest/transform path without logging, metrics, or dead-letter emission.',
    remediation:
      'Emit a structured rejection or raise a validation error so dropped rows remain observable.',
  },
  SD006: {
    id: 'SD006',
    name: 'weak-pipeline-assertion',
    severity: 'warning',
    summary:
      'Pipeline/parser test only checks non-empty output (`length > 0` / `toBeTruthy()`) instead of asserting exact row conservation.',
    remediation:
      'Assert `output.length + dlq.length === input.length` and verify zero unaccounted row drops.',
  },
  SD007: {
    id: 'SD007',
    name: 'unbounded-skip-option',
    severity: 'error',
    summary:
      'Parser or loader configured to silently skip malformed records (`on_bad_lines="skip"`, `ignoreErrors: true`, `relax_column_count: true`).',
    remediation:
      'Replace skip flags with strict failure (`error`) or a callback/handler that routes malformed rows to a dead-letter file.',
  },
};

/**
 * Loads `.rowguard.json` from an explicit path or walks upward from startDir.
 */
export function loadConfig(startDir = process.cwd(), explicitConfigPath?: string): RowguardConfig {
  let configPath: string | undefined;

  if (explicitConfigPath) {
    configPath = path.resolve(explicitConfigPath);
    if (!fs.existsSync(configPath)) {
      throw new Error(`Config file not found: ${configPath}`);
    }
  } else {
    let dir = path.resolve(startDir);
    while (true) {
      const candidate = path.join(dir, '.rowguard.json');
      if (fs.existsSync(candidate)) {
        configPath = candidate;
        break;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  if (!configPath) {
    return { ...DEFAULT_CONFIG, ignoreDirs: [...DEFAULT_CONFIG.ignoreDirs], ignoreRules: [], severityOverrides: {} };
  }

  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Partial<RowguardConfig>;
  return mergeConfig(raw);
}

/**
 * Merges user partial config overrides onto DEFAULT_CONFIG with validation.
 */
export function mergeConfig(overrides: Partial<RowguardConfig>): RowguardConfig {
  return {
    maxDropRatePct:
      typeof overrides.maxDropRatePct === 'number' ? overrides.maxDropRatePct : DEFAULT_CONFIG.maxDropRatePct,
    maxUnaccountedDrops:
      typeof overrides.maxUnaccountedDrops === 'number'
        ? overrides.maxUnaccountedDrops
        : DEFAULT_CONFIG.maxUnaccountedDrops,
    maxFieldNullSpikePct:
      typeof overrides.maxFieldNullSpikePct === 'number'
        ? overrides.maxFieldNullSpikePct
        : DEFAULT_CONFIG.maxFieldNullSpikePct,
    maxPlaceholderSpikeCount:
      typeof overrides.maxPlaceholderSpikeCount === 'number'
        ? overrides.maxPlaceholderSpikeCount
        : DEFAULT_CONFIG.maxPlaceholderSpikeCount,
    maxCohortSkewPct:
      typeof overrides.maxCohortSkewPct === 'number' ? overrides.maxCohortSkewPct : DEFAULT_CONFIG.maxCohortSkewPct,
    allowPhantomGain:
      typeof overrides.allowPhantomGain === 'boolean' ? overrides.allowPhantomGain : DEFAULT_CONFIG.allowPhantomGain,
    failOnScanWarnings:
      typeof overrides.failOnScanWarnings === 'boolean'
        ? overrides.failOnScanWarnings
        : DEFAULT_CONFIG.failOnScanWarnings,
    ignoreDirs: Array.isArray(overrides.ignoreDirs)
      ? [...new Set([...DEFAULT_CONFIG.ignoreDirs, ...overrides.ignoreDirs.map(String)])]
      : [...DEFAULT_CONFIG.ignoreDirs],
    ignoreRules: Array.isArray(overrides.ignoreRules) ? (overrides.ignoreRules as RuleId[]) : [],
    severityOverrides:
      overrides.severityOverrides && typeof overrides.severityOverrides === 'object'
        ? { ...(overrides.severityOverrides as Partial<Record<RuleId, Severity>>) }
        : {},
  };
}

/**
 * Writes a starter `.rowguard.json` configuration file into `targetDir`.
 */
export function initConfigFile(targetDir: string, overwrite = false): { configPath: string; created: boolean } {
  const resolvedDir = path.resolve(targetDir);
  const configPath = path.join(resolvedDir, '.rowguard.json');
  if (fs.existsSync(configPath) && !overwrite) {
    return { configPath, created: false };
  }

  const starter: RowguardConfig = {
    maxDropRatePct: 0,
    maxUnaccountedDrops: 0,
    maxFieldNullSpikePct: 5,
    maxPlaceholderSpikeCount: 2,
    maxCohortSkewPct: 10,
    allowPhantomGain: false,
    failOnScanWarnings: false,
    ignoreDirs: [...DEFAULT_CONFIG.ignoreDirs],
    ignoreRules: [],
    severityOverrides: {},
  };

  fs.mkdirSync(resolvedDir, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(starter, null, 2) + '\n', 'utf8');
  return { configPath, created: true };
}
