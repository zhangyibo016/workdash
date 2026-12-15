import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://stub';
process.env.VAULT_PATH = process.env.VAULT_PATH || '/tmp/vault';
process.env.MEETING_S3_ENDPOINT =
  process.env.MEETING_S3_ENDPOINT || 'http://localhost:9000';
process.env.MEETING_S3_PUBLIC_BASE =
  process.env.MEETING_S3_PUBLIC_BASE || 'http://localhost:9000';
process.env.QWEN_FILETRANS_BASE_URL =
  process.env.QWEN_FILETRANS_BASE_URL || 'http://localhost';

const { buildRankingPrompt, parseRankingResponse } = await import(
  './prefillRanking.js'
);

const candidates = [
  {
    id: 'ai-coach',
    summary: 'AI教练时间',
    start: '2026-12-10T02:45:00.000Z',
    end: '2026-12-10T03:25:00.000Z',
    kind: 'meeting',
    timing: 'contains',
    confidence: 'high',
    reasons: ['时间覆盖录制开始'],
    otherAttendeeCount: 1,
    acceptedAttendeeCount: 1,
  },
  {
    id: 'personal',
    summary: '英语督导',
    start: '2026-12-10T02:00:00.000Z',
    end: '2026-12-10T03:00:00.000Z',
    kind: 'personal_block',
    timing: 'overlap',
    confidence: 'low',
    reasons: ['只有自己'],
    otherAttendeeCount: 0,
    acceptedAttendeeCount: 0,
  },
];

describe('prefill model ranking', () => {
  it('prompt lists every eligible candidate and forbids invention', () => {
    const prompt = buildRankingPrompt({
      candidates,
      at: '2026-12-10T02:45:00.000Z',
      durationMs: 40 * 60 * 1000,
    });
    assert.match(prompt, /ai-coach/);
    assert.match(prompt, /personal/);
    assert.match(prompt, /不要新增候选/);
    assert.match(prompt, /不要改变参会人/);
    assert.match(prompt, /2026\/12\/10/);
  });

  it('parses fences, drops unknown ids and dedupes', () => {
    const text = `\`\`\`json
{"ranking":[
  {"id":"personal","fit":"low","reason":"只有自己"},
  {"id":"missing","fit":"high","reason":"x"},
  {"id":"ai-coach","fit":"high","reason":"时间覆盖且有参与者"},
  {"id":"ai-coach","fit":"high","reason":"duplicate"}
]}
\`\`\``;
    const parsed = parseRankingResponse(text, candidates);
    assert.deepEqual(parsed, [
      { id: 'personal', fit: 'low', reason: '只有自己' },
      {
        id: 'ai-coach',
        fit: 'high',
        reason: '时间覆盖且有参与者',
      },
    ]);
  });

  it('accepts a plain id order and defaults fit to low', () => {
    const parsed = parseRankingResponse(
      '{"order":["ai-coach","personal"]}',
      candidates,
    );
    assert.deepEqual(
      parsed.map((row) => [row.id, row.fit]),
      [
        ['ai-coach', 'low'],
        ['personal', 'low'],
      ],
    );
  });

  it('returns an empty list for unparseable output', () => {
    assert.deepEqual(parseRankingResponse('not json', candidates), []);
  });
});