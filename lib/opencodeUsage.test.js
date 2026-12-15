import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSession, summarizeSessions } from './opencodeUsage.js';

function row(overrides = {}) {
  return {
    id: 'ses_abc',
    projectID: 'proj1',
    agent: 'build',
    model: { id: 'deepseek-flash', providerID: 'deepseek', variant: 'default' },
    cost: 0.25,
    tokens: {
      input: 100,
      output: 20,
      reasoning: 5,
      cache: { read: 1000, write: 50 },
    },
    time: { created: 1_700_000_000_000, updated: 1_700_000_100_000 },
    title: 'Greeting',
    location: { directory: '/home/user' },
    ...overrides,
  };
}

describe('normalizeSession', () => {
  it('flattens token buckets and carries location/model/time through', () => {
    const s = normalizeSession(row());
    assert.equal(s.id, 'ses_abc');
    assert.equal(s.title, 'Greeting');
    assert.equal(s.directory, '/home/user');
    assert.deepEqual(s.model, {
      id: 'deepseek-flash',
      providerID: 'deepseek',
      variant: 'default',
    });
    assert.deepEqual(s.tokens, {
      input: 100,
      output: 20,
      reasoning: 5,
      cacheRead: 1000,
      cacheWrite: 50,
      billable: 125,
    });
    assert.equal(s.updated, 1_700_000_100_000);
  });

  it('tolerates missing optional fields without throwing', () => {
    const s = normalizeSession({ id: 'ses_x' });
    assert.equal(s.title, '');
    assert.equal(s.directory, '');
    assert.equal(s.model, null);
    assert.equal(s.cost, 0);
    assert.equal(s.created, null);
    assert.deepEqual(s.tokens, {
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      billable: 0,
    });
  });

  it('treats non-numeric token values as zero', () => {
    const s = normalizeSession(
      row({ tokens: { input: null, output: 'x', reasoning: 3 } }),
    );
    assert.equal(s.tokens.input, 0);
    assert.equal(s.tokens.output, 0);
    assert.equal(s.tokens.reasoning, 3);
  });
});

describe('summarizeSessions', () => {
  it('sums token buckets and cost across sessions', () => {
    const totals = summarizeSessions([
      normalizeSession(row()),
      normalizeSession(
        row({
          id: 'ses_def',
          cost: 0.75,
          tokens: {
            input: 1,
            output: 2,
            reasoning: 3,
            cache: { read: 4, write: 5 },
          },
        }),
      ),
    ]);
    assert.equal(totals.sessions, 2);
    assert.equal(totals.cost, 1);
    assert.deepEqual(totals.tokens, {
      input: 101,
      output: 22,
      reasoning: 8,
      cacheRead: 1004,
      cacheWrite: 55,
      billable: 131,
    });
  });

  it('returns zeroed totals for an empty list', () => {
    const totals = summarizeSessions([]);
    assert.equal(totals.sessions, 0);
    assert.equal(totals.cost, 0);
    assert.equal(totals.tokens.billable, 0);
  });
});
