import config from '@/lib/config';
import { getTierOverride } from '@/lib/llmTiers';

const LLM_FETCH_ATTEMPTS = 4;
const LLM_FETCH_RETRY_BASE_MS = 1000;
const LLM_FETCH_MAX_RETRY_MS = 30000;
const RETRYABLE_FETCH_CODES = new Set([
  'EAI_AGAIN',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function providerName() {
  return String(config.meetingLlmProvider || 'qwen').toLowerCase();
}

/**
 * Read the control-console (模型中枢) WorkDash slot at call time.
 *
 * The console stores its expected state in models.json; this is the only place
 * that maps a meeting role to a variable in the shared model pool. Returns null
 * when the slot is unset/invalid so callers keep the existing tier/env ladder.
 */
async function workdashSlot(slotId) {
  try {
    const { load, workdashResolve } = await import('@/lib/control/models');
    const slot = workdashResolve(load(), slotId);
    return slot?.model && slot?.baseUrl ? slot : null;
  } catch (error) {
    console.warn(
      `[meeting-pipeline] could not read control-console slot ${slotId}: ${error?.message || error}`,
    );
    return null;
  }
}

function apiKeyForProvider(provider) {
  if (config.meetingLlmApiKey) return config.meetingLlmApiKey;
  if (provider === 'mimo') return config.mimoApiKey;
  if (provider === 'zai') return config.zaiApiKey;
  if (provider === 'qwen') return config.qwenAsrApiKey;
  return '';
}

async function parseJsonResponse(response) {
  const raw = await response.text();
  let payload = {};
  if (raw) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = { raw };
    }
  }
  if (!response.ok) {
    throw Object.assign(
      new Error(`LLM HTTP ${response.status}: ${raw.slice(0, 800)}`),
      {
        retryableHttp: response.status === 429 || response.status >= 500,
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      },
    );
  }
  return payload;
}

function describeFetchError(error) {
  const cause = error?.cause;
  if (cause?.code === 'UND_ERR_HEADERS_TIMEOUT') {
    return 'timed out waiting for response headers (UND_ERR_HEADERS_TIMEOUT)';
  }
  if (cause?.code) {
    return `${error.message} (${cause.code})`;
  }
  return error instanceof Error ? error.message : String(error);
}

function fetchErrorCode(error) {
  return error?.cause?.code || error?.code || error?.name || '';
}

function isRetryableFetchError(error) {
  const code = fetchErrorCode(error);
  return (
    RETRYABLE_FETCH_CODES.has(code) ||
    code === 'TimeoutError' ||
    error?.name === 'AbortError' ||
    error?.retryableHttp === true
  );
}

function retryAfterMs(value) {
  if (!value) return null;

  const seconds = Number.parseFloat(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  const dateMs = Date.parse(value);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }

  return null;
}

function retryDelayMs(error, attempt) {
  return Math.min(
    retryAfterMs(error?.retryAfter) ??
      LLM_FETCH_RETRY_BASE_MS * 2 ** (attempt - 1),
    LLM_FETCH_MAX_RETRY_MS,
  );
}

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function requestLlmJson(url, options, label, validate) {
  let lastError = null;

  for (let attempt = 1; attempt <= LLM_FETCH_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(config.meetingLlmTimeoutSec * 1000),
      });
      const payload = await parseJsonResponse(response);
      try {
        validate?.(payload);
      } catch (validationError) {
        const message =
          validationError instanceof Error
            ? validationError.message
            : String(validationError);
        const reasoningOnly =
          /LLM produced reasoning only with no answer content/.test(message);
        // Reasoning-only responses are not transient failures — retrying wastes
        // ~7s per attempt and never helps. Throw immediately so the caller can
        // fall back to adaptive chunk splitting.
        if (reasoningOnly) {
          throw Object.assign(new Error(message), {
            validationError: true,
            retryableHttp: false,
            reasoningOnly: true,
          });
        }
        throw Object.assign(validationError, {
          validationError: true,
          retryableHttp: true,
        });
      }
      return payload;
    } catch (error) {
      lastError = error;
      if (
        !isRetryableFetchError(error) ||
        error.reasoningOnly ||
        attempt === LLM_FETCH_ATTEMPTS
      ) {
        break;
      }

      const delayMs = retryDelayMs(error, attempt);
      console.warn(
        `[meeting-pipeline] LLM fetch attempt ${attempt}/${LLM_FETCH_ATTEMPTS} failed; retrying in ${Math.round(delayMs)}ms: ${describeFetchError(error)}`,
      );
      await wait(delayMs);
    }
  }

  if (lastError?.validationError && !lastError.reasoningOnly) {
    // Preserve the specific diagnosis (e.g. "missing message content") after
    // retries are exhausted so upstream fallback logic can classify it.
    throw lastError;
  }

  if (lastError?.status) {
    // HTTP errors keep their status so callers can tell "this gateway rejects
    // the request shape" (400) from a genuine outage. Rewrapping them used to
    // hide the status and made a bad parameter look like a transient failure.
    throw lastError;
  }

  throw new Error(
    `LLM fetch failed for ${label || `${providerName()}/${config.meetingLlmModel}`} after ${LLM_FETCH_ATTEMPTS} attempts: ${describeFetchError(lastError)}`,
  );
}

