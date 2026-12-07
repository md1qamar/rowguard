import fs from 'node:fs';
import path from 'node:path';
import { parseDatasetPath, sha256Hex } from './parsers.js';
import type { ConservationReceipt, ConservationReport, ReceiptVerificationResult } from './types.js';

function computeReceiptDigest(payload: Omit<ConservationReceipt, 'digestSha256'>): string {
  const canonical = JSON.stringify({
    schemaVersion: payload.schemaVersion,
    tool: payload.tool,
    generatedAt: payload.generatedAt,
    passed: payload.passed,
    inputPath: payload.inputPath,
    outputPath: payload.outputPath,
    deadLetterPath: payload.deadLetterPath ?? null,
    inputSha256: payload.inputSha256,
    outputSha256: payload.outputSha256,
    deadLetterSha256: payload.deadLetterSha256 ?? null,
    inputCount: payload.inputCount,
    outputCount: payload.outputCount,
    deadLetterCount: payload.deadLetterCount,
    unaccountedDropCount: payload.unaccountedDropCount,
    dropRatePct: payload.dropRatePct,
    violations: payload.violations,
  });
  return sha256Hex(canonical);
}

/**
 * Generates a tamper-evident SHA-256 Conservation Receipt from a ConservationReport.
 */
export function createConservationReceipt(report: ConservationReport): ConservationReceipt {
  const base: Omit<ConservationReceipt, 'digestSha256'> = {
    schemaVersion: '1.0.0',
    tool: 'rowguard',
    generatedAt: new Date().toISOString(),
    passed: report.passed,
    inputPath: report.inputPath,
    outputPath: report.outputPath,
    ...(report.deadLetterPath ? { deadLetterPath: report.deadLetterPath } : {}),
    inputSha256: report.inputSha256,
    outputSha256: report.outputSha256,
    ...(report.deadLetterSha256 ? { deadLetterSha256: report.deadLetterSha256 } : {}),
    inputCount: report.inputCount,
    outputCount: report.outputCount,
    deadLetterCount: report.deadLetterCount,
    unaccountedDropCount: report.unaccountedDropCount,
    dropRatePct: report.dropRatePct,
    violations: report.violations,
  };

  return {
    ...base,
    digestSha256: computeReceiptDigest(base),
  };
}

/**
 * Writes a ConservationReceipt to disk as formatted JSON.
 */
export function writeConservationReceipt(receipt: ConservationReceipt, outPath: string): string {
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
  return resolved;
}

/**
 * Verifies a receipt's cryptographic digest and compares current disk hashes against recorded hashes.
 */
export function verifyConservationReceipt(receiptPath: string): ReceiptVerificationResult {
  const resolved = path.resolve(receiptPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Receipt file not found: ${resolved}`);
  }

  const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8')) as ConservationReceipt;
  const reasons: string[] = [];

  const expectedDigest = computeReceiptDigest(parsed);
  const digestMatches = parsed.digestSha256 === expectedDigest;
  if (!digestMatches) {
    reasons.push('Receipt digestSha256 mismatch (receipt payload has been modified).');
  }

  let inputMatches: boolean | null = null;
  if (fs.existsSync(parsed.inputPath)) {
    const actual = parseDatasetPath(parsed.inputPath).sha256;
    inputMatches = actual === parsed.inputSha256;
    if (!inputMatches) {
      reasons.push(`Input file changed since receipt was issued: ${parsed.inputPath}`);
    }
  } else {
    inputMatches = false;
    reasons.push(`Recorded input path missing on disk: ${parsed.inputPath}`);
  }

  let outputMatches: boolean | null = null;
  if (fs.existsSync(parsed.outputPath)) {
    const actual = parseDatasetPath(parsed.outputPath).sha256;
    outputMatches = actual === parsed.outputSha256;
    if (!outputMatches) {
      reasons.push(`Output file changed since receipt was issued: ${parsed.outputPath}`);
    }
  } else {
    outputMatches = false;
    reasons.push(`Recorded output path missing on disk: ${parsed.outputPath}`);
  }

  let deadLetterMatches: boolean | null = null;
  if (parsed.deadLetterPath) {
    if (fs.existsSync(parsed.deadLetterPath)) {
      const actual = parseDatasetPath(parsed.deadLetterPath).sha256;
      deadLetterMatches = actual === parsed.deadLetterSha256;
      if (!deadLetterMatches) {
        reasons.push(`Dead-letter file changed since receipt was issued: ${parsed.deadLetterPath}`);
      }
    } else {
      deadLetterMatches = false;
      reasons.push(`Recorded dead-letter path missing on disk: ${parsed.deadLetterPath}`);
    }
  }

  if (!parsed.passed) {
    reasons.push('Receipt itself records a failed conservation gate (`passed: false`).');
  }

  const valid =
    digestMatches &&
    parsed.passed &&
    inputMatches === true &&
    outputMatches === true &&
    (deadLetterMatches === null || deadLetterMatches === true);

  return {
    valid,
    receiptPath: resolved,
    digestMatches,
    filesVerified: {
      inputMatches,
      outputMatches,
      deadLetterMatches,
    },
    reasons,
  };
}
