import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const {
  buildPulseReport,
  clusterQuestions,
  computePulse,
  editDistance,
  extractMentions,
  isQuestion,
  normalizeQuestion,
} = await import('./pulse.js');

const DAY = 24 * 60 * 60 * 1000;
/** 相对 now 的毫秒偏移，方便造数据。 */
const at = (daysAgo, hour = 10) =>
  Date.now() - daysAgo * DAY - (23 - hour) * 60 * 60 * 1000;

describe('extractMentions', () => {
  it('提取 @ 后的名字（空格/标点收尾都认）', () => {
    assert.deepEqual(extractMentions('@张三 你看一下这个'), ['张三']);
    assert.deepEqual(extractMentions('这个 @李四,还有@王五 怎么办'), ['李四', '王五']);
  });
  it('同名去重，不把 @所有人 当人名', () => {
    assert.deepEqual(extractMentions('@张三 @张三 再看下'), ['张三']);
  });
  it('没有 @ 返回空数组', () => {
    assert.deepEqual(extractMentions('普通消息'), []);
    assert.deepEqual(extractMentions(''), []);
  });
});

describe('isQuestion / normalizeQuestion', () => {
  it('问号、疑问词、语气词都算提问', () => {
    assert.ok(isQuestion('什么时候交作业？'));
    assert.ok(isQuestion('这个怎么弄'));
    assert.ok(isQuestion('明天上课吗'));
    assert.ok(isQuestion('能帮我看看吗？'));
  });
  it('陈述句不算', () => {
    assert.ok(!isQuestion('我已经发到群里了'));
    assert.ok(!isQuestion(''));
    assert.ok(!isQuestion('[图片消息](mediaId=$abc)'));
    assert.ok(!isQuestion('？没有啊')); // 问号在句中的反问
    assert.ok(!isQuestion('一起走吧')); // "吧"收尾太弱
    assert.ok(!isQuestion('###### 来自XX的DING：[通知](dingtalk://dingtalkclient/page/link)'));
  });
  it('归一化去掉 @、标点、数字占位', () => {
    assert.equal(normalizeQuestion('@张三 明天几点开会？'), '明天几点开会');
    assert.equal(normalizeQuestion('周3交还是周4交'), '周#交还是周#交');
    assert.equal(normalizeQuestion('怎么交作业！！'), '怎么交作业');
  });
});

describe('editDistance / clusterQuestions', () => {
  it('编辑距离', () => {
    assert.equal(editDistance('abc', 'abc'), 0);
    assert.equal(editDistance('abc', 'abd'), 1);
    // 长度差超过 CLUSTER_EDIT_MAX(3) 直接剪枝返回上限+1，不给精确值
    assert.equal(editDistance('abcdef', 'x'), 4);
  });
  it('相同/相近的问题归为一簇，离散的自立簇', () => {
    const clusters = clusterQuestions([
      { key: '作业什么时候交', at: 1, sender: '甲', text: '作业什么时候交' },
      { key: '作业什么时候交', at: 2, sender: '乙', text: '作业什么时候交？' },
      { key: '作业什么时候交啊', at: 3, sender: '丙', text: '作业什么时候交啊' },
      { key: '食堂几点开门', at: 4, sender: '甲', text: '食堂几点开门' },
    ]);
    assert.equal(clusters.length, 2);
    const big = clusters.find((c) => c.count === 3);
    assert.ok(big);
    assert.equal(big.firstAt, 1);
    assert.equal(big.lastAt, 3);
  });
});

