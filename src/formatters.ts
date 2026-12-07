import path from 'node:path';
import { RULE_CATALOG } from './config.js';
import type {
  CheckReport,
  CodeFinding,
  ConservationReport,
  DriftTestReport,
  OutputFormat,
  ScanReport,
} from './types.js';

const SARIF_SCHEMA =
  'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json';

function toUri(filePath: string): string {
  const rel = path.relative(process.cwd(), filePath);
  const chosen = rel && !rel.startsWith('..') ? rel : filePath;
  return chosen.replace(/\\/g, '/');
}

function sarifEnvelope(
  rules: Array<{ id: string; name: string; shortDescription: { text: string }; help?: { text: string } }>,
  results: Array<Record<string, unknown>>
): string {
  return JSON.stringify(
    {
      $schema: SARIF_SCHEMA,
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'rowguard',
              version: '0.1.0',
              informationUri: 'https://github.com/md1qamar/rowguard',
              rules,
            },
          },
          results,
        },
      ],
    },
    null,
    2
  );
}

function sarifLevel(sev: string): 'error' | 'warning' | 'note' {
  if (sev === 'error') return 'error';
  if (sev === 'warning') return 'warning';
  return 'note';
}

function scanFindingsToSarifResults(findings: CodeFinding[]): Array<Record<string, unknown>> {
  return findings.map((f) => ({
    ruleId: f.ruleId,
    level: sarifLevel(f.severity),
    message: { text: `${f.message} Remediation: ${f.remediation}` },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: toUri(f.file) },
          region: {
            startLine: Math.max(1, f.line),
            startColumn: Math.max(1, f.column),
          },
        },
      },
    ],
  }));
}

function conservationViolationsToSarifResults(report: ConservationReport): Array<Record<string, unknown>> {
  return report.violations.map((v) => ({
    ruleId: v.code,
    level: sarifLevel(v.severity),
    message: { text: v.message },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: toUri(report.outputPath || report.inputPath) },
          region: { startLine: 1, startColumn: 1 },
        },
      },
    ],
  }));
}

/**
 * Formats a static AST scan report in text, JSON, Markdown, or SARIF 2.1.0.
 */
export function formatScanReport(report: ScanReport, format: OutputFormat): string {
  if (format === 'json') return JSON.stringify(report, null, 2);

  if (format === 'sarif') {
    const rules = Object.values(RULE_CATALOG).map((r) => ({
      id: r.id,
      name: r.name,
      shortDescription: { text: r.summary },
      help: { text: r.remediation },
    }));
    return sarifEnvelope(rules, scanFindingsToSarifResults(report.findings));
  }

  if (format === 'markdown') {
    const badge = report.passed ? 'PASS' : 'FAIL';
    const lines = [
      `## rowguard scan — ${badge}`,
      '',
      `- **Target**: \`${report.targetPath}\``,
      `- **Files scanned**: ${report.scannedFiles}`,
      `- **Findings**: ${report.findings.length} (${report.countsBySeverity.error} error, ${report.countsBySeverity.warning} warning)`,
      '',
    ];
    if (report.findings.length > 0) {
      lines.push('| Rule | Severity | Location | Message |', '| --- | --- | --- | --- |');
      for (const f of report.findings) {
        lines.push(`| \`${f.ruleId}\` | ${f.severity} | \`${toUri(f.file)}:${f.line}\` | ${f.message} |`);
      }
    } else {
      lines.push('No silent data-loss patterns detected.');
    }
    return lines.join('\n');
  }

  const status = report.passed ? 'PASS' : 'FAIL';
  const lines = [
    `rowguard scan [${status}] — ${report.scannedFiles} file(s) scanned, ${report.findings.length} finding(s) (${report.countsBySeverity.error} error, ${report.countsBySeverity.warning} warning)`,
  ];
  for (const f of report.findings) {
    lines.push(
      `  ${f.severity.toUpperCase().padEnd(7)} ${f.ruleId} (${f.ruleName}) ${toUri(f.file)}:${f.line}:${f.column}`
    );
    lines.push(`          ${f.message}`);
    if (f.snippet) lines.push(`          > ${f.snippet}`);
  }
  return lines.join('\n');
}