function messageText(payload) {
  return payload?.choices?.[0]?.message?.content?.trim() || '';
}

function missingContentMessage(payload) {
  const choice = payload?.choices?.[0] || {};
  const message = choice.message || {};
  const reasoningLength = String(message.reasoning_content || '').length;
  const finishReason = choice.finish_reason || 'unknown';
  if (reasoningLength > 0 && !message.content) {
    return `LLM produced reasoning only with no answer content (finish_reason=${finishReason}, reasoning_chars=${reasoningLength})`;
  }
  return `LLM response missing message content (finish_reason=${finishReason})`;
}

function authHeaders(apiKey, authHeader = 'authorization') {
  if (authHeader === 'api-key') {
    return { 'api-key': apiKey };
  }

  return { Authorization: `Bearer ${apiKey}` };
}

/**
 * Log the provider-reported token usage of one call. Meeting notes fan out into
 * several sequential LLM calls (clean pass, summary, formatter), so per-call
 * usage is the cheapest way to see which stage actually costs tokens.
 */
function logUsage(payload, provider, model) {
  const usage = payload?.usage;
  if (!usage) return;
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
  const completion = Number(
    usage.completion_tokens ?? usage.output_tokens ?? 0,
  );
  const details = usage.completion_tokens_details || {};
  const reasoning = Number(details.reasoning_tokens ?? 0);
  const finish = payload?.choices?.[0]?.finish_reason || '-';
  console.log(
    `[meeting-pipeline] llm usage ${provider}/${model} prompt=${prompt} completion=${completion} total=${prompt + completion}` +
      (reasoning ? ` reasoning=${reasoning}` : '') +
      ` finish=${finish}`,
  );
  if (finish === 'length') {
    // A response capped by max_tokens is a silently truncated note section,
    // not a normal completion. Surface it so a bad run is visible in logs.
    console.warn(
      `[meeting-pipeline] llm response hit max_tokens (${model}); output was truncated`,
    );
  }
}

function tokenField(provider, maxTokens) {
  if (provider === 'mimo') {
    return { max_completion_tokens: maxTokens };
  }

  return { max_tokens: maxTokens };
}

/**
 * `thinking: 'off'` asks the gateway to answer without a hidden reasoning
 * phase. Mechanical passes (transcript cleaning, metadata, task normalization)
 * gain nothing from it: on a 2500-character chunk the model spends ~8k
 * reasoning tokens to produce ~1.5k. Summary passes keep the model default
 * because there the extra deliberation can matter.
 *
 * The parameter is gateway-specific (LiteLLM / vLLM style). A gateway that
 * does not understand it answers 400, so the request is retried once without
 * it — a stale gateway degrades to today's behaviour instead of failing a job.
 */
const THINKING_OFF_PARAM = { thinking: { type: 'disabled' } };

/**
 * Thinking policy for the mechanical passes (cleaning, metadata, task
 * normalization). Measured on the production gateway: a 2500-character
 * cleaning chunk spends ~8k completion tokens, >80% of them reasoning, and on
 * long meetings the reasoning budget pushes the answer past `max_tokens`, so
 * the note body gets truncated. Turning it off is a quality fix there.
 *
 * `MEETING_LLM_THINKING=on` restores the old behaviour for every pass.
 */
