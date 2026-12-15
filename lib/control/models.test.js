import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

// models.js / runtimeModels.js 在 import 时就固化了 MODELS_DIR，
// 所以先建临时目录、再动态 import。
const dir = mkdtempSync(path.join(tmpdir(), 'control-models-'));
process.env.MODELS_DIR = dir;
const FILE = path.join(dir, 'models.json');

const models = await import('./models.js');
const runtime = await import('./runtimeModels.js');

const {
  ENGLISH_SLOTS,
  SLOTS,
  SLOT_CATEGORIES,
  WORKDASH_GROUPS,
  WORKDASH_SLOTS,
  gbrainEmbedTarget,
  load,
  save,
  workdashOpencodeModel,
  workdashResolve,
  workdashSlot,
} = models;

function fixtureReg(overrides = {}) {
  return {
    version: 10,
    variables: {
      school: {
        label: '学校',
        base_url: 'https://llm.example.com/v1/',
        api_key: 'sk-school',
        model: 'qwen3.7-flash',
        models: ['qwen3.7-flash', 'qwen3.7-text-embedding'],
        gbrain: 'litellm',
      },
      dashscope: {
        label: 'DashScope',
        base_url: '',
        api_key: '',
        model: 'qwen3-asr-flash-realtime',
        models: [],
        gbrain: '',
      },
      'xiaomi-token-plan-cn': {
        label: 'mimo',
        base_url: 'https://api.example.com/v1',
        api_key: 'sk-mimo',
        model: 'mimo-v2.5-pro',
        models: ['mimo-v2.5-pro', 'mimo-v2.5-flash'],
        gbrain: 'openai',
      },
    },
    gbrain: { embedding: { var: 'school', model: 'qwen3.7-text-embedding' } },
    hermes: {},
    workdash: {},
    english: {},
    ...overrides,
  };
}

after(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.MODELS_DIR;
});

describe('control/models slot metadata', () => {
  it('gives every gbrain slot unique ids and config keys', () => {
    const ids = new Set();
    const keys = new Set();
    for (const slot of SLOTS) {
      assert.ok(slot.id && slot.cat && Array.isArray(slot.gbrain), `bad slot ${slot.id}`);
      assert.ok(!ids.has(slot.id), `duplicate slot id ${slot.id}`);
      ids.add(slot.id);
      for (const key of slot.gbrain) {
        assert.ok(!keys.has(key), `config key ${key} mapped twice`);
        keys.add(key);
      }
      assert.ok(
        SLOT_CATEGORIES.some((c) => c.id === slot.cat),
        `slot ${slot.id} has unknown category ${slot.cat}`,
      );
    }
  });

  it('covers the gbrain per-task keys that used to be unreachable from the console', () => {
    const mapped = new Set(SLOTS.flatMap((s) => s.gbrain));
    for (const key of [
      'models.think',
      'models.standing_questions',
      'models.drift',
      'models.dream.triage',
      'models.dream.patterns',
      'models.dream.extract_atoms',
      'models.contextual_synopsis',
      'models.fence_repair',
      'models.content_repair',
      'models.eval.contradictions_judge',
      'models.brainstorm.judge',
      'models.eval.longmemeval',
    ]) {
      assert.ok(mapped.has(key), `per-task key ${key} has no console slot`);
    }
    // 已废弃的键不该被写进配置（gbrain 会把它迁移到 standing_questions）
    assert.ok(!mapped.has('models.auto_think'));
  });

  it('groups every workdash slot into a known group with a known kind', () => {
    const groupIds = new Set(WORKDASH_GROUPS.map((g) => g.id));
    const ids = new Set();
    const kinds = new Set(['llm', 'asr', 'model', 'opencode']);
    for (const slot of WORKDASH_SLOTS) {
      assert.ok(!ids.has(slot.id), `duplicate workdash slot ${slot.id}`);
      ids.add(slot.id);
      assert.ok(groupIds.has(slot.group), `slot ${slot.id} group ${slot.group} unknown`);
      assert.ok(kinds.has(slot.kind || 'llm'), `slot ${slot.id} kind ${slot.kind} unknown`);
    }
    // 会议页只暴露 meeting 组，其它组必须真的存在，否则分组是空的
    assert.ok(WORKDASH_SLOTS.some((s) => s.group === 'meeting'));
    assert.ok(ENGLISH_SLOTS.length > 0);
  });
});

