'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');
const { evaluateTrace, isLlmSpan, isHttpSpan } = require('./checks.js');

const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const CLI_PATH = path.join(__dirname, 'cli.js');
const SERVER_PATH = path.join(__dirname, 'server.js');

function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8'));
}

function codes(result) {
  return result.findings.map((f) => f.code).sort();
}

function makeHealthySpanSet(overrides = {}) {
  return {
    trace_id: overrides.trace_id || 'edge-trace',
    service: 'edge-svc',
    spans: overrides.spans || [
      { span_id: 'r', parent_span_id: null, name: 'root', kind: 'internal' },
      {
        span_id: 'l',
        parent_span_id: 'r',
        name: 'llm',
        kind: 'llm',
        attributes: {
          'gen_ai.system': 'openai',
          'gen_ai.usage.input_tokens': 10,
          'gen_ai.usage.output_tokens': 5,
          'gen_ai.usage.cost': 0.001,
        },
      },
    ],
  };
}

// --- Representative fixtures ---

test('fixture: all-clear.json reports all_clear with no findings', () => {
  const result = evaluateTrace(loadFixture('all-clear.json'));
  assert.equal(result.status, 'all_clear');
  assert.equal(result.findings.length, 0);
  assert.equal(result.summary.rootSpans, 1);
  assert.equal(result.summary.orphanSpans, 0);
  assert.equal(result.summary.llmSpans, 1);
  assert.equal(result.summary.httpOnlySpans, 2);
  assert.equal(result.summary.errorCount, 0);
  assert.equal(result.summary.warningCount, 0);
});

test('fixture: missing-llm-spans.json flags only MISSING_LLM_SPANS (ignores /llm-docs decoy)', () => {
  const result = evaluateTrace(loadFixture('missing-llm-spans.json'));
  assert.equal(result.status, 'issues_found');
  assert.deepEqual(codes(result), ['MISSING_LLM_SPANS']);
  assert.equal(result.summary.llmSpans, 0);
  assert.ok(result.findings[0].fix.length > 0);
});

test('fixture: missing-token-cost.json flags missing token and cost on both LLM spans', () => {
  const result = evaluateTrace(loadFixture('missing-token-cost.json'));
  assert.equal(result.status, 'issues_found');
  assert.deepEqual(codes(result), ['MISSING_COST_METADATA', 'MISSING_TOKEN_METADATA']);
  const tok = result.findings.find((f) => f.code === 'MISSING_TOKEN_METADATA');
  const cost = result.findings.find((f) => f.code === 'MISSING_COST_METADATA');
  assert.deepEqual(tok.affectedSpanIds, ['sp-llm-22', 'sp-llm-23']);
  assert.deepEqual(cost.affectedSpanIds, ['sp-llm-22', 'sp-llm-23']);
  assert.equal(tok.severity, 'error');
  assert.equal(cost.severity, 'warning');
});

test('fixture: missing-root-and-orphans.json flags MISSING_ROOT_SPAN and ORPHAN_SPANS', () => {
  const result = evaluateTrace(loadFixture('missing-root-and-orphans.json'));
  assert.equal(result.status, 'issues_found');
  assert.deepEqual(codes(result), ['MISSING_ROOT_SPAN', 'ORPHAN_SPANS']);
  const orphan = result.findings.find((f) => f.code === 'ORPHAN_SPANS');
  assert.deepEqual(orphan.affectedSpanIds, ['sp-orphan-31', 'sp-orphan-33']);
});

test('fixture: excessive-http-only.json flags only EXCESSIVE_HTTP_ONLY_SPANS', () => {
  const result = evaluateTrace(loadFixture('excessive-http-only.json'));
  assert.equal(result.status, 'issues_found');
  assert.deepEqual(codes(result), ['EXCESSIVE_HTTP_ONLY_SPANS']);
  assert.equal(result.summary.httpOnlySpans, 6);
  assert.equal(result.summary.validSpans, 7);
  assert.equal(result.summary.llmSpans, 1);
});

test('fixture: combined-issues.json flags root, orphan, token, cost (negative), and HTTP-only issues', () => {
  const result = evaluateTrace(loadFixture('combined-issues.json'));
  assert.equal(result.status, 'issues_found');
  assert.deepEqual(codes(result), [
    'EXCESSIVE_HTTP_ONLY_SPANS',
    'MISSING_COST_METADATA',
    'MISSING_ROOT_SPAN',
    'MISSING_TOKEN_METADATA',
    'ORPHAN_SPANS',
  ]);
  const cost = result.findings.find((f) => f.code === 'MISSING_COST_METADATA');
  assert.match(cost.message, /negative/i);
});