export function thinkingForMechanicalPass() {
  const value = String(process.env.MEETING_LLM_THINKING || 'off').toLowerCase();
  return value === 'on' ? 'auto' : 'off';
}

/**
 * Summary passes keep the model default (reasoning can help synthesis) until
 * an A/B run shows no information loss; `MEETING_LLM_THINKING_SUMMARY=off`
 * opts out per deployment.
 */
export function thinkingForSummaryPass() {
  const value = String(
    process.env.MEETING_LLM_THINKING_SUMMARY || 'auto',
  ).toLowerCase();
  return value === 'off' ? 'off' : 'auto';
}

function wantsThinkingOff(thinking) {
  return thinking === 'off';
}

/**
 * A 400 that blames the request shape (not the key or the model) usually means
 * this gateway does not know the thinking field. Matched narrowly so an auth
 * or billing error is never retried as if it were a parameter problem.
 */
function isUnsupportedParamError(error) {
  if (Number(error?.status) !== 400) return false;
  const message = String(error?.message || '');
  return (
    /\bthinking\b|reasoning/i.test(message) ||
    /(?:unknown|unsupported|unrecognized|unexpected|invalid)\s+(?:parameter|argument|field|key|property)/i.test(
      message,
    )
  );
}

async function completeOpenAiCompatible({
  baseUrl,
  apiKey,
  system,
  user,
  maxTokens,
  temperature,
  authHeader,
  provider = providerName(),
  model = config.meetingLlmModel,
  thinking,
}) {
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  const body = (extra = {}) =>
    JSON.stringify({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      ...tokenField(provider, maxTokens),
      temperature,
      ...extra,
    });
  const thinkingOff = wantsThinkingOff(thinking);

  let payload;
  try {
    payload = await requestLlmJson(
      url,
      {
        method: 'POST',
        headers: {
          ...authHeaders(apiKey, authHeader),
          'Content-Type': 'application/json',
        },
        body: body(thinkingOff ? THINKING_OFF_PARAM : {}),
      },
      `${provider}/${model}`,
      (responseBody) => {
        if (!messageText(responseBody)) {
          throw new Error(missingContentMessage(responseBody));
        }
      },
    );
  } catch (error) {
    if (!thinkingOff || !isUnsupportedParamError(error)) throw error;
    console.warn(
      `[meeting-pipeline] ${provider}/${model} rejected the thinking parameter; retrying with the model default`,
    );
    payload = await requestLlmJson(
      url,
      {
        method: 'POST',
        headers: {
          ...authHeaders(apiKey, authHeader),
          'Content-Type': 'application/json',
        },
        body: body(),
      },
      `${provider}/${model}`,
      (responseBody) => {
        if (!messageText(responseBody)) {
          throw new Error(missingContentMessage(responseBody));
        }
      },
    );
  }

  logUsage(payload, provider, model);
  return messageText(payload);
}

