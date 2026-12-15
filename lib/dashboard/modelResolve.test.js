import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// generate.js 在 import 时就固化 MODELS_FILE 路径，所以必须先建 fixture、设 env，再动态 import。
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-model-'));
process.env.MODELS_DIR = DIR;
const FILE = path.join(DIR, 'models.json');

const VARS = {
  school: { label: '学校代理', base_url: 'http://school', api_key: 'k-school', model: 'deepseek-v4.1-flash' },
  'var-1': { label: 'Step plan', base_url: 'http://step', api_key: 'k-step', model: 'step-3.7-flash' },
  'magpie-workdash': { label: 'Magpie 网关（WorkDash）', base_url: 'http://magpie', api_key: 'k-magpie', model: 'auto/step-5-preview' },
  nokey: { label: '无密钥', base_url: 'http://x', model: 'm' },
};

function setRegistry(workdash = {}, variables = VARS) {
  fs.writeFileSync(FILE, JSON.stringify({ variables, workdash }));
}
setRegistry();

const { resolveDashboardModelVar, dashboardModelCandidates, completeWithFallback } =
  await import('./llm.js');

const slot = (v, model = '') => ({ var: v, model });

test('控制台「AI 建议」槽位最优先（不再被 school 抢先）', () => {
  delete process.env.DASHBOARD_MODEL_VARIABLE;
  setRegistry({ board: slot('var-1'), summary: slot('magpie-workdash') });
  const v = resolveDashboardModelVar();
  assert.equal(v.id, 'var-1');
});

test('「AI 建议」槽位可覆写具体模型名', () => {
  delete process.env.DASHBOARD_MODEL_VARIABLE;
  setRegistry({ board: slot('var-1', 'step-3.5-flash-2603') });
  const v = resolveDashboardModelVar();
  assert.equal(v.id, 'var-1');
  assert.equal(v.model, 'step-3.5-flash-2603');
});

test('槽位留空 → 跟随 env DASHBOARD_MODEL_VARIABLE', () => {
  process.env.DASHBOARD_MODEL_VARIABLE = 'magpie-workdash';
  setRegistry({ board: slot('') });
  assert.equal(resolveDashboardModelVar().id, 'magpie-workdash');
  delete process.env.DASHBOARD_MODEL_VARIABLE;
});

test('槽位空 + env 空 → 回落 school', () => {
  delete process.env.DASHBOARD_MODEL_VARIABLE;
  setRegistry({ board: slot('') });
  assert.equal(resolveDashboardModelVar().id, 'school');
});

test('没有 school 时 → 跟随会议摘要槽位', () => {
  delete process.env.DASHBOARD_MODEL_VARIABLE;
  const { school, ...rest } = VARS;
  setRegistry({ board: slot(''), summary: slot('magpie-workdash') }, rest);
  assert.equal(resolveDashboardModelVar().id, 'magpie-workdash');
  setRegistry();
});

test('候选清单：首选在前、去重、只含有密钥的', () => {
  delete process.env.DASHBOARD_MODEL_VARIABLE;
  setRegistry({ board: slot('var-1'), summary: slot('magpie-workdash') });
  const ids = dashboardModelCandidates().map((v) => v.id);
  assert.equal(ids[0], 'var-1');
  assert.ok(ids.includes('magpie-workdash'));
  assert.ok(ids.includes('school'));
  assert.ok(!ids.includes('nokey'), '无密钥变量不应进候选');
  assert.equal(new Set(ids).size, ids.length, '候选不应重复');
});

test('候选清单：早报槽位模型紧跟在首选之后（回退优先试已验证可用的）', () => {
  delete process.env.DASHBOARD_MODEL_VARIABLE;
  setRegistry({ board: slot('var-1'), digest: slot('magpie-workdash'), summary: slot('school') });
  const ids = dashboardModelCandidates().map((v) => v.id);
  assert.equal(ids[0], 'var-1');
  assert.equal(ids[1], 'magpie-workdash');
});

test('completeWithFallback：首选失败自动用下一个', async () => {
  const calls = [];
  const candidates = [{ id: 'a', model: 'ma' }, { id: 'b', model: 'mb' }];
  const complete = async ({ modelVar }) => {
    calls.push(modelVar.id);
    if (modelVar.id === 'a') throw new Error('budget exhausted');
    return 'OK';
  };
  const { raw, model } = await completeWithFallback(
    { system: 's', user: 'u', maxTokens: 10, temperature: 0, timeoutMs: 1000 },
    { candidates, complete },
  );
  assert.equal(raw, 'OK');
  assert.equal(model, 'mb');
  assert.deepEqual(calls, ['a', 'b']);
});

test('completeWithFallback：全部失败抛出最后一个错误', async () => {
  const candidates = [{ id: 'a', model: 'ma' }, { id: 'b', model: 'mb' }];
  const complete = async ({ modelVar }) => {
    throw new Error(`fail-${modelVar.id}`);
  };
  await assert.rejects(
    completeWithFallback(
      { system: 's', user: 'u', maxTokens: 10, temperature: 0, timeoutMs: 1000 },
      { candidates, complete },
    ),
    /fail-b/,
  );
});

test('completeWithFallback：无候选直接抛错（不静默）', async () => {
  await assert.rejects(
    completeWithFallback(
      { system: 's', user: 'u', maxTokens: 10, temperature: 0, timeoutMs: 1000 },
      { candidates: [], complete: async () => 'x' },
    ),
    /no dashboard model available/,
  );
});

test.after?.(() => fs.rmSync(DIR, { recursive: true, force: true }));
