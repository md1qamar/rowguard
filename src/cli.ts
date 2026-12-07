#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanDirectory } from './ast-scanner.js';
import { RULE_CATALOG, initConfigFile, loadConfig, mergeConfig } from './config.js';
import { compareDatasets } from './conservation.js';
import { runDriftTest } from './drift-chaos.js';
import {
  formatCheckReport,
  formatConservationReport,
  formatDriftTestReport,
  formatScanReport,
} from './formatters.js';
import { parseDatasetPath } from './parsers.js';
import {
  createConservationReceipt,
  verifyConservationReceipt,
  writeConservationReceipt,
} from './receipt.js';
import type { CheckReport, DataFormat, OutputFormat } from './types.js';

const VERSION = '0.1.0';

function helpText(): string {
  return [
    `rowguard v${VERSION} — Zero-LLM silent data-loss & pipeline conservation gate`,
    '',
    'Usage:',
    '  rowguard scan [path] [options]',
    '  rowguard compare --input <path> --output <path> [options]',
    '  rowguard drift-test --input <sample> --cmd "<command with {input} {output} [{dlq}]>" [options]',
    '  rowguard check [--path .] [--input <path> --output <path>] [options]',
    '  rowguard verify-receipt <receipt.json>',
    '  rowguard init [dir]',
    '  rowguard rules',
    '',
    'Common Options:',
    '  --format <text|json|markdown|sarif>   Output format (default: text)',
    '  --config <path>                       Path to .rowguard.json',
    '  --strict                              Treat scan warnings as failures',
    '  --input <path>                        Input file or directory (XML/CSV/TSV/JSON/NDJSON)',
    '  --output <path>                       Output file or directory',
    '  --dlq <path>                          Dead-letter / quarantine file or directory',
    '  --key <field>                         Primary key field for row-level conservation diff',
    '  --group-by <field>                    Cohort field for stratified drop-skew checks',
    '  --record-tag <tag>                    XML element tag name representing one record',
    '  --max-drop <pct>                      Override max allowed unaccounted drop % (default: 0)',
    '  --receipt <out.json>                  Write tamper-evident SHA-256 conservation receipt',
    '  --cmd <template>                      Pipeline command template for drift-test',
    '  --seed <n>                            Deterministic PRNG seed for drift-test (default: 42)',
    '  --mutations <n>                       Number of drifted records to inject (default: 6)',
    '  -h, --help                            Show help',
    '  -v, --version                         Show version',
  ].join('\n');
}

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '-v' || arg === '--version') {
      flags.version = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (
          ['strict', 'force'].includes(key) ||
          next === undefined ||
          next.startsWith('-')
        ) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i++;
        }
      }
    } else {
      positionals.push(arg);
    }
  }

  const command = positionals[0] ?? 'help';
  return { command, positionals: positionals.slice(1), flags };
}

function asString(val: string | boolean | undefined): string | undefined {
  return typeof val === 'string' ? val : undefined;
}

function asFormat(val: string | boolean | undefined): OutputFormat {
  const s = typeof val === 'string' ? val.toLowerCase() : 'text';
  if (s === 'text' || s === 'json' || s === 'markdown' || s === 'sarif') return s;
  throw new Error(`Unsupported --format "${s}". Expected text, json, markdown, or sarif.`);
}

function asDataFormat(val: string | boolean | undefined): DataFormat | undefined {
  if (typeof val !== 'string') return undefined;
  const s = val.toLowerCase();
  if (s === 'csv' || s === 'tsv' || s === 'json' || s === 'ndjson' || s === 'xml') return s;
  if (s === 'jsonl') return 'ndjson';
  throw new Error(`Unsupported data format "${s}".`);
}

