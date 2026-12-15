/**
 * Optional model re-ranking for calendar-prefill candidates.
 *
 * Rules still decide which events are eligible; the model only orders the
 * eligible candidates and writes a short reason. It cannot create an event,
 * change "invited" to "attended", or auto-check attendees.
 */

import { slotTarget } from '@/lib/control/runtimeModels';
import { complete } from '@/lib/meetingPipeline/llm';
import { repairAndParseJson } from '@/lib/meetingPipeline/jsonExtract';

const MODEL_TIMEOUT_MS = 10_000;
const MAX_REASON_CHARS = 160;

export function buildRankingPrompt({ candidates, at, durationMs }) {
  const recordingStart = new Date(at);
  const recordingEnd = new Date(recordingStart.getTime() + durationMs);
  const fmt = (value) =>
    new Date(value).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour12: false,
    });

  const rows = candidates.map((candidate, index) => ({
    index: index + 1,
    id: candidate.id,
    summary: candidate.summary || '(未命名)',
    start: fmt(candidate.start),
    end: fmt(candidate.end),
    location: candidate.location || '',
    organizer: candidate.organizer || '',
    kind: candidate.kind,
    timing: candidate.timing,
    confidence: candidate.confidence,
    reasons: candidate.reasons || [],
    otherAttendeeCount: candidate.otherAttendeeCount,
    acceptedAttendeeCount: candidate.acceptedAttendeeCount,
  }));

  return `录制时间：${fmt(recordingStart)} — ${fmt(recordingEnd)}（Asia/Shanghai）

下面是从钉钉日程里按规则筛出的候选。请判断哪一个最像这次录音对应的日程。
只做排序和解释，不要新增候选，不要改变参会人，不要把“被邀请”说成“实际出席”。

候选：
${JSON.stringify(rows, null, 2)}

只输出 JSON，不要 Markdown：
{"ranking":[{"id":"候选 id","fit":"high|medium|low","reason":"不超过 40 字的判断依据"}]}

排序要求：
- 时间覆盖录制开始、且有其他已接受参与者，优先。
- 只有自己的个人时间块、全天日程、标题为空，降低。
- 无法判断时把 fit 设为 low，并说明原因。
- 所有候选都要出现一次。`;
}

export function parseRankingResponse(text, candidates) {
  let doc = null;
  try {
    doc = repairAndParseJson(String(text || ''));
  } catch {
    return [];
  }
  const rows = Array.isArray(doc?.ranking)
    ? doc.ranking
    : Array.isArray(doc?.order)
      ? doc.order.map((id) => ({ id, fit: 'low', reason: '' }))
      : [];
  const validIds = new Set(candidates.map((candidate) => candidate.id));
  const seen = new Set();
  const parsed = [];
  for (const row of rows) {
    const id = String(row?.id || '').trim();
    if (!id || !validIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    const fit = ['high', 'medium', 'low'].includes(row?.fit)
      ? row.fit
      : 'low';
    const reason = String(row?.reason || '')
      .trim()
      .slice(0, MAX_REASON_CHARS);
    parsed.push({ id, fit, reason });
  }
  return parsed;
}

/**
 * Re-rank at most 8 eligible candidates. No slot configured, one candidate, or
 * any model failure simply returns the rule order.
 *
 * @param {Object} args
 * @param {object[]} args.candidates
 * @param {string|Date} args.at
 * @param {number} args.durationMs
 * @returns {Promise<{candidates: object[], modelRanked: boolean, reason: string|null}>}
 */
export async function rankCalendarCandidates({
  candidates,
  at,
  durationMs = 60 * 60 * 1000,
}) {
  if (!Array.isArray(candidates) || candidates.length < 2) {
    return { candidates, modelRanked: false, reason: 'not_needed' };
  }

  const target = slotTarget('prefill');
  if (!target?.baseUrl || !target?.model) {
    return { candidates, modelRanked: false, reason: 'unconfigured' };
  }

  try {
    const text = await Promise.race([
      complete({
        system:
          'You rank eligible meeting-calendar candidates. Output JSON only. ' +
          'You never invent events or attendees.',
        user: buildRankingPrompt({ candidates, at, durationMs }),
        provider: 'openai',
        baseUrl: target.baseUrl,
        apiKey: target.apiKey,
        model: target.model,
        tier: null,
        maxTokens: 900,
        temperature: 0.1,
      }),
      new Promise((_, reject) => {
        setTimeout(
          () => reject(new Error('prefill model timeout')),
          MODEL_TIMEOUT_MS,
        );
      }),
    ]);

    const parsed = parseRankingResponse(text, candidates);
    if (!parsed.length) {
      return { candidates, modelRanked: false, reason: 'unparsed' };
    }

    const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
    const ranked = parsed
      .map((row) => {
        const candidate = byId.get(row.id);
        return candidate
          ? {
              ...candidate,
              modelFit: row.fit,
              modelReason: row.reason,
            }
          : null;
      })
      .filter(Boolean);
    const rankedIds = new Set(ranked.map((candidate) => candidate.id));
    const remaining = candidates.filter(
      (candidate) => !rankedIds.has(candidate.id),
    );
    return {
      candidates: [...ranked, ...remaining],
      modelRanked: true,
      reason: null,
    };
  } catch (error) {
    console.warn('[meeting-calendar-context] model re-rank failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { candidates, modelRanked: false, reason: 'model_failed' };
  }
}