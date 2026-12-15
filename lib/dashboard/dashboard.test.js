import test from 'node:test';
import assert from 'node:assert/strict';

import { zonedParts, hmToMinutes, minutesToHm, isoFromZoned } from './time.js';
import { buildCandidates, isActionableDingtalk, isJunkDingtalk } from './candidates.js';
import { rulesBoard } from './rulesBoard.js';
import { sanitizeBlocks, parseJsonLoose } from './llm.js';
import { parseDigestNewsItems } from './digest.js';
import { parseFeed, matchAiLink } from './aiNews.js';

function baseFacts(overrides = {}) {
  return {
    timeZone: 'Asia/Shanghai',
    dateStr: '2026-11-11',
    hm: '09:00',
    weekdayZh: '周三',
    minutes: 540,
    yungu: {
      ok: true,
      pending: [],
      pendingCount: 0,
      overdueCount: 0,
      unread: 0,
      coursesToday: [],
      currentCourse: null,
      nextCourse: null,
    },
    tasks: { ok: true, items: [], openCount: 0, overdueCount: 0 },
    dingtalk: { ok: true, needsReply: [], activeGroups: [] },
    mail: { ok: true, unread: 0, items: [] },
    promises: { ok: true, due: [], overdueCount: 0 },
    budget: { ok: true, daily: null, monthly: null },
    monitor: { ok: true, cpuPct: 10, memPct: 20, diskPct: 30, warns: [] },
    gitlab: { ok: true, failed: 0, todos: 0 },
    ...overrides,
  };
}

test('zonedParts 按上海时区解释 UTC 瞬间', () => {
  // 2026-11-11T01:30:00Z = 上海 09:30
  const parts = zonedParts(new Date('2026-11-11T01:30:00Z'), 'Asia/Shanghai');
  assert.equal(parts.dateStr, '2026-11-11');
  assert.equal(parts.hm, '09:30');
  assert.equal(parts.minutes, 570);
  assert.equal(parts.weekdayZh, '周三');
});

test('hmToMinutes / minutesToHm 往返一致', () => {
  assert.equal(hmToMinutes('07:30'), 450);
  assert.equal(minutesToHm(450), '07:30');
  assert.equal(hmToMinutes('99:99'), null);
});

test('逾期作业与 @我的钉钉消息排在前面', () => {
  const facts = baseFacts({
    yungu: {
      ...baseFacts().yungu,
      pendingCount: 1,
      overdueCount: 1,
      pending: [
        {
          id: 't1',
          title: '软件工程作业',
          course: '软件工程',
          deadline: '2026-11-09',
          days: -2,
          status: '未交',
        },
      ],
    },
    dingtalk: {
      ok: true,
      activeGroups: [],
      needsReply: [
        {
          conversationId: 'c1',
          title: '导师群',
          sender: '王老师',
          excerpt: '@你 周报发了吗',
          ageHours: 0.5,
          mention: true,
          question: true,
        },
      ],
    },
  });

  const { candidates } = buildCandidates(facts);
  assert.ok(candidates.length >= 2);
  assert.equal(candidates[0].id, 'yungu:t1');
  const ding = candidates.find((item) => item.id === 'dingtalk:c1');
  assert.ok(ding);
  assert.ok(ding.score >= 80);
});

test('候选不足时自动放宽，补进低优先级事项', () => {
  const facts = baseFacts({
    mail: { ok: true, unread: 3, items: [{ from: '教务', subject: '选课通知', date: null }] },
  });
  const { candidates, relaxed } = buildCandidates(facts, { minCount: 3 });
  assert.equal(relaxed, true);
  assert.ok(candidates.length >= 2);
  assert.ok(candidates.some((item) => item.id === 'mail:unread'));
  assert.ok(candidates.some((item) => item.id === 'overview:state'));
});

test('忽略的候选不再出现，标记有用的候选加权', () => {
  const facts = baseFacts({
    yungu: {
      ...baseFacts().yungu,
      pendingCount: 2,
      pending: [
        { id: 'a', title: '作业 A', days: 0, status: '未交' },
        { id: 'b', title: '作业 B', days: 1, status: '未交' },
      ],
    },
  });
  const suppressed = new Set(['yungu:a']);
  const { candidates } = buildCandidates(facts, {
    minCount: 1,
    suppressed,
    boosts: { 'yungu:b': 5 },
  });
  assert.ok(!candidates.some((item) => item.id === 'yungu:a'));
  const b = candidates.find((item) => item.id === 'yungu:b');
  assert.ok(b);
  assert.ok(b.score >= 75);
});

test('规则版面：引用存在的候选，带指标块，无候选时给出说明', () => {
  const facts = baseFacts({
    yungu: {
      ...baseFacts().yungu,
      pendingCount: 1,
      pending: [{ id: 'x', title: '作业 X', days: -1, status: '未交' }],
    },
  });
  const { candidates } = buildCandidates(facts);
  const { blocks } = rulesBoard({ candidates, facts });
  assert.ok(blocks.length >= 2);
  const ids = new Set(candidates.map((item) => item.id));
  for (const block of blocks) {
    for (const id of block.candidates || []) assert.ok(ids.has(id));
  }
  assert.ok(blocks.some((block) => block.type === 'metrics'));

  const empty = rulesBoard({ candidates: [], facts: baseFacts() }).blocks;
  assert.ok(empty.some((block) => block.type === 'note'));
});