// --- Edge cases ---

test('edge: invalid trace payloads never throw', () => {
  for (const bad of [null, undefined, 'string', 42, [], {}]) {
    const result = evaluateTrace(bad);
    assert.equal(result.status, 'issues_found');
    assert.deepEqual(codes(result), ['INVALID_TRACE']);
    assert.equal(result.summary.httpOnlyRatio, 0);
  }
});

test('edge: empty spans array reports EMPTY_TRACE with finite zero ratio', () => {
  const result = evaluateTrace({ trace_id: 'empty-1', spans: [] });
  assert.equal(result.status, 'issues_found');
  assert.deepEqual(codes(result), ['EMPTY_TRACE']);
  assert.equal(Number.isFinite(result.summary.httpOnlyRatio), true);
  assert.equal(result.summary.httpOnlyRatio, 0);
});

test('edge: malformed spans and duplicate span_ids are flagged safely', () => {
  const result = evaluateTrace({
    trace_id: 'dup-bad',
    spans: [
      null,
      { span_id: '   ', name: 'blank id' },
      { span_id: 'r1', parent_span_id: null, name: 'root', kind: 'internal' },
      { span_id: 'r1', parent_span_id: null, name: 'duplicate root', kind: 'internal' },
      {
        span_id: 'l1',
        parent_span_id: 'r1',
        kind: 'llm',
        attributes: {
          'gen_ai.system': 'openai',
          'gen_ai.usage.total_tokens': 25,
          'gen_ai.usage.cost': 0,
        },
      },
    ],
  });
  assert.deepEqual(codes(result), ['DUPLICATE_SPAN_IDS', 'INVALID_SPAN']);
  assert.equal(result.summary.totalSpans, 5);
  assert.equal(result.summary.validSpans, 2);
});

test('edge: self-parented span is flagged as missing root and orphan', () => {
  const result = evaluateTrace({
    trace_id: 'self-parent',
    spans: [
      {
        span_id: 'self-1',
        parent_span_id: 'self-1',
        kind: 'llm',
        attributes: {
          'gen_ai.system': 'openai',
          'gen_ai.usage.total_tokens': 10,
          'gen_ai.usage.cost': 0.01,
        },
      },
    ],
  });
  assert.deepEqual(codes(result), ['MISSING_ROOT_SPAN', 'ORPHAN_SPANS']);
  const orphan = result.findings.find((f) => f.code === 'ORPHAN_SPANS');
  assert.match(orphan.message, /self-parented/i);
});

test('edge: parent cycle reports missing root with cyclic span IDs', () => {
  const result = evaluateTrace({
    trace_id: 'cycle-1',
    spans: [
      { span_id: 'a', parent_span_id: 'b', kind: 'internal' },
      {
        span_id: 'b',
        parent_span_id: 'a',
        kind: 'llm',
        attributes: {
          'gen_ai.system': 'openai',
          'gen_ai.usage.total_tokens': 12,
          'gen_ai.usage.cost': 0.002,
        },
      },
      { span_id: 'c', parent_span_id: 'b', kind: 'internal' },
    ],
  });
  assert.deepEqual(codes(result), ['MISSING_ROOT_SPAN']);
  const rootFinding = result.findings[0];
  assert.match(rootFinding.message, /cycle/i);
  assert.deepEqual(rootFinding.affectedSpanIds.sort(), ['a', 'b']);
});

test('edge: zero tokens and zero cost are treated as valid (not falsy)', () => {
  const result = evaluateTrace(
    makeHealthySpanSet({
      spans: [
        { span_id: 'r', parent_span_id: '   ', name: 'root', kind: 'internal' },
        {
          span_id: 'l',
          parent_span_id: 'r',
          kind: 'LLM',
          attributes: {
            'gen_ai.usage.input_tokens': 0,
            'gen_ai.usage.output_tokens': 0,
            'gen_ai.usage.cost': 0,
          },
        },
      ],
    })
  );
  assert.equal(result.status, 'all_clear');
  assert.equal(result.summary.rootSpans, 1);
});