export function runCli(argv: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const parsed = parseArgv(argv);
    if (parsed.flags.version) {
      return { code: 0, stdout: VERSION, stderr: '' };
    }
    if (parsed.flags.help || parsed.command === 'help') {
      return { code: 0, stdout: helpText(), stderr: '' };
    }

    const format = asFormat(parsed.flags.format);
    const configPath = asString(parsed.flags.config);
    const strict = parsed.flags.strict === true;

    if (parsed.command === 'rules') {
      if (format === 'json') {
        return { code: 0, stdout: JSON.stringify(RULE_CATALOG, null, 2), stderr: '' };
      }
      const lines = Object.values(RULE_CATALOG).map(
        (r) => `${r.id} [${r.severity.toUpperCase()}] ${r.name}: ${r.summary}`
      );
      return { code: 0, stdout: lines.join('\n'), stderr: '' };
    }

    if (parsed.command === 'init') {
      const targetDir = parsed.positionals[0] ?? '.';
      const overwrite = parsed.flags.force === true;
      const res = initConfigFile(targetDir, overwrite);
      const out = res.created
        ? `Created ${res.configPath}`
        : `Config already exists at ${res.configPath} (pass --force to overwrite)`;
      return { code: 0, stdout: out, stderr: '' };
    }

    if (parsed.command === 'scan') {
      const targetPath = parsed.positionals[0] ?? asString(parsed.flags.path) ?? '.';
      const config = loadConfig(path.resolve(targetPath), configPath);
      const report = scanDirectory(targetPath, { config, strict });
      return {
        code: report.passed ? 0 : 1,
        stdout: formatScanReport(report, format),
        stderr: '',
      };
    }

    if (parsed.command === 'compare') {
      const inputPath = asString(parsed.flags.input) ?? parsed.positionals[0];
      const outputPath = asString(parsed.flags.output) ?? parsed.positionals[1];
      if (!inputPath || !outputPath) {
        return {
          code: 2,
          stdout: '',
          stderr: 'Usage: rowguard compare --input <path> --output <path> [--dlq <path>]',
        };
      }

      const baseConfig = loadConfig(path.dirname(path.resolve(inputPath)), configPath);
      const maxDropStr = asString(parsed.flags['max-drop']);
      const config =
        maxDropStr !== undefined
          ? mergeConfig({ ...baseConfig, maxDropRatePct: Number(maxDropStr), maxUnaccountedDrops: Number.MAX_SAFE_INTEGER })
          : baseConfig;

      const recordTag = asString(parsed.flags['record-tag']);
      const inputFormat = asDataFormat(parsed.flags['input-format']);
      const outputFormat = asDataFormat(parsed.flags['output-format']);
      const dlqPath = asString(parsed.flags.dlq);

      const inputData = parseDatasetPath(inputPath, { format: inputFormat, recordTag });
      const outputData = parseDatasetPath(outputPath, { format: outputFormat, recordTag });
      const dlqData = dlqPath ? parseDatasetPath(dlqPath, { recordTag }) : undefined;

      const report = compareDatasets(inputData, outputData, dlqData, {
        keyField: asString(parsed.flags.key),
        groupField: asString(parsed.flags['group-by']),
        config,
      });

      const receiptOut = asString(parsed.flags.receipt);
      if (receiptOut) {
        const receipt = createConservationReceipt(report);
        writeConservationReceipt(receipt, receiptOut);
      }

      return {
        code: report.passed ? 0 : 1,
        stdout: formatConservationReport(report, format),
        stderr: '',
      };
    }

    if (parsed.command === 'drift-test') {
      const samplePath = asString(parsed.flags.input) ?? parsed.positionals[0];
      const cmdTemplate = asString(parsed.flags.cmd);
      if (!samplePath || !cmdTemplate) {
        return {
          code: 2,
          stdout: '',
          stderr: 'Usage: rowguard drift-test --input <sample> --cmd "<command with {input} {output} [{dlq}]>"',
        };
      }

      const config = loadConfig(path.dirname(path.resolve(samplePath)), configPath);
      const seed = asString(parsed.flags.seed) ? Number(asString(parsed.flags.seed)) : 42;
      const mutations = asString(parsed.flags.mutations) ? Number(asString(parsed.flags.mutations)) : 6;
      if (!Number.isFinite(seed) || !Number.isFinite(mutations) || mutations < 1) {
        return { code: 2, stdout: '', stderr: '--seed must be a number and --mutations must be >= 1.' };
      }

      const report = runDriftTest({
        samplePath,
        command: cmdTemplate,
        seed,
        mutations,
        keyField: asString(parsed.flags.key),
        recordTag: asString(parsed.flags['record-tag']),
        config,
      });

      return {
        code: report.passed ? 0 : 1,
        stdout: formatDriftTestReport(report, format),
        stderr: '',
      };
    }

    if (parsed.command === 'check') {
      const targetPath = asString(parsed.flags.path) ?? parsed.positionals[0] ?? '.';
      const config = loadConfig(path.resolve(targetPath), configPath);
      const scan = scanDirectory(targetPath, { config, strict });

      const inputPath = asString(parsed.flags.input);
      const outputPath = asString(parsed.flags.output);
      let conservation;
      let receipt;

      if (inputPath || outputPath) {
        if (!inputPath || !outputPath) {
          return {
            code: 2,
            stdout: '',
            stderr: 'Both --input and --output are required together in `rowguard check`.',
          };
        }
        const recordTag = asString(parsed.flags['record-tag']);
        const dlqPath = asString(parsed.flags.dlq);
        const inputData = parseDatasetPath(inputPath, { recordTag });
        const outputData = parseDatasetPath(outputPath, { recordTag });
        const dlqData = dlqPath ? parseDatasetPath(dlqPath, { recordTag }) : undefined;
        conservation = compareDatasets(inputData, outputData, dlqData, {
          keyField: asString(parsed.flags.key),
          groupField: asString(parsed.flags['group-by']),
          config,
        });

        const receiptOut = asString(parsed.flags.receipt);
        if (receiptOut) {
          receipt = createConservationReceipt(conservation);
          writeConservationReceipt(receipt, receiptOut);
        }
      }

      const report: CheckReport = {
        passed: scan.passed && (conservation ? conservation.passed : true),
        scan,
        ...(conservation ? { conservation } : {}),
        ...(receipt ? { receipt } : {}),
      };

      return {
        code: report.passed ? 0 : 1,
        stdout: formatCheckReport(report, format),
        stderr: '',
      };
    }

    if (parsed.command === 'verify-receipt') {
      const receiptPath = parsed.positionals[0] ?? asString(parsed.flags.receipt);
      if (!receiptPath) {
        return { code: 2, stdout: '', stderr: 'Usage: rowguard verify-receipt <receipt.json>' };
      }
      const res = verifyConservationReceipt(receiptPath);
      const out =
        format === 'json'
          ? JSON.stringify(res, null, 2)
          : `rowguard verify-receipt [${res.valid ? 'VALID' : 'INVALID'}] ${res.receiptPath}` +
            (res.reasons.length > 0 ? '\n  - ' + res.reasons.join('\n  - ') : '');
      return { code: res.valid ? 0 : 1, stdout: out, stderr: '' };
    }

    return {
      code: 2,
      stdout: '',
      stderr: `Unknown command "${parsed.command}". Run \`rowguard --help\` for usage.`,
    };
  } catch (err) {
    return {
      code: 2,
      stdout: '',
      stderr: `rowguard error: ${(err as Error).message}`,
    };
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const result = runCli(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout + '\n');
  if (result.stderr) process.stderr.write(result.stderr + '\n');
  process.exit(result.code);
}