test('模型输出：只保留白名单块型、剔除不存在的候选、收敛 span', () => {
  const candidates = [
    { id: 'a', title: 'A', detail: '', href: '/kanban' },
    { id: 'b', title: 'B', detail: '', href: '/yungu' },
  ];
  const blocks = sanitizeBlocks(
    [
      { type: 'focus', span: 9, candidates: ['a', 'nope'], say: '  先做这个  ', cta: { label: '去', href: '/kanban' } },
      { type: 'metrics', items: [{ label: '编的', value: '999' }] },
      { type: 'list', candidates: ['nope'] },
      { type: 'note', say: '没事' },
    ],
    candidates,
  );
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].span, 4);
  assert.equal(blocks[0].say, '先做这个');
  assert.deepEqual(blocks[0].candidates, ['a']);
  assert.equal(blocks[1].type, 'note');
});

test('模型输出：非法 JSON 与越界 href 不采信', () => {
  assert.equal(parseJsonLoose('not json'), null);
  assert.deepEqual(parseJsonLoose('```json\n{"blocks":[]}\n```'), { blocks: [] });

  const blocks = sanitizeBlocks(
    [{ type: 'focus', candidates: ['a'], cta: { label: 'x', href: 'https://evil.example' } }],
    [{ id: 'a', title: 'A' }],
  );
  assert.equal(blocks[0].cta, undefined);
});

test('isoFromZoned：上海时区的分钟数换算成绝对时刻', () => {
  const iso = isoFromZoned('2026-11-12', 9 * 60 + 55, 'Asia/Shanghai');
  // 09:55 上海 = 01:55 UTC
  assert.equal(iso, '2026-11-12T01:55:00.000Z');
  assert.equal(isoFromZoned('bad', 600, 'Asia/Shanghai'), null);
});

test('钉钉候选：闲聊过滤，@我/提问/待办/日程/重要保留，机器人拉黑', () => {
  assert.equal(isActionableDingtalk('哈哈哈这个表情包太搞笑了'), false);
  assert.equal(isActionableDingtalk('记得今天之内把表填一下'), true);
  assert.equal(isActionableDingtalk('明天上午 10 点开班会'), true);
  assert.equal(isActionableDingtalk('作业截止时间改到周五了'), true);
  assert.equal(isActionableDingtalk('重要通知：明天拍照'), true);
  assert.equal(isActionableDingtalk('紧急：机房今晚停机维护'), true);
  assert.equal(isJunkDingtalk('DeepSeek', "Here's a thinking process: 1. Analyze"), true);
  assert.equal(isJunkDingtalk('王老师', '明天交作业'), false);

  const facts = baseFacts({
    dingtalk: {
      ok: true,
      activeGroups: [],
      needsReply: [
        {
          conversationId: 'chat1',
          title: '闲聊群',
          sender: '同学',
          excerpt: '哈哈哈哈好好笑',
          ageHours: 1,
          mention: false,
          question: false,
          isDirect: false,
        },
        {
          conversationId: 'chat2',
          title: '课代表群',
          sender: '课代表',
          excerpt: '明天下午 2 点前交作业，别忘了',
          ageHours: 1,
          mention: false,
          question: false,
          isDirect: false,
        },
      ],
    },
  });
  const { candidates } = buildCandidates(facts, { minCount: 1 });
  assert.ok(!candidates.some((item) => item.id === 'dingtalk:chat1'));
  assert.ok(candidates.some((item) => item.id === 'dingtalk:chat2'));
});

test('早报 markdown 能抽出新闻条目（带稳定 key）', () => {
  const markdown = [
    '## 新闻速览',
    '',
    '1. 英伟达相关话题登上 X 热搜榜，Lisa Su 同时上榜。',
    '2. 美国退伍军人节相关热度上升，阿灵顿同时进入热搜。',
    '',
    '## 今日提醒',
    '- 今天没有需要提前准备的安排。',
  ].join('\n');
  const items = parseDigestNewsItems(markdown);
  assert.equal(items.length, 2);
  assert.equal(items[0].n, 1);
  assert.match(items[0].text, /英伟达/);
  assert.equal(items[0].key, items[0].key); // key 稳定
  assert.notEqual(items[0].key, items[1].key);
});