/**
 * Formats a dataset conservation report in text, JSON, Markdown, or SARIF 2.1.0.
 */
export function formatConservationReport(report: ConservationReport, format: OutputFormat): string {
  if (format === 'json') return JSON.stringify(report, null, 2);

  if (format === 'sarif') {
    const ruleIds = [...new Set(report.violations.map((v) => v.code))];
    const rules = ruleIds.map((id) => ({
      id,
      name: id.toLowerCase(),
      shortDescription: { text: `Conservation invariant violation: ${id}` },
    }));
    return sarifEnvelope(rules, conservationViolationsToSarifResults(report));
  }

  if (format === 'markdown') {
    const badge = report.passed ? 'PASS' : 'FAIL';
    const lines = [
      `## rowguard compare — ${badge}`,
      '',
      '| Metric | Value |',
      '| --- | --- |',
      `| Input Records (${report.inputFormat}) | ${report.inputCount} |`,
      `| Output Records (${report.outputFormat}) | ${report.outputCount} |`,
      `| Dead-Letter Records | ${report.deadLetterCount} |`,
      `| Unaccounted Drops | ${report.unaccountedDropCount} (${report.dropRatePct}%) |`,
      `| Key Field | ${report.keyField ?? '(positional)'} |`,
      '',
    ];
    if (report.violations.length > 0) {
      lines.push('### Violations', '');
      for (const v of report.violations) {
        lines.push(`- **${v.code}** (${v.severity}): ${v.message}`);
      }
      lines.push('');
    }
    if (report.cohortSkew.length > 0) {
      lines.push('### Cohort Breakdown', '', '| Cohort | Input | Output | DLQ | Dropped | Drop % |', '| --- | --- | --- | --- | --- | --- |');
      for (const c of report.cohortSkew) {
        lines.push(`| ${c.groupField}=${c.cohortValue} | ${c.inputCount} | ${c.outputCount} | ${c.deadLetterCount} | ${c.unaccountedDropCount} | ${c.dropRatePct}% |`);
      }
    }
    return lines.join('\n');
  }

  const status = report.passed ? 'PASS' : 'FAIL';
  const lines = [
    `rowguard compare [${status}]`,
    `  Input (${report.inputFormat}):  ${report.inputCount} records  [${report.inputSha256.slice(0, 12)}]`,
    `  Output (${report.outputFormat}): ${report.outputCount} records  [${report.outputSha256.slice(0, 12)}]`,
    `  Dead-letter:    ${report.deadLetterCount} records`,
    `  Unaccounted:    ${report.unaccountedDropCount} dropped (${report.dropRatePct}%) | accounted=${report.accountedRatePct}%`,
  ];
  if (report.keyField) {
    lines.push(`  Key field:      ${report.keyField}`);
  }
  if (report.missingKeys.length > 0) {
    const preview = report.missingKeys.slice(0, 10).join(', ');
    lines.push(
      `  Missing keys:   ${preview}${report.missingKeys.length > 10 ? ` (+${report.missingKeys.length - 10} more)` : ''}`
    );
  }
  if (report.cohortSkew.some((c) => c.unaccountedDropCount > 0)) {
    lines.push('  Cohort drop skew:');
    for (const c of report.cohortSkew) {
      lines.push(
        `    - ${c.groupField}="${c.cohortValue}": ${c.unaccountedDropCount}/${c.inputCount} dropped (${c.dropRatePct}%)`
      );
    }
  }
  const driftedFields = report.fieldDrift.filter((f) => f.nullSpikePct > 0 || f.placeholderSpikeCount > 0);
  if (driftedFields.length > 0) {
    lines.push('  Field fill-rate drift:');
    for (const f of driftedFields.slice(0, 8)) {
      lines.push(
        `    - ${f.field}: ${f.inputFillRatePct}% -> ${f.outputFillRatePct}% (null spike -${f.nullSpikePct}%, placeholders +${f.placeholderSpikeCount})`
      );
    }
  }
  if (report.violations.length > 0) {
    lines.push('  Violations:');
    for (const v of report.violations) {
      lines.push(`    - [${v.code}] ${v.message}`);
    }
  }
  return lines.join('\n');
}