async function completeAnthropic({
  apiKey,
  baseUrl: baseUrlOverride,
  system,
  user,
  maxTokens,
  temperature,
  model = config.meetingLlmModel,
}) {
  const baseUrl =
    baseUrlOverride ||
    config.meetingLlmBaseUrl ||
    'https://api.anthropic.com/v1';
  const payload = await requestLlmJson(
    `${baseUrl.replace(/\/$/, '')}/messages`,
    {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        system,
        messages: [{ role: 'user', content: user }],
        max_tokens: maxTokens,
        temperature,
      }),
    },
    `anthropic/${model}`,
    (body) => {
      const text = (body?.content || [])
        .filter((part) => part?.type === 'text')
        .map((part) => part.text)
        .join('\n')
        .trim();
      if (!text)
        throw new Error(
          `Anthropic response missing text content: ${JSON.stringify(body).slice(0, 500)}`,
        );
    },
  );

  logUsage(payload, 'anthropic', model);

  return (payload?.content || [])
    .filter((part) => part?.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

export async function complete({
  system,
  user,
  maxTokens = 8000,
  temperature = 0.2,
  provider: providerOverride,
  model: modelOverride,
  baseUrl,
  apiKey: apiKeyOverride,
  tier = 'balanced',
  thinking,
}) {
  // Control-console slot wins over the DB tier override and the legacy env
  // pair. Explicit provider/model/credentials (tests, one-off callers) still
  // win over the slot.
  const slot =
    providerOverride || modelOverride ? null : await workdashSlot('summary');
  // Settings-page tier override (DB). Absent => env-driven behavior, unchanged.
  const tierCfg = slot || !tier ? null : await getTierOverride(tier);
  const provider = String(
    providerOverride || (slot || tierCfg ? 'openai' : providerName()),
  ).toLowerCase();
  const model =
    modelOverride || slot?.model || tierCfg?.model || config.meetingLlmModel;
  // Tier backends are LiteLLM — any virtual key works; fall back sensibly.
  const apiKey =
    apiKeyOverride ||
    (slot
      ? slot.apiKey || config.meetingLlmApiKey
      : tierCfg
        ? config.meetingLlmApiKey || config.zaiApiKey || config.mimoApiKey
        : apiKeyForProvider(provider));
  if (!apiKey)
    throw new Error(`Missing API key for meeting LLM provider: ${provider}`);
  const baseUrlOverride = baseUrl || slot?.baseUrl || tierCfg?.baseUrl;

  if (provider === 'anthropic') {
    return completeAnthropic({
      apiKey,
      baseUrl: baseUrlOverride,
      system,
      user,
      maxTokens,
      temperature,
      model,
    });
  }

  function resolveBaseUrl(fallback) {
    return baseUrlOverride || config.meetingLlmBaseUrl || fallback;
  }

  if (provider === 'openai') {
    return completeOpenAiCompatible({
      baseUrl: resolveBaseUrl('https://api.openai.com/v1'),
      apiKey,
      system,
      user,
      maxTokens,
      temperature,
      model,
      thinking,
    });
  }

  if (provider === 'qwen') {
    return completeOpenAiCompatible({
      baseUrl: resolveBaseUrl(
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
      ),
      apiKey,
      system,
      user,
      maxTokens,
      temperature,
      model,
      thinking,
    });
  }

  if (provider === 'mimo') {
    return completeOpenAiCompatible({
      baseUrl: resolveBaseUrl(config.mimoBaseUrl),
      apiKey,
      system,
      user,
      maxTokens,
      temperature,
      authHeader: 'api-key',
      provider,
      model,
      thinking,
    });
  }

  if (provider === 'zai') {
    return completeOpenAiCompatible({
      baseUrl: resolveBaseUrl(config.zaiBaseUrl),
      apiKey,
      system,
      user,
      maxTokens,
      temperature,
      model,
      thinking,
    });
  }

  throw new Error(`Unsupported meeting LLM provider: ${provider}`);
}

/**
 * Light-tier completion for cheap transforms (translation, task normalization).
 * Falls back to the main MEETING_LLM pair when the light env vars are unset.
 * A settings-page override on the `fast` tier wins over both.
 */
export async function completeLight(args) {
  // Control-console 会议轻任务 slot first (it follows 会议摘要 when left empty).
  const slot = await workdashSlot('light');
  if (slot) {
    return complete({
      ...args,
      tier: null,
      provider: 'openai',
      baseUrl: slot.baseUrl,
      model: slot.model,
      apiKey: slot.apiKey,
    });
  }
  const { getSetting } = await import('@/lib/settings/resolve');
  // Documented precedence: settings-page `fast` tier override first, then
  // the runtime AI-connection (llm.*) settings, then the legacy light/main
  // env pair.
  if (await getTierOverride('fast')) {
    return complete({ ...args, tier: 'fast' });
  }
  const baseUrl = await getSetting('llm.baseUrl');
  const model = await getSetting('llm.model');
  const apiKey = await getSetting('llm.apiKey');
  if (baseUrl && model && apiKey)
    return complete({
      ...args,
      tier: null,
      provider: 'openai',
      baseUrl,
      model,
      apiKey,
    });
  return complete({
    ...args,
    tier: null,
    provider: config.meetingLlmLightProvider || config.meetingLlmProvider,
    model: config.meetingLlmLightModel || config.meetingLlmModel,
    baseUrl: config.meetingLlmLightBaseUrl || undefined,
    apiKey: config.meetingLlmLightApiKey || undefined,
  });
}
