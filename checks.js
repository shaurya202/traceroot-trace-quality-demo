(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.TracerootTraceChecks = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_OPTIONS = {
    minHttpOnlySpans: 4,
    httpOnlyRatioThreshold: 0.75,
  };

  const INPUT_TOKEN_KEYS = [
    'gen_ai.usage.input_tokens',
    'gen_ai.usage.prompt_tokens',
    'llm.usage.prompt_tokens',
    'llm.token_count.prompt',
  ];

  const OUTPUT_TOKEN_KEYS = [
    'gen_ai.usage.output_tokens',
    'gen_ai.usage.completion_tokens',
    'llm.usage.completion_tokens',
    'llm.token_count.completion',
  ];

  const TOTAL_TOKEN_KEYS = [
    'gen_ai.usage.total_tokens',
    'llm.usage.total_tokens',
    'llm.token_count.total',
  ];

  const COST_KEYS = [
    'gen_ai.usage.cost',
    'gen_ai.usage.total_cost',
    'llm.usage.cost',
    'llm.usage.total_cost',
    'traceroot.cost_usd',
  ];

  const LLM_IDENTITY_KEYS = [
    'gen_ai.system',
    'gen_ai.request.model',
    'gen_ai.operation.name',
    'llm.model',
    'llm.vendor',
  ];

  const HTTP_KEYS = [
    'http.method',
    'http.request.method',
    'http.url',
    'url.full',
  ];

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function hasNonEmptyString(attrs, keys) {
    return keys.some((key) => typeof attrs[key] === 'string' && attrs[key].trim().length > 0);
  }

  function getLowerString(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
  }

  function getParentId(span) {
    if (typeof span.parent_span_id !== 'string') {
      return null;
    }
    const trimmed = span.parent_span_id.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  function isLlmSpan(span) {
    const attrs = isPlainObject(span.attributes) ? span.attributes : {};
    return (
      getLowerString(span.kind) === 'llm' ||
      getLowerString(attrs['openinference.span.kind']) === 'llm' ||
      getLowerString(attrs['traceloop.span.kind']) === 'llm' ||
      hasNonEmptyString(attrs, LLM_IDENTITY_KEYS)
    );
  }

  function isHttpSpan(span) {
    const attrs = isPlainObject(span.attributes) ? span.attributes : {};
    return getLowerString(span.kind) === 'http' || hasNonEmptyString(attrs, HTTP_KEYS);
  }

  function readMetricState(attrs, keys) {
    let sawKey = false;
    for (const key of keys) {
      if (!(key in attrs) || attrs[key] === undefined || attrs[key] === null) {
        continue;
      }
      sawKey = true;
      const value = attrs[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        return { state: 'valid', key, value };
      }
      return { state: 'invalid', key, value };
    }
    return { state: sawKey ? 'invalid' : 'missing', key: null, value: undefined };
  }

  function normalizeOptions(options) {
    const merged = { ...DEFAULT_OPTIONS };
    if (isPlainObject(options)) {
      if (
        typeof options.minHttpOnlySpans === 'number' &&
        Number.isInteger(options.minHttpOnlySpans) &&
        options.minHttpOnlySpans >= 1
      ) {
        merged.minHttpOnlySpans = options.minHttpOnlySpans;
      }
      if (
        typeof options.httpOnlyRatioThreshold === 'number' &&
        Number.isFinite(options.httpOnlyRatioThreshold) &&
        options.httpOnlyRatioThreshold > 0 &&
        options.httpOnlyRatioThreshold <= 1
      ) {
        merged.httpOnlyRatioThreshold = options.httpOnlyRatioThreshold;
      }
    }
    return merged;
  }

  function findCyclicSpanIds(spansById) {
    const visited = new Set();
    const onStack = new Set();
    const cyclic = new Set();

    function walk(startId) {
      const chain = [];
      let currentId = startId;

      while (currentId && spansById.has(currentId)) {
        if (onStack.has(currentId)) {
          const cycleStart = chain.indexOf(currentId);
          for (let i = cycleStart; i < chain.length; i += 1) {
            cyclic.add(chain[i]);
          }
          break;
        }
        if (visited.has(currentId)) {
          break;
        }
        visited.add(currentId);
        onStack.add(currentId);
        chain.push(currentId);
        const parentId = getParentId(spansById.get(currentId));
        if (!parentId || parentId === currentId || !spansById.has(parentId)) {
          break;
        }
        currentId = parentId;
      }

      for (const id of chain) {
        onStack.delete(id);
      }
    }

    for (const id of spansById.keys()) {
      if (!visited.has(id)) {
        walk(id);
      }
    }
    return Array.from(cyclic);
  }

  function buildResult(traceId, service, summary, findings) {
    const errorCount = findings.filter((f) => f.severity === 'error').length;
    const warningCount = findings.filter((f) => f.severity === 'warning').length;
    return {
      traceId,
      service,
      status: findings.length === 0 ? 'all_clear' : 'issues_found',
      summary: {
        ...summary,
        errorCount,
        warningCount,
      },
      findings,
    };
  }

  function evaluateTrace(trace, options) {
    const cfg = normalizeOptions(options);
    const findings = [];
    const emptySummary = {
      totalSpans: 0,
      validSpans: 0,
      llmSpans: 0,
      httpOnlySpans: 0,
      httpOnlyRatio: 0,
      rootSpans: 0,
      orphanSpans: 0,
    };

    if (!isPlainObject(trace)) {
      findings.push({
        code: 'INVALID_TRACE',
        severity: 'error',
        title: 'Invalid trace payload',
        message: 'Expected a JSON object with a "spans" array.',
        affectedSpanIds: [],
        fix: 'Export a trace object shaped like { "trace_id": "...", "spans": [ ... ] } and re-run the check.',
      });
      return buildResult('unknown', null, emptySummary, findings);
    }

    const traceId =
      typeof trace.trace_id === 'string' && trace.trace_id.trim()
        ? trace.trace_id.trim()
        : 'unknown';
    const service =
      typeof trace.service === 'string' && trace.service.trim()
        ? trace.service.trim()
        : null;

    if (!Array.isArray(trace.spans)) {
      findings.push({
        code: 'INVALID_TRACE',
        severity: 'error',
        title: 'Missing spans array',
        message: 'Trace payload is missing a valid "spans" array.',
        affectedSpanIds: [],
        fix: 'Include a "spans" array containing exported span objects for this trace.',
      });
      return buildResult(traceId, service, emptySummary, findings);
    }

    const totalSpans = trace.spans.length;
    if (totalSpans === 0) {
      findings.push({
        code: 'EMPTY_TRACE',
        severity: 'error',
        title: 'Trace contains no spans',
        message: 'Received 0 spans for this trace, so onboarding quality cannot be verified.',
        affectedSpanIds: [],
        fix: 'Initialize instrumentation before requests run, and flush the exporter before the process exits.',
      });
      return buildResult(traceId, service, emptySummary, findings);
    }

    const validSpans = [];
    const invalidSpanIndexes = [];
    const duplicateIds = new Set();
    const spansById = new Map();

    for (let i = 0; i < trace.spans.length; i += 1) {
      const span = trace.spans[i];
      if (
        !isPlainObject(span) ||
        typeof span.span_id !== 'string' ||
        span.span_id.trim().length === 0
      ) {
        invalidSpanIndexes.push(`index:${i}`);
        continue;
      }
      const id = span.span_id.trim();
      if (spansById.has(id)) {
        duplicateIds.add(id);
        continue;
      }
      const normalized = { ...span, span_id: id };
      spansById.set(id, normalized);
      validSpans.push(normalized);
    }

    if (invalidSpanIndexes.length > 0) {
      findings.push({
        code: 'INVALID_SPAN',
        severity: 'error',
        title: 'Malformed span entries',
        message: `${invalidSpanIndexes.length} span(s) are missing a non-empty string "span_id" or are not objects.`,
        affectedSpanIds: invalidSpanIndexes,
        fix: 'Make sure each item in "spans" is an object with a unique, non-empty string "span_id".',
      });
    }

    if (duplicateIds.size > 0) {
      const dupList = Array.from(duplicateIds);
      findings.push({
        code: 'DUPLICATE_SPAN_IDS',
        severity: 'error',
        title: 'Duplicate span IDs detected',
        message: `Duplicate span_id value(s): ${dupList.join(', ')}. Parent-child links are ambiguous.`,
        affectedSpanIds: dupList,
        fix: 'Generate globally unique span_id values per span (e.g., 16-hex-char OpenTelemetry IDs) and keep only the first occurrence.',
      });
    }

    // Roots, orphans, and parent cycles
    const rootSpans = [];
    const orphanIds = [];
    const selfParentIds = [];

    for (const span of validSpans) {
      const parentId = getParentId(span);
      if (parentId === null) {
        rootSpans.push(span);
      } else if (parentId === span.span_id) {
        selfParentIds.push(span.span_id);
        orphanIds.push(span.span_id);
      } else if (!spansById.has(parentId)) {
        orphanIds.push(span.span_id);
      }
    }

    const cyclicIds = findCyclicSpanIds(spansById);

    if (rootSpans.length === 0 && validSpans.length > 0) {
      const detail =
        cyclicIds.length > 0
          ? ` No span has an empty parent_span_id, and a parent cycle was found (${cyclicIds.join(', ')}).`
          : ' Every span references a parent_span_id that is missing from this trace.';
      findings.push({
        code: 'MISSING_ROOT_SPAN',
        severity: 'error',
        title: 'Missing root span',
        message: `Trace has 0 root spans across ${validSpans.length} valid span(s).${detail}`,
        affectedSpanIds: cyclicIds.length > 0 ? cyclicIds : orphanIds.slice(),
        fix: 'Start a root span with parent_span_id: null at the entry point, and make sure sampling or batching does not drop it.',
      });
    }

    if (orphanIds.length > 0) {
      const selfNote =
        selfParentIds.length > 0
          ? ` Includes self-parented span(s): ${selfParentIds.join(', ')}.`
          : '';
      findings.push({
        code: 'ORPHAN_SPANS',
        severity: 'error',
        title: 'Orphan spans detected',
        message: `${orphanIds.length} span(s) reference a missing or invalid parent_span_id.${selfNote}`,
        affectedSpanIds: orphanIds,
        fix: 'Pass W3C traceparent or active span context across async work and HTTP calls so parent spans export in the same trace.',
      });
    }

    // LLM spans and token/cost metadata
    const llmSpans = validSpans.filter(isLlmSpan);
    const httpOnlySpans = validSpans.filter((span) => isHttpSpan(span) && !isLlmSpan(span));
    const httpOnlyRatio = validSpans.length > 0 ? httpOnlySpans.length / validSpans.length : 0;

    if (llmSpans.length === 0 && validSpans.length > 0) {
      findings.push({
        code: 'MISSING_LLM_SPANS',
        severity: 'error',
        title: 'No LLM spans detected',
        message: `Checked ${validSpans.length} valid span(s) and found 0 spans with LLM kind or gen_ai.*/llm.* attributes.`,
        affectedSpanIds: [],
        fix: 'Turn on an LLM/GenAI instrumentation integration, or emit a span with kind: "llm" and gen_ai.system / gen_ai.request.model attributes.',
      });
    } else if (llmSpans.length > 0) {
      const missingTokens = [];
      const invalidTokens = [];
      const missingCost = [];
      const invalidCost = [];

      for (const span of llmSpans) {
        const attrs = isPlainObject(span.attributes) ? span.attributes : {};
        const inputTok = readMetricState(attrs, INPUT_TOKEN_KEYS);
        const outputTok = readMetricState(attrs, OUTPUT_TOKEN_KEYS);
        const totalTok = readMetricState(attrs, TOTAL_TOKEN_KEYS);
        const hasValidTokens =
          (inputTok.state === 'valid' && outputTok.state === 'valid') ||
          totalTok.state === 'valid';
        const hasInvalidToken =
          inputTok.state === 'invalid' ||
          outputTok.state === 'invalid' ||
          totalTok.state === 'invalid';

        if (!hasValidTokens) {
          missingTokens.push(span.span_id);
          if (hasInvalidToken) {
            invalidTokens.push(span.span_id);
          }
        } else if (hasInvalidToken) {
          // Valid total exists, or both prompt+completion exist, yet another token field is malformed
          invalidTokens.push(span.span_id);
          if (!missingTokens.includes(span.span_id)) {
            missingTokens.push(span.span_id);
          }
        }

        const cost = readMetricState(attrs, COST_KEYS);
        if (cost.state === 'missing') {
          missingCost.push(span.span_id);
        } else if (cost.state === 'invalid') {
          missingCost.push(span.span_id);
          invalidCost.push(span.span_id);
        }
      }

      if (missingTokens.length > 0) {
        const invalidNote =
          invalidTokens.length > 0
            ? ` Non-numeric or negative token value(s) on: ${invalidTokens.join(', ')}.`
            : '';
        findings.push({
          code: 'MISSING_TOKEN_METADATA',
          severity: 'error',
          title: 'Missing or invalid token metadata',
          message: `${missingTokens.length} of ${llmSpans.length} LLM span(s) lack valid non-negative numeric token counts (input+output or total).${invalidNote}`,
          affectedSpanIds: missingTokens,
          fix: 'Attach numeric gen_ai.usage.input_tokens and gen_ai.usage.output_tokens (or gen_ai.usage.total_tokens) from the model response usage object. Use 0 rather than null when count is zero.',
        });
      }

      if (missingCost.length > 0) {
        const invalidNote =
          invalidCost.length > 0
            ? ` Non-numeric or negative cost value(s) on: ${invalidCost.join(', ')}.`
            : '';
        findings.push({
          code: 'MISSING_COST_METADATA',
          severity: 'warning',
          title: 'Missing or invalid cost metadata',
          message: `${missingCost.length} of ${llmSpans.length} LLM span(s) lack a valid non-negative numeric cost attribute.${invalidNote}`,
          affectedSpanIds: missingCost,
          fix: 'Record a numeric gen_ai.usage.cost (or traceroot.cost_usd) in USD on each LLM span, or set up model pricing lookup to estimate cost from tokens.',
        });
      }
    }

    // Excessive HTTP-only spans
    if (
      httpOnlySpans.length >= cfg.minHttpOnlySpans &&
      httpOnlyRatio >= cfg.httpOnlyRatioThreshold
    ) {
      const pct = Math.round(httpOnlyRatio * 100);
      const thresholdPct = Math.round(cfg.httpOnlyRatioThreshold * 100);
      findings.push({
        code: 'EXCESSIVE_HTTP_ONLY_SPANS',
        severity: 'warning',
        title: 'Excessive HTTP-only spans',
        message: `${httpOnlySpans.length} of ${validSpans.length} valid span(s) (${pct}%) are HTTP-only (threshold: >=${cfg.minHttpOnlySpans} spans and >=${thresholdPct}%).`,
        affectedSpanIds: httpOnlySpans.map((s) => s.span_id),
        fix: 'Filter out noisy HTTP middleware, healthchecks, static assets, and raw retry spans. If LLM API calls show up as HTTP-only, turn on GenAI auto-instrumentation so they include gen_ai.* attributes.',
      });
    }

    return buildResult(
      traceId,
      service,
      {
        totalSpans,
        validSpans: validSpans.length,
        llmSpans: llmSpans.length,
        httpOnlySpans: httpOnlySpans.length,
        httpOnlyRatio: Number(httpOnlyRatio.toFixed(4)),
        rootSpans: rootSpans.length,
        orphanSpans: orphanIds.length,
      },
      findings
    );
  }

  return {
    DEFAULT_OPTIONS,
    evaluateTrace,
    isLlmSpan,
    isHttpSpan,
  };
});
