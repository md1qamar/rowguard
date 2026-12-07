import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { DEFAULT_CONFIG, RULE_CATALOG } from './config.js';
import type { CodeFinding, RowguardConfig, RuleId, ScanReport, Severity } from './types.js';

const TS_JS_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const PY_EXTS = new Set(['.py']);
const SQL_EXTS = new Set(['.sql']);

const ACCOUNTED_ERROR_SINK_REGEX =
  /(dlq|dead[_-]?letter|quarantine|reject|errors?\.(?:push|append|add)|failed|badRows|invalidRows|skipped|emitError|recordError)/i;

const PIPELINE_FN_REGEX =
  /(parse|transform|ingest|process|convert|import|extract|normalize|mapRecord|handleRow|loadRows|readXml|readCsv)/i;

const TEST_FILE_REGEX = /(^|[\\/])(test|tests|__tests__)([\\/]|$)|\.(test|spec)\.[cm]?[jt]sx?$|(^|[\\/])(test_.*\.py|.*_test\.py)$/i;

export interface ScanOptions {
  config?: RowguardConfig;
  strict?: boolean;
}

function isTestFilePath(filePath: string): boolean {
  return TEST_FILE_REGEX.test(filePath);
}

function hasIgnoreComment(lines: string[], lineOneBased: number, ruleId: RuleId): boolean {
  const checkIndices = [lineOneBased - 1, lineOneBased - 2];
  for (const idx of checkIndices) {
    if (idx < 0 || idx >= lines.length) continue;
    const text = lines[idx];
    const match = text.match(/rowguard-ignore(?:\s+([A-Z0-9,\s]+))?/i);
    if (!match) continue;
    const specific = match[1]?.trim();
    if (!specific) return true;
    const rules = specific.split(/[\s,]+/).map((s) => s.trim().toUpperCase());
    if (rules.includes(ruleId)) return true;
  }
  return false;
}

function makeFinding(
  ruleId: RuleId,
  file: string,
  line: number,
  column: number,
  language: CodeFinding['language'],
  message: string,
  lines: string[],
  config: RowguardConfig
): CodeFinding {
  const def = RULE_CATALOG[ruleId];
  const severity = config.severityOverrides[ruleId] ?? def.severity;
  const snippet = (lines[line - 1] ?? '').trim().slice(0, 140);
  return {
    ruleId,
    ruleName: def.name,
    severity,
    file,
    line,
    column,
    language,
    message,
    snippet,
    remediation: def.remediation,
  };
}

function nodeContainsThrow(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isThrowStatement(n)) {
      found = true;
      return;
    }
    if (ts.isFunctionLike(n)) return;
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function nodeAccountsForFailure(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  if (nodeContainsThrow(node)) return true;
  const text = node.getText(sourceFile);
  if (ACCOUNTED_ERROR_SINK_REGEX.test(text)) return true;

  // Check for counter increment like `failed++`, `errorCount += 1`, `dropCount++`
  let hasCounterIncrement = false;
  const visit = (n: ts.Node) => {
    if (hasCounterIncrement) return;
    if (ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) {
      const opText = n.operand.getText(sourceFile);
      if (/(err|fail|drop|skip|reject|dlq|invalid|bad|miss)/i.test(opText)) {
        hasCounterIncrement = true;
        return;
      }
    }
    if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken || n.operatorToken.kind === ts.SyntaxKind.EqualsToken)
    ) {
      const leftText = n.left.getText(sourceFile);
      if (/(err|fail|drop|skip|reject|dlq|invalid|bad|miss)/i.test(leftText)) {
        hasCounterIncrement = true;
        return;
      }
    }
    if (!ts.isFunctionLike(n)) {
      ts.forEachChild(n, visit);
    }
  };
  visit(node);
  return hasCounterIncrement;
}

function isNullOrEmptyReturnValue(expr: ts.Expression | undefined): boolean {
  if (!expr) return true;
  if (expr.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isIdentifier(expr) && expr.text === 'undefined') return true;
  if (ts.isArrayLiteralExpression(expr) && expr.elements.length === 0) return true;
  if (ts.isObjectLiteralExpression(expr) && expr.properties.length === 0) return true;
  if (ts.isNumericLiteral(expr) && expr.text === '0') return true;
  if (ts.isStringLiteral(expr) && expr.text === '') return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return true;
  if (ts.isParenthesizedExpression(expr)) return isNullOrEmptyReturnValue(expr.expression);
  return false;
}