describe('computePulse', () => {
  const mk = (sender, content, daysAgo, hour) => ({
    sender,
    content,
    at: at(daysAgo, hour),
  });

  it('体温：近窗计数、活跃人数、基线环比与档位', () => {
    const messages = [];
    // 基线 4 周：每周 ~70 条 → 周均 70
    for (let d = 8; d <= 35; d++) {
      for (let i = 0; i < 10; i++) messages.push(mk('甲', `消息 ${d}-${i}`, d, 9 + (i % 8)));
      for (let i = 0; i < 7; i++) messages.push(mk('乙', `回复 ${d}-${i}`, d, 10 + (i % 6)));
    }
    // 近 7 天只有零星几条 → ice
    messages.push(mk('甲', '还在吗', 2, 10));
    const pulse = computePulse({ title: '测试群', messages, now: Date.now(), windowDays: 7 });
    assert.equal(pulse.temp.count, 1);
    assert.equal(pulse.temp.speakers, 1);
    assert.equal(pulse.temp.tier, 'ice');
    assert.ok(pulse.temp.ratio < 0.3);
  });

  it('消失的人：基线活跃、近窗沉默', () => {
    const messages = [];
    for (let d = 8; d <= 35; d++) {
      messages.push(mk('活跃者', `打卡 ${d}`, d, 10));
      for (let i = 0; i < 3; i++) messages.push(mk('老王', `老王说话 ${d}-${i}`, d, 11));
      messages.push(mk('活跃者', `回复 ${d}`, d, 12));
    }
    // 活跃者近窗发言量仍高于基线周均的 30%，不该被报消失
    messages.push(mk('活跃者', '周报来了', 1, 10));
    for (let i = 0; i < 6; i++) messages.push(mk('活跃者', `近周发言 ${i}`, i, 14));
    const pulse = computePulse({ title: '班级群', messages, now: Date.now(), windowDays: 7 });
    const names = pulse.vanishing.map((v) => v.name);
    assert.ok(names.includes('老王'));
    assert.ok(!names.includes('活跃者'));
    const lao = pulse.vanishing.find((v) => v.name === '老王');
    assert.equal(lao.recent, 0);
    assert.equal(lao.daysSilent, 8); // 基线期最后一条在 8 天前
  });

  it('悬空 @：被 @ 的人 24h 内没出声；出了声就不算', () => {
    const messages = [
      mk('老王', '收到，我看下', 10, 9), // 基线期发过言，才进群成员名单
      mk('张三', '@老王 作业收了吗', 2, 10),
      mk('李四', '@张三 我在改了', 2, 11), // 张三 1 小时后回了 → 不悬空
      mk('张三', '好的', 2, 12),
    ];
    const pulse = computePulse({ title: '群', messages, now: Date.now(), windowDays: 7 });
    assert.equal(pulse.danglingMentions.length, 1);
    assert.equal(pulse.danglingMentions[0].mention, '老王');
    assert.equal(pulse.danglingMentions[0].by, '张三');
  });

  it('悬空 @：没发过言的人不误报（unresolved）', () => {
    const messages = [mk('张三', '@新人 请看一下', 1, 10)];
    const pulse = computePulse({ title: '群', messages, now: Date.now(), windowDays: 7 });
    assert.equal(pulse.danglingMentions.length, 0);
    assert.equal(pulse.unresolvedMentions, 1);
  });

  it('反复被问：同题 ≥2 次列出并带样本', () => {
    const messages = [
      mk('甲', '周末补课吗？', 6, 10),
      mk('乙', '周末补课吗', 3, 11),
      mk('丙', '通知发了', 3, 12),
      mk('甲', '周末补课吗？？', 1, 9),
    ];
    const pulse = computePulse({ title: '群', messages, now: Date.now(), windowDays: 7 });
    assert.equal(pulse.repeatedQuestions.length, 1);
    assert.equal(pulse.repeatedQuestions[0].count, 3);
    assert.ok(pulse.repeatedQuestions[0].samples.length >= 1);
  });
});

describe('buildPulseReport', () => {
  it('按近窗消息数排序，死群（无近窗无基线）被丢弃', () => {
    const day = (d, h) => at(d, h);
    const hot = Array.from({ length: 30 }, (_, i) => ({
      sender: '甲',
      content: `消息 ${i}`,
      at: day(1, 10),
    }));
    const dead = [{ sender: '甲', content: '很久以前的一句话', at: day(120, 10) }];
    const report = buildPulseReport({
      groups: [
        { conversationId: 'c1', title: '死群', messages: dead },
        { conversationId: 'c2', title: '热群', messages: hot },
      ],
      now: Date.now(),
      windowDays: 7,
    });
    assert.equal(report.groups.length, 1);
    assert.equal(report.groups[0].title, '热群');
    assert.equal(report.windowDays, 7);
  });
});