/**
 * Formats a schema-drift chaos test report in text, JSON, Markdown, or SARIF 2.1.0.
 */
export function formatDriftTestReport(report: DriftTestReport, format: OutputFormat): string {
  if (format === 'json') return JSON.stringify(report, null, 2);

  if (format === 'sarif') {
    const rules = [
      {
        id: `DRIFT_${report.behavior}`,
        name: report.behavior.toLowerCase(),
        shortDescription: { text: 'Schema-drift pipeline conservation outcome' },
      },
    ];
    const results = report.passed
      ? []
      : [
          {
            ruleId: `DRIFT_${report.behavior}`,
            level: 'error',
            message: { text: report.reasons.join(' ') },
            locations: [{ physicalLocation: { artifactLocation: { uri: 'pipeline-drift-test' }, region: { startLine: 1, startColumn: 1 } } }],
          },
        ];
    return sarifEnvelope(rules, results);
  }

  if (format === 'markdown') {
    const badge = report.passed ? 'PASS' : 'FAIL';
    const lines = [
      `## rowguard drift-test — ${badge} (${report.behavior})`,
      '',
      `- **Format**: ${report.format} | **Seed**: ${report.seed} | **Key**: \`${report.keyField}\``,
      `- **Baseline**: ${report.baseline.outputCount}/${report.baseline.inputCount} conserved (exit ${report.baseline.exitCode})`,
      `- **Drifted**: exit=${report.drifted.exitCode}, output=${report.drifted.outputCount}, dlq=${report.drifted.deadLetterCount}, unaccounted=${report.drifted.unaccountedDropCount} (${report.drifted.dropRatePct}%)`,
      '',
      '| Mutation | Injected | Output | DLQ | Silent Drops | Drop % |',
      '| --- | --- | --- | --- | --- | --- |',
      ...report.mutationBreakdown.map(
        (m) =>
          `| \`${m.mutationKind}\` | ${m.injectedCount} | ${m.outputCount} | ${m.deadLetterCount} | ${m.unaccountedDropCount} | ${m.dropRatePct}% |`
      ),
    ];
    return lines.join('\n');
  }

  const status = report.passed ? 'PASS' : 'FAIL';
  const lines = [
    `rowguard drift-test [${status}] behavior=${report.behavior} format=${report.format} seed=${report.seed}`,
    `  Baseline: exit=${report.baseline.exitCode}, ${report.baseline.outputCount}/${report.baseline.inputCount} conserved`,
    `  Drifted:  exit=${report.drifted.exitCode}, injected=${report.drifted.injectedCount}, output=${report.drifted.outputCount}, dlq=${report.drifted.deadLetterCount}, unaccounted=${report.drifted.unaccountedDropCount} (${report.drifted.dropRatePct}%)`,
    '  Mutation breakdown:',
  ];
  for (const m of report.mutationBreakdown) {
    const lost = m.lostKeys.length > 0 ? ` lost=[${m.lostKeys.join(', ')}]` : '';
    lines.push(
      `    - ${m.mutationKind.padEnd(22)} injected=${m.injectedCount} out=${m.outputCount} dlq=${m.deadLetterCount} dropped=${m.unaccountedDropCount} (${m.dropRatePct}%)${lost}`
    );
  }
  for (const r of report.reasons) {
    lines.push(`  Verdict: ${r}`);
  }
  return lines.join('\n');
}

/**
 * Formats a unified `check` report (scan + optional conservation).
 */
export function formatCheckReport(report: CheckReport, format: OutputFormat): string {
  if (format === 'json') return JSON.stringify(report, null, 2);
  if (format === 'sarif') {
    const rules = Object.values(RULE_CATALOG).map((r) => ({
      id: r.id,
      name: r.name,
      shortDescription: { text: r.summary },
      help: { text: r.remediation },
    }));
    const results = [
      ...scanFindingsToSarifResults(report.scan.findings),
      ...(report.conservation ? conservationViolationsToSarifResults(report.conservation) : []),
    ];
    return sarifEnvelope(rules, results);
  }
  const parts = [formatScanReport(report.scan, format)];
  if (report.conservation) {
    parts.push('', formatConservationReport(report.conservation, format));
  }
  return parts.join('\n');
}