function blockEndsInSkipOrNullReturn(block: ts.Block): boolean {
  let hasSkip = false;
  const visit = (n: ts.Node) => {
    if (hasSkip) return;
    if (ts.isContinueStatement(n)) {
      hasSkip = true;
      return;
    }
    if (ts.isReturnStatement(n) && isNullOrEmptyReturnValue(n.expression)) {
      hasSkip = true;
      return;
    }
    if (!ts.isFunctionLike(n)) {
      ts.forEachChild(n, visit);
    }
  };
  visit(block);
  return hasSkip || block.statements.length === 0;
}

function isInsideLoopOrIterator(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isForStatement(cur) ||
      ts.isForOfStatement(cur) ||
      ts.isForInStatement(cur) ||
      ts.isWhileStatement(cur) ||
      ts.isDoStatement(cur)
    ) {
      return true;
    }
    if (isFunctionWithBody(cur)) {
      if (
        cur.parent &&
        ts.isCallExpression(cur.parent) &&
        ts.isPropertyAccessExpression(cur.parent.expression)
      ) {
        const methodName = cur.parent.expression.name.text;
        if (['map', 'forEach', 'flatMap', 'reduce', 'filter'].includes(methodName)) {
          return true;
        }
      }
      const fnName = getEnclosingFunctionName(cur);
      if (fnName && PIPELINE_FN_REGEX.test(fnName)) {
        return true;
      }
      return false;
    }
    cur = cur.parent;
  }
  return false;
}

function isFunctionWithBody(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

function getEnclosingFunctionName(fn: ts.FunctionLikeDeclaration): string | undefined {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  if (fn.parent && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
    return fn.parent.name.text;
  }
  if (fn.parent && ts.isPropertyAssignment(fn.parent) && ts.isIdentifier(fn.parent.name)) {
    return fn.parent.name.text;
  }
  return undefined;
}

function callbackContainsTryCatchOrNullReturn(fnNode: ts.Node, sourceFile: ts.SourceFile): boolean {
  if (!ts.isArrowFunction(fnNode) && !ts.isFunctionExpression(fnNode)) return false;
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isTryStatement(n) && n.catchClause && !nodeAccountsForFailure(n.catchClause.block, sourceFile)) {
      if (blockEndsInSkipOrNullReturn(n.catchClause.block)) {
        found = true;
        return;
      }
    }
    if (ts.isReturnStatement(n) && isNullOrEmptyReturnValue(n.expression)) {
      found = true;
      return;
    }
    if (n !== fnNode && ts.isFunctionLike(n)) return;
    ts.forEachChild(n, visit);
  };
  visit(fnNode.body);
  return found;
}

function isNullFilterPredicate(fnNode: ts.Node, sourceFile: ts.SourceFile): boolean {
  if (ts.isIdentifier(fnNode) && fnNode.text === 'Boolean') return true;
  const text = fnNode.getText(sourceFile).replace(/\s+/g, '');
  if (/=>[A-Za-z_$][\w$]*!==?(?:null|undefined)/.test(text)) return true;
  if (/=>Boolean\([A-Za-z_$][\w$]*\)/.test(text)) return true;
  if (/=>!![A-Za-z_$][\w$]*/.test(text)) return true;
  return false;
}

function isSimpleNullBody(fn: ts.ArrowFunction | ts.FunctionExpression): boolean {
  if (!ts.isBlock(fn.body)) {
    return isNullOrEmptyReturnValue(fn.body);
  }
  if (fn.body.statements.length === 0) return true;
  if (fn.body.statements.length === 1 && ts.isReturnStatement(fn.body.statements[0])) {
    return isNullOrEmptyReturnValue(fn.body.statements[0].expression);
  }
  return false;
}