describe('workdash slot resolution', () => {
  it('returns null when no variable is picked', () => {
    const reg = fixtureReg({ workdash: { asr_realtime: { var: '', model: '' } } });
    assert.equal(workdashSlot(reg, 'asr_realtime'), null);
    assert.equal(workdashOpencodeModel(reg, 'opencode_formatter'), null);
    assert.equal(workdashResolve(reg, 'summary'), null);
  });

  it('resolves model-only slots without a base_url', () => {
    const reg = fixtureReg({
      workdash: { asr_realtime: { var: 'dashscope', model: 'qwen3-asr-flash-realtime' } },
    });
    const slot = workdashSlot(reg, 'asr_realtime');
    assert.equal(slot.model, 'qwen3-asr-flash-realtime');
    assert.equal(slot.varId, 'dashscope');
    assert.equal(slot.baseUrl, '');
    // 需要地址与密钥的解析器仍然拒绝没有 base_url 的变量
    assert.equal(workdashResolve(reg, 'asr_realtime'), null);
  });

  it('falls back to the variable default model when the slot leaves it empty', () => {
    const reg = fixtureReg({ workdash: { ft_judge: { var: 'school' } } });
    assert.equal(workdashSlot(reg, 'ft_judge').model, 'qwen3.7-flash');
  });

  it('renders opencode slots as <provider id>/<model>', () => {
    const reg = fixtureReg({
      workdash: { opencode_formatter: { var: 'xiaomi-token-plan-cn', model: 'mimo-v2.5-flash' } },
    });
    assert.equal(
      workdashOpencodeModel(reg, 'opencode_formatter'),
      'xiaomi-token-plan-cn/mimo-v2.5-flash',
    );
  });

  it('exposes the gbrain embedding slot for WorkDash-side semantic search', () => {
    const reg = fixtureReg();
    const target = gbrainEmbedTarget(reg);
    assert.equal(target.model, 'qwen3.7-text-embedding');
    assert.equal(target.baseUrl, 'https://llm.example.com/v1');
    assert.equal(target.apiKey, 'sk-school');
    assert.equal(gbrainEmbedTarget(fixtureReg({ gbrain: {} })), null);
  });
});

describe('registry persistence', () => {
  it('keeps the new slots across save/load and seeds them empty', () => {
    const reg = fixtureReg({
      workdash: {
        tts_realtime: { var: 'dashscope', model: 'qwen3-tts-instruct-flash-realtime' },
        opencode_linker: { var: 'school', model: 'qwen3.7-flash' },
      },
      gbrain: {
        embedding: { var: 'school', model: 'qwen3.7-text-embedding' },
        think: { var: 'school', model: 'glm-5.3' },
      },
    });
    save(reg);
    const back = load();
    assert.equal(back.version, 10);
    assert.equal(back.workdash.tts_realtime.model, 'qwen3-tts-instruct-flash-realtime');
    assert.equal(back.workdash.opencode_linker.var, 'school');
    assert.equal(back.gbrain.think.model, 'glm-5.3');
    // 没配的槽位也要在，控制台才知道要渲染它们
    for (const slot of WORKDASH_SLOTS) {
      assert.ok(back.workdash[slot.id], `slot ${slot.id} missing after load`);
    }
  });
});

describe('runtimeModels (mtime cache + env fallback)', () => {
  it('reads slots from the registry file at call time', () => {
    runtime.__resetCache();
    assert.equal(runtime.slotModel('tts_realtime', 'fallback-model'), 'qwen3-tts-instruct-flash-realtime');
    assert.equal(runtime.opencodeModel('opencode_linker', 'fallback/model'), 'school/qwen3.7-flash');
    assert.equal(runtime.embedTarget().model, 'qwen3.7-text-embedding');
    assert.equal(runtime.slotTarget('summary'), null);
  });

  it('falls back to the given default when the slot is empty', () => {
    runtime.__resetCache();
    assert.equal(runtime.slotModel('asr_realtime', 'qwen3-asr-flash-realtime'), 'qwen3-asr-flash-realtime');
    assert.equal(
      runtime.opencodeModel('opencode_formatter', 'xiaomi-token-plan-cn/mimo-v2.5-pro'),
      'xiaomi-token-plan-cn/mimo-v2.5-pro',
    );
  });

  it('picks up a console save without restarting the process', () => {
    const reg = load();
    reg.workdash.asr_realtime = { var: 'dashscope', model: 'qwen3-asr-realtime-v2' };
    save(reg);
    // 同一毫秒内 mtime 不变，显式推一下时间戳模拟「稍后保存」
    const future = new Date(Date.now() + 2000);
    utimesSync(FILE, future, future);
    assert.equal(runtime.slotModel('asr_realtime', 'fallback'), 'qwen3-asr-realtime-v2');
  });

  it('degrades to the fallbacks when the registry file is corrupt', () => {
    writeFileSync(FILE, '{ not json');
    const future = new Date(Date.now() + 4000);
    utimesSync(FILE, future, future);
    runtime.__resetCache();
    // load() 对损坏文件返回空白种子（不落盘），所以解析器只会走兜底值，不抛错
    assert.equal(runtime.registry().version, 10);
    assert.equal(runtime.slotModel('asr_realtime', 'fallback'), 'fallback');
    assert.equal(
      runtime.opencodeModel('opencode_formatter', 'xiaomi-token-plan-cn/mimo-v2.5-pro'),
      'xiaomi-token-plan-cn/mimo-v2.5-pro',
    );
    assert.equal(runtime.embedTarget(), null);
    assert.equal(runtime.slotTarget('summary'), null);
  });
});