test('edge: LLM span with HTTP attributes counts as LLM, not HTTP-only', () => {
  const span = {
    span_id: 'l-http',
    parent_span_id: null,
    attributes: {
      'http.method': 'POST',
      'http.url': 'https://llm.invalid/v1/chat',
      'gen_ai.system': 'openai',
      'gen_ai.usage.prompt_tokens': 50,
      'gen_ai.usage.completion_tokens': 20,
      'traceroot.cost_usd': 0.0005,
    },
  };
  assert.equal(isHttpSpan(span), true);
  assert.equal(isLlmSpan(span), true);
  const result = evaluateTrace({ trace_id: 'llm-http', spans: [span] });
  assert.equal(result.status, 'all_clear');
  assert.equal(result.summary.llmSpans, 1);
  assert.equal(result.summary.httpOnlySpans, 0);
});

test('edge: invalid token and cost types (strings, NaN, Infinity, booleans, negative) are rejected', () => {
  const badValues = ['120', -1, NaN, Infinity, -Infinity, true, {}];
  for (const bad of badValues) {
    const result = evaluateTrace({
      trace_id: 'bad-metric',
      spans: [
        {
          span_id: 'l',
          parent_span_id: null,
          attributes: {
            'openinference.span.kind': 'LLM',
            'gen_ai.usage.total_tokens': bad,
            'gen_ai.usage.cost': bad,
          },
        },
      ],
    });
    assert.deepEqual(codes(result), ['MISSING_COST_METADATA', 'MISSING_TOKEN_METADATA']);
  }
});

test('edge: valid total_tokens alongside invalid negative input_tokens still flags error', () => {
  const result = evaluateTrace({
    trace_id: 'mixed-tok',
    spans: [
      {
        span_id: 'l',
        parent_span_id: null,
        attributes: {
          'traceloop.span.kind': 'llm',
          'gen_ai.usage.total_tokens': 100,
          'gen_ai.usage.input_tokens': -5,
          'gen_ai.usage.cost': 0.01,
        },
      },
    ],
  });
  assert.deepEqual(codes(result), ['MISSING_TOKEN_METADATA']);
});

test('edge: HTTP-only threshold boundaries and option fallback', () => {
  // 3/3 = 100% HTTP-only -> below minHttpOnlySpans (4), so only MISSING_LLM_SPANS fires
  const threeHttp = evaluateTrace({
    trace_id: 'http-3',
    spans: [
      { span_id: 'h1', parent_span_id: null, attributes: { 'http.method': 'GET' } },
      { span_id: 'h2', parent_span_id: 'h1', attributes: { 'http.method': 'GET' } },
      { span_id: 'h3', parent_span_id: 'h1', attributes: { 'http.method': 'GET' } },
    ],
  });
  assert.deepEqual(codes(threeHttp), ['MISSING_LLM_SPANS']);

  // 4/5 = 80% HTTP-only -> triggers EXCESSIVE_HTTP_ONLY_SPANS
  const fourOfFive = evaluateTrace({
    trace_id: 'http-4-5',
    spans: [
      { span_id: 'h1', parent_span_id: null, attributes: { 'http.method': 'GET' } },
      { span_id: 'h2', parent_span_id: 'h1', attributes: { 'http.method': 'GET' } },
      { span_id: 'h3', parent_span_id: 'h1', attributes: { 'http.method': 'GET' } },
      { span_id: 'h4', parent_span_id: 'h1', attributes: { 'http.method': 'GET' } },
      {
        span_id: 'l1',
        parent_span_id: 'h1',
        kind: 'llm',
        attributes: { 'gen_ai.usage.total_tokens': 10, 'gen_ai.usage.cost': 0.001 },
      },
    ],
  });
  assert.deepEqual(codes(fourOfFive), ['EXCESSIVE_HTTP_ONLY_SPANS']);

  // 4/6 = 66.7% HTTP-only -> below 75% threshold
  const fourOfSix = evaluateTrace({
    trace_id: 'http-4-6',
    spans: [
      { span_id: 'h1', parent_span_id: null, attributes: { 'http.method': 'GET' } },
      { span_id: 'h2', parent_span_id: 'h1', attributes: { 'http.method': 'GET' } },
      { span_id: 'h3', parent_span_id: 'h1', attributes: { 'http.method': 'GET' } },
      { span_id: 'h4', parent_span_id: 'h1', attributes: { 'http.method': 'GET' } },
      { span_id: 'c1', parent_span_id: 'h1', kind: 'internal' },
      {
        span_id: 'l1',
        parent_span_id: 'c1',
        kind: 'llm',
        attributes: { 'gen_ai.usage.total_tokens': 10, 'gen_ai.usage.cost': 0.001 },
      },
    ],
  });
  assert.equal(fourOfSix.status, 'all_clear');

  // Custom options trigger 4/6 when threshold lowered to 0.6
  const lowered = evaluateTrace(
    {
      trace_id: 'http-4-6-custom',
      spans: [
        { span_id: 'h1', parent_span_id: null, attributes: { 'http.method': 'GET' } },
        { span_id: 'h2', parent_span_id: 'h1', attributes: { 'http.method': 'GET' } },
        { span_id: 'h3', parent_span_id: 'h1', attributes: { 'http.method': 'GET' } },
        { span_id: 'h4', parent_span_id: 'h1', attributes: { 'http.method': 'GET' } },
        { span_id: 'c1', parent_span_id: 'h1', kind: 'internal' },
        {
          span_id: 'l1',
          parent_span_id: 'c1',
          kind: 'llm',
          attributes: { 'gen_ai.usage.total_tokens': 10, 'gen_ai.usage.cost': 0.001 },
        },
      ],
    },
    { httpOnlyRatioThreshold: 0.6 }
  );
  assert.deepEqual(codes(lowered), ['EXCESSIVE_HTTP_ONLY_SPANS']);

  // Invalid options safely fall back to defaults
  const badOpts = evaluateTrace(loadFixture('all-clear.json'), {
    minHttpOnlySpans: -5,
    httpOnlyRatioThreshold: 2,
  });
  assert.equal(badOpts.status, 'all_clear');
});