function scanTypeScriptFile(
  filePath: string,
  content: string,
  config: RowguardConfig
): CodeFinding[] {
  const findings: CodeFinding[] = [];
  const lines = content.split(/\r?\n/);
  const ext = path.extname(filePath).toLowerCase();
  const language: CodeFinding['language'] = ext === '.ts' || ext === '.tsx' ? 'typescript' : 'javascript';
  const scriptKind =
    ext === '.tsx'
      ? ts.ScriptKind.TSX
      : ext === '.jsx'
        ? ts.ScriptKind.JSX
        : ext === '.ts'
          ? ts.ScriptKind.TS
          : ts.ScriptKind.JS;

  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const isTest = isTestFilePath(filePath);
  const nullableMapVars = new Set<string>();

  const emit = (ruleId: RuleId, node: ts.Node, message: string) => {
    if (config.ignoreRules.includes(ruleId)) return;
    const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    const line = pos.line + 1;
    const col = pos.character + 1;
    if (hasIgnoreComment(lines, line, ruleId)) return;
    findings.push(makeFinding(ruleId, filePath, line, col, language, message, lines, config));
  };

  // Pre-collect variable declarations initialized via nullable `.map(...)`
  const collectMapVars = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      ts.isPropertyAccessExpression(node.initializer.expression) &&
      node.initializer.expression.name.text === 'map' &&
      node.initializer.arguments[0] &&
      callbackContainsTryCatchOrNullReturn(node.initializer.arguments[0], sourceFile)
    ) {
      nullableMapVars.add(node.name.text);
    }
    ts.forEachChild(node, collectMapVars);
  };
  collectMapVars(sourceFile);

  const visit = (node: ts.Node) => {
    if (!isTest) {
      // SD001: Loop or pipeline mapper try/catch skipping records without DLQ or rethrow
      if (ts.isTryStatement(node) && node.catchClause) {
        const catchBlock = node.catchClause.block;
        const accounted = nodeAccountsForFailure(catchBlock, sourceFile);
        if (!accounted && isInsideLoopOrIterator(node) && blockEndsInSkipOrNullReturn(catchBlock)) {
          emit(
            'SD001',
            node.catchClause,
            'Catch block inside record loop/mapper skips or returns null without rethrowing or writing to a dead-letter sink.'
          );
        }

        // SD004: Try/catch swallowing JSON.parse / numeric / XML parse into default fallback
        if (!accounted) {
          const tryText = node.tryBlock.getText(sourceFile);
          if (/\b(JSON\.parse|parseInt|parseFloat|Number|BigInt|parseXml|fromXml)\b/.test(tryText)) {
            if (blockEndsInSkipOrNullReturn(catchBlock) && !isInsideLoopOrIterator(node)) {
              emit(
                'SD004',
                node.catchClause,
                'Parser call inside try/catch coerces parse failure to empty/default value without error accounting.'
              );
            }
          }
        }
      }

      // SD002: .map(...try/catch/null...).filter(Boolean) or .flatMap(...catch return []...)
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const receiver = node.expression.expression;

        if (method === 'filter' && node.arguments[0] && isNullFilterPredicate(node.arguments[0], sourceFile)) {
          if (
            ts.isCallExpression(receiver) &&
            ts.isPropertyAccessExpression(receiver.expression) &&
            receiver.expression.name.text === 'map' &&
            receiver.arguments[0] &&
            callbackContainsTryCatchOrNullReturn(receiver.arguments[0], sourceFile)
          ) {
            emit(
              'SD002',
              node.expression.name,
              'Nullable `.map()` chained into `.filter(Boolean)` silently strips unparseable rows.'
            );
          } else if (ts.isIdentifier(receiver) && nullableMapVars.has(receiver.text)) {
            emit(
              'SD002',
              node.expression.name,
              `Filter on nullable mapped array "${receiver.text}" silently strips unparseable rows.`
            );
          }
        }

        if (method === 'flatMap' && node.arguments[0]) {
          const cb = node.arguments[0];
          if ((ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && ts.isBlock(cb.body)) {
            const cbText = cb.body.getText(sourceFile);
            if (/\bcatch\b/.test(cbText) && /return\s*\[\s*\]/.test(cbText) && !nodeAccountsForFailure(cb.body, sourceFile)) {
              emit(
                'SD002',
                node.expression.name,
                '`.flatMap()` catch returns `[]`, silently dropping failing records.'
              );
            }
          }
        }

        // SD003: Swallowed promise rejection `.catch(() => null | [] | {})`
        if (method === 'catch' && node.arguments[0]) {
          const handler = node.arguments[0];
          if (
            (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) &&
            isSimpleNullBody(handler) &&
            !nodeAccountsForFailure(handler, sourceFile)
          ) {
            emit(
              'SD003',
              node.expression.name,
              'Promise rejection handler silently returns empty/null value without DLQ or error tracking.'
            );
          }
        }
      }

      // SD004: `parseInt(...) || 0` or `parseFloat(...) || 0` in pipeline files
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
      ) {
        const leftText = node.left.getText(sourceFile);
        if (
          /^(parseInt|parseFloat|Number)\s*\(/.test(leftText) &&
          isNullOrEmptyReturnValue(node.right)
        ) {
          emit(
            'SD004',
            node,
            `Numeric parse fallback \`${leftText} ${node.operatorToken.getText(sourceFile)} ${node.right.getText(sourceFile)}\` hides malformed input as zero/empty.`
          );
        }
      }

      // SD005: Silent dead-branch early return inside parser/ingest function
      if (isFunctionWithBody(node) && node.body && ts.isBlock(node.body)) {
        const fnName = getEnclosingFunctionName(node);
        if (fnName && PIPELINE_FN_REGEX.test(fnName)) {
          for (const stmt of node.body.statements) {
            if (ts.isIfStatement(stmt) && !stmt.elseStatement) {
              const thenBlock = ts.isBlock(stmt.thenStatement) ? stmt.thenStatement : undefined;
              const isBareReturn =
                ts.isReturnStatement(stmt.thenStatement) && isNullOrEmptyReturnValue(stmt.thenStatement.expression);
              const isBlockBareReturn =
                thenBlock &&
                thenBlock.statements.length === 1 &&
                ts.isReturnStatement(thenBlock.statements[0]) &&
                isNullOrEmptyReturnValue(thenBlock.statements[0].expression);

              if (
                (isBareReturn || isBlockBareReturn) &&
                !nodeAccountsForFailure(stmt.thenStatement, sourceFile)
              ) {
                emit(
                  'SD005',
                  stmt,
                  `Silent early return inside pipeline function "${fnName}" drops record without error or DLQ emission.`
                );
              }
            }
          }
        }
      }

      // SD007: Unbounded skip options in parser configs
      if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
        const key = node.name.text;
        const valText = node.initializer.getText(sourceFile).replace(/['"]/g, '').trim().toLowerCase();
        if (
          (/^(ignoreErrors|skipLinesWithError|skipRecordsWithError|skip_records_with_error|relax_column_count|silentErrors|dropInvalid)$/i.test(
            key
          ) &&
            valText === 'true') ||
          (/^(onBadLines|on_bad_lines)$/i.test(key) && valText === 'skip')
        ) {
          emit(
            'SD007',
            node,
            `Parser option \`${key}: ${node.initializer.getText(sourceFile)}\` silently discards malformed records.`
          );
        }
      }
    } else {
      // SD006: Weak pipeline test assertions in test files
      if (ts.isCallExpression(node)) {
        const fnExprText = node.expression.getText(sourceFile);
        if (/^(?:it|test)$/.test(fnExprText) && node.arguments.length >= 2) {
          const titleText = node.arguments[0].getText(sourceFile);
          const bodyNode = node.arguments[1];
          const looksLikePipelineTest =
            /\b(pipeline|ingest|parse|parser|etl|xml|csv|ndjson|import|transform|rows?|records?|schema)\b/i.test(
              path.basename(filePath) + ' ' + titleText
            );
          if (looksLikePipelineTest) {
            let hasWeakLengthCheck = false;
            let hasConservationCheck = false;
            const inspectBody = (n: ts.Node) => {
              if (
                ts.isStringLiteral(n) ||
                ts.isNoSubstitutionTemplateLiteral(n) ||
                ts.isTemplateExpression(n)
              ) {
                return;
              }
              if (
                ts.isBinaryExpression(n) &&
                n.operatorToken.kind === ts.SyntaxKind.GreaterThanToken &&
                ts.isPropertyAccessExpression(n.left) &&
                n.left.name.text === 'length' &&
                ts.isNumericLiteral(n.right) &&
                n.right.text === '0'
              ) {
                hasWeakLengthCheck = true;
              }
              if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
                const m = n.expression.name.text;
                if (
                  (m === 'toBeGreaterThan' && n.arguments[0] && ts.isNumericLiteral(n.arguments[0]) && n.arguments[0].text === '0') ||
                  m === 'toBeTruthy' ||
                  m === 'toBeDefined'
                ) {
                  hasWeakLengthCheck = true;
                }
                if (/^(toHaveLength|toBe|toEqual|equal|strictEqual|deepStrictEqual)$/.test(m)) {
                  hasConservationCheck = true;
                }
              }
              if (
                ts.isBinaryExpression(n) &&
                (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
                  n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)
              ) {
                hasConservationCheck = true;
              }
              if (
                ts.isIdentifier(n) &&
                /^(dlq|deadLetter|dropRate|unaccounted|unaccountedDropCount|passed)$/i.test(n.text)
              ) {
                hasConservationCheck = true;
              }
              ts.forEachChild(n, inspectBody);
            };
            inspectBody(bodyNode);

            if (hasWeakLengthCheck && !hasConservationCheck) {
              emit(
                'SD006',
                node.arguments[0],
                'Pipeline test only checks `length > 0` / truthiness without asserting input-to-output row conservation.'
              );
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return findings;
}

function scanPythonFile(
  filePath: string,
  content: string,
  config: RowguardConfig
): CodeFinding[] {
  const findings: CodeFinding[] = [];
  const lines = content.split(/\r?\n/);
  const isTest = isTestFilePath(filePath);

  const emit = (ruleId: RuleId, line: number, message: string) => {
    if (config.ignoreRules.includes(ruleId)) return;
    if (hasIgnoreComment(lines, line, ruleId)) return;
    findings.push(makeFinding(ruleId, filePath, line, 1, 'python', message, lines, config));
  };

  if (isTest) {
    const looksLikePipeline = /(pipeline|ingest|parse|etl|xml|csv|ndjson|import|transform|row|record)/i.test(
      filePath + '\n' + content.slice(0, 800)
    );
    if (looksLikePipeline) {
      let hasWeak = -1;
      let hasConservation = false;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/assert\s+len\([^)]+\)\s*>\s*0/.test(line) && hasWeak === -1) {
          hasWeak = i + 1;
        }
        if (/assert\s+len\([^)]+\)\s*==|dlq|dead_letter|assertEqual\(len/.test(line)) {
          hasConservation = true;
        }
      }
      if (hasWeak > 0 && !hasConservation) {
        emit(
          'SD006',
          hasWeak,
          'Python pipeline test checks `assert len(...) > 0` without asserting exact row conservation.'
        );
      }
    }
    return findings;
  }

  // Track indentation scopes to detect loops & functions
  const scopeStack: Array<{ indent: number; kind: 'loop' | 'fn' | 'try' | 'other'; name?: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.search(/\S/);

    while (scopeStack.length > 0 && scopeStack[scopeStack.length - 1].indent >= indent) {
      scopeStack.pop();
    }

    // SD007: Unbounded skip options in Python (pandas, csv, polars, etc.)
    if (
      /on_bad_lines\s*=\s*['"]skip['"]/i.test(trimmed) ||
      /error_bad_lines\s*=\s*False/i.test(trimmed) ||
      /ignore_errors\s*=\s*True/i.test(trimmed)
    ) {
      emit('SD007', i + 1, 'Python loader configured to silently skip malformed rows (`on_bad_lines="skip"` / `ignore_errors=True`).');
    }

    // SD002: List comprehension filtering None from a parse helper
    if (/\[.+\s+for\s+.+\s+in\s+.+\s+if\s+\w+\s+is\s+not\s+None\s*\]/.test(trimmed) && PIPELINE_FN_REGEX.test(trimmed)) {
      emit('SD002', i + 1, 'List comprehension filters out `None` results from a parser call, silently dropping rows.');
    }

    if (/^(for|while)\b.*:\s*$/.test(trimmed)) {
      scopeStack.push({ indent, kind: 'loop' });
      continue;
    }

    const defMatch = trimmed.match(/^def\s+([A-Za-z_]\w*)\s*\(/);
    if (defMatch) {
      scopeStack.push({ indent, kind: 'fn', name: defMatch[1] });
      continue;
    }

    if (/^try\s*:\s*$/.test(trimmed)) {
      scopeStack.push({ indent, kind: 'try' });
      continue;
    }

    if (/^except\b.*:\s*$/.test(trimmed)) {
      const exceptIndent = indent;
      const bodyLines: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const subRaw = lines[j];
        const subTrim = subRaw.trim();
        if (!subTrim || subTrim.startsWith('#')) continue;
        const subIndent = subRaw.search(/\S/);
        if (subIndent <= exceptIndent) break;
        bodyLines.push(subTrim);
      }

      const bodyJoined = bodyLines.join('\n');
      const hasRaise = /\braise\b/.test(bodyJoined);
      const hasAccounting =
        ACCOUNTED_ERROR_SINK_REGEX.test(bodyJoined) || /\b\w*(?:err|fail|drop|skip|reject)\w*\s*\+=\s*1/.test(bodyJoined);

      const inLoop = scopeStack.some((s) => s.kind === 'loop');
      const inPipelineFn = scopeStack.some((s) => s.kind === 'fn' && s.name && PIPELINE_FN_REGEX.test(s.name));

      if (!hasRaise && !hasAccounting) {
        if ((inLoop || inPipelineFn) && /\b(continue|pass|return\s+None|return)\b/.test(bodyJoined)) {
          emit(
            'SD001',
            i + 1,
            'Python `except` block inside loop/pipeline silently skips record (`continue`/`pass`/`return None`) without `raise` or DLQ.'
          );
        } else if (/\breturn\s+(?:\{\s*\}|\[\s*\]|0|""|'')\b/.test(bodyJoined)) {
          emit(
            'SD004',
            i + 1,
            'Python `except` block coerces exception into empty/zero fallback without error accounting.'
          );
        }
      }
    }
  }

  return findings;
}

function scanSqlFile(filePath: string, content: string, config: RowguardConfig): CodeFinding[] {
  const findings: CodeFinding[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (config.ignoreRules.includes('SD007')) continue;
    if (/\b(ON_ERROR\s*=\s*['"]?CONTINUE['"]?|ON\s+ERROR\s+CONTINUE|INSERT\s+IGNORE)\b/i.test(line)) {
      if (!hasIgnoreComment(lines, i + 1, 'SD007')) {
        findings.push(
          makeFinding(
            'SD007',
            filePath,
            i + 1,
            1,
            'sql',
            'SQL bulk load uses `ON_ERROR = CONTINUE` / `INSERT IGNORE`, silently dropping failing rows.',
            lines,
            config
          )
        );
      }
    }
  }
  return findings;
}

function collectSourceFiles(targetPath: string, ignoreDirs: Set<string>): string[] {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Scan target does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (stat.isFile()) return [resolved];

  const files: string[] = [];
  const visit = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (ignoreDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (TS_JS_EXTS.has(ext) || PY_EXTS.has(ext) || SQL_EXTS.has(ext)) {
          files.push(full);
        }
      }
    }
  };
  visit(resolved);
  return files;
}

/**
 * Scans a file or directory for silent data-loss AST patterns across TS, JS, Python, and SQL.
 */
export function scanDirectory(targetPath: string, options: ScanOptions = {}): ScanReport {
  const config = options.config ?? DEFAULT_CONFIG;
  const ignoreSet = new Set(config.ignoreDirs);
  const files = collectSourceFiles(targetPath, ignoreSet);
  const findings: CodeFinding[] = [];

  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    const content = fs.readFileSync(file, 'utf8');
    if (TS_JS_EXTS.has(ext)) {
      findings.push(...scanTypeScriptFile(file, content, config));
    } else if (PY_EXTS.has(ext)) {
      findings.push(...scanPythonFile(file, content, config));
    } else if (SQL_EXTS.has(ext)) {
      findings.push(...scanSqlFile(file, content, config));
    }
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);

  const countsByRule: Record<string, number> = {};
  const countsBySeverity: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const f of findings) {
    countsByRule[f.ruleId] = (countsByRule[f.ruleId] ?? 0) + 1;
    countsBySeverity[f.severity]++;
  }

  const failWarnings = options.strict || config.failOnScanWarnings;
  const passed =
    countsBySeverity.error === 0 && (!failWarnings || countsBySeverity.warning === 0);

  return {
    passed,
    targetPath: path.resolve(targetPath),
    scannedFiles: files.length,
    findings,
    countsByRule,
    countsBySeverity,
  };
}