test('课程候选带绝对时刻，标题不含易过期的相对时间', () => {
  const facts = baseFacts({
    dateStr: '2026-11-12',
    yungu: {
      ...baseFacts().yungu,
      nextCourse: {
        name: '语文 I',
        start: '09:55',
        end: '10:40',
        startMin: 9 * 60 + 55,
        location: '教室 A',
        minutesUntil: 30,
      },
    },
  });
  const { candidates } = buildCandidates(facts, { minCount: 1 });
  const next = candidates.find((item) => item.id.startsWith('class:next:'));
  assert.ok(next);
  assert.equal(next.startAbs, '2026-11-12T01:55:00.000Z');
  assert.ok(!/分钟后|就要开始/.test(next.title));
  assert.equal(next.href, '/yungu?tab=schedule');
});

test('晚上没课时给出「明天第一节」候选，带次日绝对时刻', () => {
  const facts = baseFacts({
    dateStr: '2026-11-12',
    yungu: {
      ...baseFacts().yungu,
      tomorrowFirstCourse: {
        name: '大学AI建模与算法 I',
        start: '08:50',
        end: '09:40',
        startMin: 8 * 60 + 50,
        location: '教室 B',
      },
    },
  });
  const { candidates } = buildCandidates(facts, { minCount: 1 });
  const tomorrow = candidates.find((item) => item.id.startsWith('class:tomorrow:'));
  assert.ok(tomorrow, '应产生 class:tomorrow 候选');
  // 2026-11-13 08:50 上海 = 00:50 UTC
  assert.equal(tomorrow.startAbs, '2026-11-13T00:50:00.000Z');
  assert.ok(tomorrow.title.includes('明天第一节'));
  assert.equal(tomorrow.href, '/yungu?tab=schedule');
});

test('今天还有下一节课时，不产生「明天第一节」候选', () => {
  const facts = baseFacts({
    dateStr: '2026-11-12',
    yungu: {
      ...baseFacts().yungu,
      nextCourse: { name: '语文 I', start: '14:00', startMin: 840, minutesUntil: 60 },
      tomorrowFirstCourse: { name: '大学AI建模与算法 I', start: '08:50', startMin: 530 },
    },
  });
  const { candidates } = buildCandidates(facts, { minCount: 1 });
  assert.ok(!candidates.some((item) => item.id.startsWith('class:tomorrow:')));
});

test('plan 行动清单：只保留真实候选的步骤，text 兜底、minutes 收敛，不足两步丢弃', () => {
  const candidates = [
    { id: 'yungu:1', kind: 'yungu', title: 'IELTS 听力练习', score: 90, href: '/yungu/task/1' },
    { id: 'dingtalk:2', kind: 'dingtalk', title: '回复王老师', score: 80, href: '/chat' },
  ];
  const blocks = sanitizeBlocks(
    [
      {
        type: 'plan',
        title: '今晚三步',
        say: '先听力再回消息。',
        steps: [
          { id: 'yungu:1', text: '先交 IELTS 听力', minutes: 300 },
          { id: 'dingtalk:2' },
          { id: 'ghost:9', text: '幽灵步骤' },
          { id: 'dingtalk:2', text: '重复步骤' },
        ],
      },
      { type: 'plan', steps: [{ id: 'yungu:1' }] },
    ],
    candidates,
  );
  assert.equal(blocks.length, 1);
  const plan = blocks[0];
  assert.equal(plan.type, 'plan');
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[0].text, '先交 IELTS 听力');
  assert.equal(plan.steps[0].minutes, 180); // 300 → clamp 到 180
  assert.equal(plan.steps[1].text, '回复王老师'); // 没给 text → 兜底候选标题
  assert.equal(plan.steps[1].minutes, undefined);
});

test('AI·数码 RSS：RSS/Atom 都能解析出标题与链接', () => {
  const rss = `<rss><channel>
    <item><title><![CDATA[Nvidia unveils new GPU]]></title><link>https://techcrunch.com/a</link><pubDate>Thu, 12 Nov 2026 09:00:00 +0000</pubDate></item>
    <item><title>文心 5.5 发布</title><link>https://36kr.com/b</link></item>
  </channel></rss>`;
  const atom = `<feed>
    <entry><title>The Verge test</title><link href="https://theverge.com/c" rel="alternate"/><updated>2026-11-12T10:00:00Z</updated></entry>
  </feed>`;
  const a = parseFeed(rss);
  const b = parseFeed(atom);
  assert.equal(a.length, 2);
  assert.equal(a[0].title, 'Nvidia unveils new GPU');
  assert.equal(a[0].link, 'https://techcrunch.com/a');
  assert.ok(Number.isFinite(a[0].at));
  assert.equal(b.length, 1);
  assert.equal(b[0].link, 'https://theverge.com/c');
});

test('早报速览条目按标题重合回填原文链接（宁缺毋滥）', () => {
  const aiItems = [
    { title: 'Nvidia CEO Jensen Huang resigns', link: 'https://a.com/1' },
    { title: 'Gemini Decisions API launched', link: 'https://a.com/2' },
  ];
  assert.equal(matchAiLink('英伟达 CEO 黄仁勋（Jensen Huang）辞职', aiItems), 'https://a.com/1');
  assert.equal(matchAiLink('完全无关的一条本地新闻', aiItems), '');
});