// --- CLI integration ---

test('cli: --json outputs all fixtures and --strict reflects status', () => {
  const out = execFileSync(process.execPath, [CLI_PATH, '--json'], { encoding: 'utf8' });
  const parsed = JSON.parse(out);
  assert.equal(parsed.length, 6);
  const allClear = parsed.find((item) => item.file.includes('all-clear.json'));
  assert.equal(allClear.result.status, 'all_clear');

  // --strict exits 0 for all-clear fixture
  execFileSync(process.execPath, [CLI_PATH, '--strict', path.join(FIXTURES_DIR, 'all-clear.json')], {
    encoding: 'utf8',
  });

  // --strict exits 1 for failing fixture
  assert.throws(() => {
    execFileSync(
      process.execPath,
      [CLI_PATH, '--strict', path.join(FIXTURES_DIR, 'missing-llm-spans.json')],
      { encoding: 'utf8' }
    );
  });

  // missing file exits 1
  assert.throws(() => {
    execFileSync(process.execPath, [CLI_PATH, path.join(FIXTURES_DIR, 'does-not-exist.json')], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
  });
});

// --- Local loopback server check ---

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      })
      .on('error', reject);
  });
}

test('server: serves allowlisted assets and /api/fixtures, blocks traversal and POST', async () => {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const baseUrl = await new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => reject(new Error('server startup timeout')), 4000);
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`server exited early with code ${code}: ${stderr}`));
      });
    });

    const home = await httpGet(`${baseUrl}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers['content-type'], /text\/html/);
    assert.match(home.body, /Traceroot Onboarding Trace-Quality Demo/);

    const checksJs = await httpGet(`${baseUrl}/checks.js`);
    assert.equal(checksJs.status, 200);
    assert.match(checksJs.body, /evaluateTrace/);

    const api = await httpGet(`${baseUrl}/api/fixtures`);
    assert.equal(api.status, 200);
    const fixtures = JSON.parse(api.body);
    assert.equal(fixtures.length, 6);

    const rawGet = (rawPath) =>
      new Promise((resolve, reject) => {
        const u = new URL(baseUrl);
        http
          .request({ hostname: u.hostname, port: u.port, path: rawPath, method: 'GET' }, (res) => {
            res.resume();
            resolve(res.statusCode);
          })
          .on('error', reject)
          .end();
      });

    assert.equal(await rawGet('/%2e%2e/checks.js'), 404);
    assert.equal(await rawGet('/../checks.js'), 404);
    assert.equal(await rawGet('/../server.js'), 404);

    const secret = await httpGet(`${baseUrl}/server.js`);
    assert.equal(secret.status, 404);

    const postStatus = await new Promise((resolve, reject) => {
      const req = http.request(`${baseUrl}/api/fixtures`, { method: 'POST' }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(postStatus, 405);
  } finally {
    child.kill('SIGTERM');
  }
});
