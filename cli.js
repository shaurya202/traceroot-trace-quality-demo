'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { evaluateTrace } = require('./checks.js');

const FIXTURES_DIR = path.join(__dirname, 'fixtures');

function loadDefaultFixturePaths() {
  return fs
    .readdirSync(FIXTURES_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => path.join(FIXTURES_DIR, name));
}

function formatReport(label, result) {
  const s = result.summary;
  const statusTag = result.status === 'all_clear' ? '[ALL CLEAR]' : '[ISSUES FOUND]';
  const pct = Math.round(s.httpOnlyRatio * 100);
  const lines = [
    `${statusTag} ${label} (trace_id=${result.traceId}${result.service ? `, service=${result.service}` : ''})`,
    `  spans=${s.validSpans}/${s.totalSpans} | roots=${s.rootSpans} | orphans=${s.orphanSpans} | llm=${s.llmSpans} | http-only=${s.httpOnlySpans} (${pct}%)`,
  ];

  if (result.findings.length === 0) {
    lines.push('  No trace-quality issues found.');
    return lines.join('\n');
  }

  for (const f of result.findings) {
    const affected = f.affectedSpanIds.length > 0 ? ` [${f.affectedSpanIds.join(', ')}]` : '';
    lines.push(`  - [${f.severity.toUpperCase()}] ${f.code}: ${f.title}${affected}`);
    lines.push(`    ${f.message}`);
    lines.push(`    Fix: ${f.fix}`);
  }
  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  const jsonOutput = args.includes('--json');
  const strict = args.includes('--strict');
  const fileArgs = args.filter((arg) => arg !== '--json' && arg !== '--strict');
  const targets = fileArgs.length > 0 ? fileArgs : loadDefaultFixturePaths();

  if (targets.length === 0) {
    console.error('No trace JSON files found.');
    process.exit(1);
  }

  const results = [];
  let hadReadOrParseError = false;
  let hadIssues = false;

  for (const filePath of targets) {
    const label = path.relative(process.cwd(), filePath) || filePath;
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      hadReadOrParseError = true;
      results.push({ file: label, error: `Could not read file: ${err.message}` });
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      hadReadOrParseError = true;
      results.push({ file: label, error: `Invalid JSON: ${err.message}` });
      continue;
    }

    const evaluation = evaluateTrace(parsed);
    if (evaluation.status !== 'all_clear') {
      hadIssues = true;
    }
    results.push({ file: label, result: evaluation });
  }

  if (jsonOutput) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    console.log('Traceroot Onboarding Trace-Quality Check Demo (mock traces only)\n');
    for (const item of results) {
      if (item.error) {
        console.log(`[ERROR] ${item.file}\n  ${item.error}`);
      } else {
        console.log(formatReport(item.file, item.result));
      }
      console.log('');
    }
    const allClearCount = results.filter((r) => r.result && r.result.status === 'all_clear').length;
    const issueCount = results.filter((r) => r.result && r.result.status !== 'all_clear').length;
    const errCount = results.filter((r) => r.error).length;
    console.log(`Summary: ${allClearCount} all-clear, ${issueCount} with issues, ${errCount} file error(s).`);
  }

  if (hadReadOrParseError || (strict && hadIssues)) {
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { formatReport };
