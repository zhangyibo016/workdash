'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { computeNowClass, humanizeGap } from '@/lib/yungu/currentClass';
import sanitizeRequirementHtml from '@/lib/yungu/sanitizeRequirementHtml';
import taskStatus, { taskExpiry } from '@/lib/yungu/taskStatus';
import ParticleDissolve from '@/components/yungu/ParticleDissolve';
import { slideOutAndGo } from '@/lib/navSlide';
import SubmitReviewDialog from '@/components/yungu/SubmitReviewDialog';
import MarkSubmittedDialog from '@/components/yungu/MarkSubmittedDialog';

const TABS = [
  { key: 'tasks', label: '作业' },
  { key: 'schedule', label: '课程表' },
  { key: 'submit', label: '提交' },
];

const YUNGU_TAB_KEY = 'yungu-last-tab';

// 会话内存缓存：Next 客户端路由切换不销毁 JS 运行时，模块级变量一直活着。
// 从任务详情返回列表、切去别的页再回来时，先用它直接渲染（不显示「加载中」），
// 后台仍拉一次新数据对账。刻意不用 localStorage —— 不在设备上落盘，
// 刷新页面或换设备后缓存自然消失，行为与「首次打开」一致。
let sessionCache = null; // { tasks, schedule, savedAt }

const TYPE_LABELS = { 2: '课程', 3: '活动', 5: '其他' };

// 云谷给每个科目分配的官方色是按白底调的（#0054AF、#937963 这类压在纯黑上很闷）。
// 这里只在渲染时提亮，不去改 schedule.json —— 那份数据每次采集都会被平台重新覆盖。
//
// 只把原始色交给 CSS（--subject-color），混色比例由 globals.css 里的
// .subject-dot / .subject-chip / .subject-accent 决定。原因是掺法依赖主题：
// 深色主题要把科目色掺向近黑做暗底，浅色主题要掺向米白做亮底，
// 同一条公式在两个主题下的可读性是相反的。在 JS 里烤死比例会让浅色主题出现
// 「深底深字」和「大标题看不见」，所以比例必须留在 CSS 里跟着主题走。
function subjectTint(color) {
  if (typeof color !== 'string' || !color.startsWith('#')) return null;
  return { '--subject-color': color };
}

/**
 * 「现在」这一节课的横幅。
 *
 * 放在课程表最上面，因为这是打开这个页面最常问的一个问题。状态和判断逻辑都在
 * lib/yungu/currentClass.js 里（那边有穷举测试），这里只管显示。
 */
function NowClassBanner({ info, now }) {
  if (!info) return null;
  const { state } = info;

  const shell =
    'now-class-banner relative overflow-hidden rounded-xl border bg-[var(--surface-card)] px-5 py-5 sm:px-6 sm:py-6';

  // 上课中：科目色描边 + 呼吸点，最显眼
  if (state === 'in-class') {
    const tint = subjectTint(info.current.color);
    return (
      <div
        className={tint ? `${shell} subject-border` : shell}
        style={tint ?? { borderColor: 'var(--border-hover)' }}
      >
        <div
          className="subject-accent-bg pointer-events-none absolute inset-y-0 left-0 w-1"
          style={tint ?? undefined}
        />
        <div
          className="subject-accent flex flex-wrap items-center gap-x-2.5 gap-y-1 text-label-md font-semibold"
          style={tint ?? undefined}
        >
          <span
            className="now-live-dot subject-accent-bg inline-block h-2 w-2 rounded-full"
            style={tint ?? undefined}
          />
          正在上课
          {info.current.period ? (
            <span className="opacity-70">第 {info.current.period} 节</span>
          ) : null}
        </div>

        <h3
          className="subject-accent mt-2.5 text-headline-sm font-bold leading-tight sm:text-[1.75rem]"
          style={tint ?? undefined}
        >
          {info.current.name}
        </h3>

        <div className="mt-4 flex flex-wrap items-end gap-x-8 gap-y-3">
          <div>
            <div className="text-label-md text-[var(--text-tertiary)]">
              下课时间
            </div>
            <div className="text-xl font-semibold tabular-nums text-[var(--text-primary)]">
              {info.current.end}
            </div>
          </div>
          <div>
            <div className="text-label-md text-[var(--text-tertiary)]">
              还剩
            </div>
            <div className="text-xl font-semibold tabular-nums text-[var(--text-primary)]">
              {humanizeGap(info.endsInMin)}
            </div>
          </div>
          {info.current.location && (
            <div>
              <div className="text-label-md text-[var(--text-tertiary)]">
                教室
              </div>
              <div className="text-xl font-semibold text-[var(--text-primary)]">
                {info.current.location}
              </div>
            </div>
          )}
        </div>

        {info.next ? (
          <p className="mt-3.5 border-t border-[var(--border)] pt-3 text-body-lg text-[var(--text-secondary)]">
            下一节{' '}
            <span className="font-medium text-[var(--text-primary)]">
              {info.next.name}
            </span>
            {info.next.location ? (
              <span className="text-label-md tabular-nums text-[var(--text-tertiary)]">
                {' '}
                @{info.next.location}
              </span>
            ) : null}
            <span className="ml-1.5 text-label-md tabular-nums text-[var(--text-tertiary)]">
              {info.next.start} 上课
            </span>
          </p>
        ) : (
          <p className="mt-3.5 border-t border-[var(--border)] pt-3 text-body-lg text-[var(--text-tertiary)]">
            这是今天最后一节课
          </p>
        )}
      </div>
    );
  }

  // 快上课 / 刚下课：主推下一节
  if (state === 'upcoming') {
    const tint = subjectTint(info.next.color);
    return (
      <div
        className={tint ? `${shell} subject-border` : shell}
        style={tint ?? { borderColor: 'var(--border)' }}
      >
        <div
          className="subject-accent-bg pointer-events-none absolute inset-y-0 left-0 w-1"
          style={tint ?? undefined}
        />
        <div className="flex flex-wrap items-center gap-x-2.5 text-label-md font-semibold text-[var(--text-secondary)]">
          <span>下一节课</span>
          {info.next.period ? (
            <span className="text-[var(--text-tertiary)]">
              第 {info.next.period} 节
            </span>
          ) : null}
        </div>

        <h3
          className="subject-accent mt-2.5 text-headline-sm font-bold leading-tight sm:text-[1.75rem]"
          style={tint ?? undefined}
        >
          {info.next.name}
        </h3>

        <div className="mt-4 flex flex-wrap items-end gap-x-8 gap-y-3">
          <div>
            <div className="text-label-md text-[var(--text-tertiary)]">
              上课时间
            </div>
            <div className="text-xl font-semibold tabular-nums text-[var(--text-primary)]">
              {info.next.start}
              <span className="ml-1.5 text-label-md font-normal text-[var(--text-tertiary)]">
                – {info.next.end}
              </span>
            </div>
          </div>
          <div>
            <div className="text-label-md text-[var(--text-tertiary)]">
              还有
            </div>
            <div className="text-xl font-semibold tabular-nums text-[var(--text-primary)]">
              {humanizeGap(info.startsInMin)}
            </div>
          </div>
          {info.next.location && (
            <div>
              <div className="text-label-md text-[var(--text-tertiary)]">
                教室
              </div>
              <div className="text-xl font-semibold text-[var(--text-primary)]">
                {info.next.location}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // 今天的课上完了
  if (state === 'done') {
    return (
      <div className={shell}>
        <h3 className="text-xl font-bold text-[var(--text-primary)]">
          今天的课都上完了
        </h3>
        <p className="mt-2 text-body-lg text-[var(--text-secondary)]">
          {info.tomorrow ? (
            <>
              明天第一节：
              <span className="font-medium text-[var(--text-primary)]">
                {info.tomorrow.name}
              </span>
              {info.tomorrow.location ? (
                <span className="text-label-md tabular-nums text-[var(--text-tertiary)]">
                  {' '}
                  @{info.tomorrow.location}
                </span>
              ) : null}
              <span className="ml-1.5 text-label-md tabular-nums text-[var(--text-tertiary)]">
                {info.tomorrow.start}
              </span>
            </>
          ) : (
            '好好休息'
          )}
        </p>
      </div>
    );
  }

  // 今天确实没课
  if (state === 'no-class') {
    return (
      <div className={shell}>
        <h3 className="text-xl font-bold text-[var(--text-primary)]">
          今天暂无课程安排
        </h3>
        <p className="mt-2 text-body-lg text-[var(--text-secondary)]">
          {info.dayName ? `${info.dayName}没有排课` : '今天没有排课'}
          {info.tomorrow ? (
            <>
              ，明天第一节：
              <span className="font-medium text-[var(--text-primary)]">
                {info.tomorrow.name}
              </span>
              {info.tomorrow.location ? (
                <span className="text-label-md tabular-nums text-[var(--text-tertiary)]">
                  {' '}
                  @{info.tomorrow.location}
                </span>
              ) : null}
              <span className="ml-1.5 text-label-md tabular-nums text-[var(--text-tertiary)]">
                {info.tomorrow.start}
              </span>
            </>
          ) : null}
        </p>
      </div>
    );
  }

  // 快照没覆盖今天 —— 必须说清楚是「没数据」，不能谎称「今天没课」
  return (
    <div className="now-class-banner rounded-xl border border-[var(--status-todo)]/40 bg-[var(--surface-card)] px-5 py-5 sm:px-6 sm:py-6">
      <h3 className="text-xl font-bold text-[var(--text-primary)]">
        课表数据还没覆盖今天
      </h3>
      <p className="mt-2 text-body-lg text-[var(--text-secondary)]">
        缓存的课表只到 {info.covered?.weekEnd ?? '—'}，今天是 {info.today}
        。点右上角「刷新」重新同步。
      </p>
    </div>
  );
}

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * 截止时间单独提一行，从 12px 的元信息升到 14px 并加徽章底 + 600 字重，
 * 再按紧迫度换色：逾期红、24 小时内黄、其余中性。原来它和课程名、发布时间
 * 挤在同一个 12px 行里，和「第几节课」是同一视觉权重，扫列表时反而最该
 * 被看到的信息最不起眼。
 *
 * 只升到 14px 而不是 15px：刻度刻意只跨 15/14/12，作业名已经占了 15px，
 * 截止时间再同尺会跟标题抢层级 —— 靠字重、底色和紧迫度拉开就够。
 *
 * 顺带把「还剩多久」算出来：只给一个绝对时间点，读者还得自己心算差几小时。
 *
 * 「已逾期」只对还没交的作业成立。已交/已确认的作业哪怕过了截止时间也是
 * 按时的——那是历史事实，不是欠账。原来这里只比 deadline 和此刻，于是 25 条
 * 过期作业里有 23 条（期限内已交、ifTimeout=false）在卡上挂着红色「已逾期 15
 * 天」，等于把按时完成标成失败。判断交给 settled：已交/已确认/待修改都不再
 * 报逾期，剩下未交的才按 deadline 说话。
 */
function deadlineHint(task, now) {
  if (!task.deadlineTimeMillis) return { tone: 'normal', text: '' };
  // 已交/已确认/待修改都不是「欠着没交」，不给逾期标记。颜色退回中性，
  // 保留截止时间本身——它仍然是有用信息（这个作业当初限到什么时候）。
  if (['已交', '已确认', '待修改'].includes(task.doTaskStatus))
    return { tone: 'normal', text: '' };
  // now 留 null 是为了避开 hydration（服务端不知道此刻几点）；首帧就按
  // 剩余时间正常显示，误差一帧无所谓，不要为了它再开一个挂载态。
  const ms = task.deadlineTimeMillis - (now ? now.getTime() : Date.now());
  if (ms <= 0) {
    const days = Math.floor(-ms / 86400000);
    return {
      tone: 'overdue',
      text: days >= 1 ? `已逾期 ${days} 天` : '已逾期',
    };
  }
  if (ms <= 86400000) {
    const hours = Math.max(1, Math.floor(ms / 3600000));
    return {
      tone: 'soon',
      text: hours <= 1 ? '还剩不到 1 小时' : `还剩 ${hours} 小时`,
    };
  }
  return { tone: 'normal', text: '' };
}

const DEADLINE_TONES = {
  overdue:
    'border-[var(--error)]/40 bg-[var(--error)]/12 text-[var(--error-strong)]',
  soon: 'border-[var(--warning)]/40 bg-[var(--warning)]/12 text-[var(--warning)]',
  normal:
    'border-[var(--border)] bg-[var(--bg-elevated)] text-[var(--text-primary)]',
};

const HINT_TONES = {
  overdue: 'text-[var(--error-strong)]',
  soon: 'text-[var(--warning)]',
  normal: '',
};

// 和 /api/yungu/submit 的 MAX_FILE_BYTES 保持一致，也和官方前端的
// beforeUpload(file, 800) 一致。放在前端是为了让超限文件在提交前就被标出来，
// 不必等一个来回才知道白选了。
const MAX_ATTACHMENT_BYTES = 800 * 1024 * 1024;

/**
 * 附件体积。原来一律 `(size/1024).toFixed(0) KB`，一个 3MB 的 PDF 会显示
 * 「3072 KB」，扫不出量级；而单选时看不出大小、只能看 KB 数正好相反地误导。
 * 这里按量级换单位，只保留一位小数。
 */
function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function Stat({ value, label, tone = 'default' }) {
  const tones = {
    default: 'var(--text-primary)',
    danger: 'var(--error-strong)',
    warn: 'var(--warning)',
    good: 'var(--success)',
    accent: 'var(--accent)',
    modify: 'color-mix(in srgb, var(--warning) 55%, var(--error))',
  };
  // 数字和标签并排在同一行。原先是「数字一行 + 标签一行」，卡片高度就是两行，
  // 下面整块内容都得跟着往下让；挤成一行后每张卡只占一行高。
  // items-baseline 让 24px 的数字和 12px 的文字对齐在同一条基线上，
  // 否则两行字号会各自居中、看起来是错位的。
  return (
    <div className="flex items-baseline gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-2.5">
      <span
        className="text-headline-lg font-bold leading-none tabular-nums"
        style={{ color: tones[tone] }}
      >
        {value}
      </span>
      <span className="truncate text-label-md text-[var(--text-tertiary)]">
        {label}
      </span>
    </div>
  );
}

// 按紧迫度区分的卡片外观。文字字号一律不动，层级靠边框/底色/左边条/透明度：
// 逾期红底红条、24 小时内黄底黄条、普通待交中性、已完成压暗往下沉。
const TONE_STYLES = {
  overdue: {
    card: 'border-[var(--error)]/50 bg-[var(--error)]/10',
    bar: 'var(--error-strong)',
  },
  soon: {
    card: 'border-[var(--warning)]/40 bg-[var(--warning)]/5',
    bar: 'var(--warning)',
  },
  todo: { card: 'border-[var(--border)] bg-[var(--surface-card)]', bar: null },
  modify: {
    card: 'border-[var(--border)] bg-[var(--surface-card)]',
    bar: 'color-mix(in srgb, var(--warning) 55%, var(--error))',
  },
  // 已完成与待交共用同一张卡面。早先靠更暗的 --bg-elevated 把已完成往下沉，
  // 但「全部作业」里绝大多数行都是已完成，整屏因此比待交更灰；徽章已经写明
  // 「已交」，卡面不再降一级。
  done: {
    card: 'border-[var(--border)] bg-[var(--surface-card)]',
    bar: null,
  },
};

// 作业分组的顺序与文案。组标题本身是 12px，不放大；重点由颜色点、字重和
// 左边条承担，标题只起「这组是什么」的标注作用。
// 待修改独立成组：需要返工的作业不再按截止时间混进逾期/待交桶里。
const TASK_GROUPS = [
  {
    key: 'overdue',
    title: '已逾期',
    tone: 'text-[var(--error-strong)]',
    dot: 'bg-[var(--error-strong)]',
  },
  {
    key: 'soon',
    title: '即将截止',
    tone: 'text-[var(--warning)]',
    dot: 'bg-[var(--warning)]',
  },
  {
    key: 'todo',
    title: '待交作业',
    tone: 'text-[var(--text-primary)]',
    dot: 'bg-[var(--border-hover)]',
  },
  {
    key: 'modify',
    title: '待修改',
    tone: 'text-[color-mix(in_srgb,var(--warning)_55%,var(--error))]',
    dot: 'bg-[color-mix(in_srgb,var(--warning)_55%,var(--error))]',
  },
  {
    key: 'done',
    title: '已完成',
    tone: 'text-[var(--text-tertiary)]',
    dot: 'bg-[var(--border-hover)]',
  },
];

// 「全部作业」下最多按顺序做多少行的入场动画。第 21 行往下直接出现在最终位置。
const MAX_ANIMATED_ROWS = 20;
// 每行错开这么久。20 行 × 85ms ≈ 1.7s 走完，再长就不像入场而像加载动画了。
const ROW_STAGGER_MS = 85;

/**
 * 把全局行序号换算成 animationDelay，越界返回 null 表示"这行别动画"。
 *
 * 「全部作业」能铺到 300 多行，如果每行都参与第 N × 85ms 的错开，最后一行要等
 * 半分钟以上才出现——那不是入场效果，是加载动画。超过 MAX_ANIMATED_ROWS 的行
 * 直接以最终位置渲染。
 *
 * @param {number|undefined} order 跨组的全局序号
 * @returns {number|null} 毫秒，或 null
 */
function staggerFor(order) {
  if (order == null || order >= MAX_ANIMATED_ROWS) return null;
  return order * ROW_STAGGER_MS;
}

function TaskRow({
  task,
  tone,
  now,
  retentionDays,
  onPick,
  enterDelay,
  onOpenDetail,
}) {
  const id = task.taskPublishId ?? task.taskId;
  const status = taskStatus(task, now ? now.getTime() : null);
  const actionable = ['未交', '待修改'].includes(task.doTaskStatus);
  const deadline = deadlineHint(task, now);
  // Only settled work expires, and only once it is inside the warning window —
  // taskExpiry() returns null everywhere else, so no gating is needed here.
  const expiry = taskExpiry(task, retentionDays, now ? now.getTime() : null);
  const outer = TONE_STYLES[tone] || TONE_STYLES.todo;
  // enterDelay === null 表示这一行不参与入场动画（已超过前 MAX_ANIMATED_ROWS
  // 行）。这时连 animate-rise-in 都不能留：只把 animationDelay 去掉的话，
  // 动画仍会以 0 延迟播放，几十行同时闪一下反而更糟。
  const animate = enterDelay != null;
  return (
    <article
      className={[
        'relative overflow-hidden rounded-lg border lift-card',
        animate && 'animate-rise-in',
        outer.card,
      ]
        .filter(Boolean)
        .join(' ')}
      style={animate ? { animationDelay: `${enterDelay}ms` } : undefined}
    >
      {outer.bar && (
        <span
          aria-hidden
          className="absolute inset-y-0 left-0 w-1"
          style={{ background: outer.bar }}
        />
      )}
      <div className="flex items-start gap-4 p-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h3 className="text-title-md font-semibold leading-snug text-[var(--text-primary)]">
              {task.title || '未命名作业'}
            </h3>
            <span
              className="rounded-full px-2 py-0.5 text-label-sm font-semibold leading-tight"
              style={{ background: status.box, color: status.text }}
            >
              {status.label}
            </span>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-label-md">
            <span className="font-semibold text-[var(--text-secondary)]">
              {task.courseName}
            </span>
            {task.publishTime && (
              <>
                <span className="text-[var(--border-hover)]">·</span>
                <span className="text-label-sm text-[var(--text-tertiary)]">
                  发布 {task.publishTime}
                </span>
              </>
            )}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span
              className={[
                'inline-flex items-center rounded-md border px-2.5 py-1 text-body-lg font-semibold tabular-nums',
                DEADLINE_TONES[deadline.tone],
              ].join(' ')}
            >
              截止 {task.deadline}
            </span>
            {deadline.text && (
              <span
                className={`text-label-md font-medium ${HINT_TONES[deadline.tone]}`}
              >
                {deadline.text}
              </span>
            )}
            {expiry && (
              <span
                title={`本地会在最后一次提交满 ${retentionDays} 天后删除这条记录，云谷上的原件不受影响`}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--warning)]/40 bg-[var(--warning)]/10 px-2 py-0.5 text-label-sm font-medium text-[var(--warning)]"
              >
                <svg
                  aria-hidden
                  viewBox="0 0 16 16"
                  className="h-3 w-3 shrink-0"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="8" cy="8" r="6.25" />
                  <path d="M8 4.5V8l2.25 1.75" />
                </svg>
                {expiry.label}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Link
            href={`/yungu/task/${id}`}
            onClick={(e) => onOpenDetail(e, `/yungu/task/${id}`)}
            className="rounded-md border border-[var(--border)] px-3 py-2 text-label-md text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]"
          >
            详情
          </Link>
          {actionable && (
            <button
              type="button"
              onClick={() => onPick(task)}
              className="rounded-md bg-[var(--accent)] px-3 py-1.5 text-label-md font-medium text-[var(--text-inverse)] transition-colors hover:bg-[var(--accent-hover)]"
            >
              去提交
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

/**
 * 附件缩略图。图片用 object URL 预览（object URL 在 effect 里创建、卸载时
 * 回收，不在渲染期调 URL.createObjectURL —— 那是 impure 调用）；非图片文件
 * 显示扩展名方块。父级给个固定高度的盒子，图片 cover 铺满。
 */
function FileThumb({ file }) {
  const isImage =
    typeof file?.type === 'string' && file.type.startsWith('image/');
  const [src, setSrc] = useState(null);
  useEffect(() => {
    if (!isImage) {
      setSrc(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file, isImage]);

  if (!isImage) {
    const ext =
      (file.name.split('.').pop() || '').toLowerCase().slice(0, 4) || 'file';
    return (
      <div className="flex h-full w-full items-center justify-center bg-[var(--bg-elevated)]">
        <span className="text-label-md font-semibold uppercase leading-none text-[var(--text-secondary)]">
          {ext}
        </span>
      </div>
    );
  }
  return (
    <div
      className={[
        'h-full w-full bg-cover bg-center',
        src ? '' : 'bg-[var(--bg-elevated)]',
      ].join(' ')}
      style={src ? { backgroundImage: `url("${src}")` } : undefined}
      title={file.name}
    />
  );
}

/**
 * 任务 ID 输入框 + 下拉选择器。输入框右端带一个下拉图标，点击弹出悬浮菜单
 * （浮在页面内容之上，z-50），列出当前未完成（未交/待修改）的作业，按截止
 * 时间从近到远排。点一条就自动把它的 taskPublishId 填进输入框并收起菜单；
 * 再点图标或点页面其它地方都会关闭。菜单默认不占版面，只在需要时出现。
 */
function TaskIdPickerInput({
  value,
  onChange,
  pending,
  onPick,
  now,
  placeholder,
}) {
  const [open, setOpen] = useState(false);
  const sorted = useMemo(
    () =>
      [...(pending || [])].sort(
        (a, b) =>
          (a.deadlineTimeMillis ?? Infinity) -
          (b.deadlineTimeMillis ?? Infinity),
      ),
    [pending],
  );
  return (
    <div className="relative">
      <input
        id="taskId"
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        className="w-full rounded-md border border-[var(--border)] bg-[var(--background)] py-2.5 pl-3.5 pr-10 text-body-lg outline-none transition-colors focus:border-[var(--border-focus)]"
      />
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="选择待交作业"
        aria-expanded={open}
        title="选择待交作业"
        className={[
          'absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-1.5 transition-colors',
          open
            ? 'text-[var(--accent)]'
            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
        ].join(' ')}
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
          className={`h-5 w-5 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && (
        <>
          {/* 全屏透明遮罩：点菜单外的任意地方关闭，菜单本身浮在遮罩之上 */}
          <div
            className="fixed inset-0 z-40"
            onClick={() => setOpen(false)}
            aria-hidden
          />
          <div
            role="listbox"
            className="animate-menu-slide-in absolute inset-x-0 top-full z-50 mt-1.5 overflow-hidden rounded-md border border-[var(--border)] bg-[var(--surface-card)] shadow-lg"
          >
            <div className="max-h-64 overflow-auto p-1.5">
              {sorted.length === 0 ? (
                <p className="px-2.5 py-3 text-center text-label-sm text-[var(--text-tertiary)]">
                  没有待交作业
                </p>
              ) : (
                <ul className="space-y-1">
                  {sorted.map((task, i) => {
                    const s = taskStatus(task, now ? now.getTime() : null);
                    const id = String(task.taskPublishId ?? task.taskId);
                    const active = id === value;
                    return (
                      <li
                        key={id}
                        className="animate-menu-item-in"
                        style={{ animationDelay: `${i * 50}ms` }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            onPick(task);
                            setOpen(false);
                          }}
                          className={[
                            'flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors',
                            active
                              ? 'bg-[var(--accent-muted)]'
                              : 'hover:bg-[var(--bg-hover)]',
                          ].join(' ')}
                        >
                          <span className="min-w-0 flex-1 truncate text-body-lg text-[var(--text-primary)]">
                            {task.title || '未命名作业'}
                          </span>
                          <span className="shrink-0 text-label-sm text-[var(--text-secondary)]">
                            {task.courseName}
                          </span>
                          <span
                            className="shrink-0 rounded-full px-2 py-0.5 text-label-sm font-semibold"
                            style={{ background: s.box, color: s.text }}
                          >
                            {s.label}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * 提交页左边的「作业对照」：把当前输入的任务 ID 对应的要求和原题附件放在
 * 表单旁边，边看边写。加载/未填/未命中都有明确提示，不装安静失败。
 */
function TaskBrief({ detail, now }) {
  const { loading, data, error } = detail;
  const [reqOpen, setReqOpen] = useState(true);
  const task = data?.task ?? null;
  // 无条件的顶层 hook：sanitize 不依赖分支，task 为空时返回空串即可。
  const safeHtml = useMemo(
    () => sanitizeRequirementHtml(task?.taskDescription || ''),
    [task?.taskDescription],
  );
  // 同 TaskDetailClient.RequirementBody：dangerouslySetInnerHTML 的 prop 是一个
  // 新对象时 React 会重写 innerHTML。本页 now 每 20 秒更新一次，直接传
  // { __html: safeHtml } 会让要求里的图片每 20 秒重建一次、闪一下。对象一起 memo。
  const requirementHtml = useMemo(
    () => ({ __html: safeHtml }),
    [safeHtml],
  );

  let body;
  if (loading) {
    body = (
      <p className="px-4 py-6 text-body-lg text-[var(--text-secondary)]">
        读取作业信息…
      </p>
    );
  } else if (error) {
    body = (
      <p className="px-4 py-6 text-body-md leading-relaxed text-[var(--text-secondary)]">
        {error}
      </p>
    );
  } else if (!task) {
    body = (
      <p className="px-4 py-6 text-body-lg leading-relaxed text-[var(--text-tertiary)]">
        先在右侧填任务 ID，或从作业列表点「去提交」自动带入。
      </p>
    );
  } else {
    const pill = taskStatus(task, now ? now.getTime() : null);
    const attachments = Array.isArray(task.attachments) ? task.attachments : [];
    const empty =
      !task.taskDescription ||
      !String(task.taskDescription)
        .replace(/<[^>]*>/g, '')
        .trim();
    const extOf = (name) =>
      String(name || '')
        .split('.')
        .pop()
        ?.toLowerCase() || '';

    body = (
      <div className="space-y-4 p-4">
        <div>
          <h3 className="text-title-md font-semibold leading-snug text-[var(--text-primary)]">
            {task.title || '未命名作业'}
          </h3>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span
              className="rounded-full px-2 py-0.5 text-label-sm font-semibold leading-tight"
              style={{ background: pill.box, color: pill.text }}
            >
              {pill.label}
            </span>
            {task.needEnclosure && (
              <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-label-sm font-semibold text-[var(--text-secondary)]">
                需交附件
              </span>
            )}
          </div>
          <p className="mt-2 flex flex-wrap items-center gap-x-2.5 text-label-md">
            <span className="font-semibold text-[var(--text-secondary)]">
              {task.courseName}
            </span>
            {task.publishTime && (
              <>
                <span className="text-[var(--border-hover)]">·</span>
                <span className="text-label-sm text-[var(--text-tertiary)]">
                  发布 {task.publishTime}
                </span>
              </>
            )}
          </p>
        </div>

        {attachments.length > 0 && (
          <div>
            <span className="mb-2 block text-label-md font-semibold tracking-wide text-[var(--text-secondary)]">
              原题附件（{attachments.length}）
            </span>
            <ul className="space-y-1.5">
              {attachments.map((a, i) => {
                const isLink = a.type === 'link' || !a.id;
                const ext = isLink ? 'link' : extOf(a.name);
                const href = isLink ? a.url : `/api/yungu/attachment/${a.id}`;
                return (
                  <li
                    key={`${a.id ?? a.url ?? ''}-${i}`}
                    className="flex items-center gap-3 rounded-md border border-[var(--border)] bg-[var(--surface-card)] px-3 py-2"
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--bg-elevated)] text-label-sm font-semibold uppercase text-[var(--text-secondary)]">
                      {ext.slice(0, 4) || 'file'}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate text-body-lg font-medium text-[var(--text-primary)]"
                      title={a.name}
                    >
                      {a.name}
                    </span>
                    {isLink ? (
                      <a
                        href={href}
                        target="_blank"
                        rel="noreferrer"
                        className="shrink-0 rounded-md border border-[var(--border)] px-2.5 py-1 text-label-sm text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]"
                      >
                        打开
                      </a>
                    ) : (
                      // 同 TaskDetailClient：`variant=original` 取未转换的原件，
                      // 否则存下来的 .pages/.docx 其实是 PDF，系统打不开。
                      // 不写 `download` 文件名——那会覆盖服务端的
                      // Content-Disposition，让改名后的预览副本（.pdf）又变回
                      // 一个打不开的 .pptx。
                      <a
                        href={isLink ? href : `${href}?variant=original`}
                        className="shrink-0 rounded-md border border-[var(--border)] px-2.5 py-1 text-label-sm text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]"
                      >
                        下载
                      </a>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {!empty && (
          <div className="overflow-hidden rounded-lg border border-[var(--border)]">
            <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--surface-container-low)] px-3.5 py-2">
              <h4 className="text-title-md font-semibold text-[var(--text-primary)]">
                作业要求
              </h4>
              <button
                type="button"
                onClick={() => setReqOpen((v) => !v)}
                className="rounded-md border border-[var(--border)] px-2.5 py-1 text-label-sm text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]"
              >
                {reqOpen ? '收起' : '展开全文'}
              </button>
            </div>
            <div
              className={`requirement-body px-4 py-4 transition-[max-height,opacity] duration-300 ease-[var(--ease-in-out-soft)] ${
                reqOpen
                  ? 'max-h-96 overflow-y-auto opacity-100'
                  : 'max-h-36 overflow-hidden opacity-80'
              }`}
              dangerouslySetInnerHTML={requirementHtml}
            />
          </div>
        )}
      </div>
    );
  }

  return (
    <section className="overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--surface-card)]">
      <div className="border-b border-[var(--border)] bg-[var(--surface-container-low)] px-4 py-2.5">
        <span className="text-label-md font-semibold tracking-wide text-[var(--text-secondary)]">
          当前任务的作业对照
        </span>
      </div>
      {body}
    </section>
  );
}

export default function YunguPage() {
  // 首次访问默认看「作业」而不是课程表；之后恢复 localStorage 里上次离开的标签页。
  const [tab, setTab] = useState('tasks');
  const [schedule, setSchedule] = useState({
    days: [],
    total: 0,
    courses: 0,
    weekStart: null,
    weekEnd: null,
    fetchedAt: null,
    status: null,
  });
  const [tasks, setTasks] = useState({
    entries: [],
    pending: [],
    counts: null,
    total: 0,
    remoteTotal: null,
    pruned: 0,
    retentionDays: null,
    fetchedAt: null,
    status: null,
  });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastSync, setLastSync] = useState(null);
  const [error, setError] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const [course, setCourse] = useState('');
  const [form, setForm] = useState({ taskId: '', text: '', files: [] });
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [result, setResult] = useState(null);
  // 「标记为已提交」：仅对教师未要求上传附件、仍待交、未过期的作业开放。
  const [markConfirmOpen, setMarkConfirmOpen] = useState(false);
  const [marking, setMarking] = useState(false);
  const [markResult, setMarkResult] = useState(null);
  // 驱动「现在是什么课」。留 null 是为了避开 hydration：服务端不知道此刻几点，
  // 首帧先不出横幅，等挂载后再算，否则 SSR 出来的 markup 和客户端对不上。
  const [now, setNow] = useState(null);
  const fileRef = useRef(null);

  // 「今天」由 now 派生，而不是挂载时算一次存起来。页面开着跨过零点时它必须
  // 跟着翻页 —— 否则会一直高亮、置顶昨天那一节，而课表每天刷新的前提正是
  // 「今天」会变。首帧 now 为 null 时留空字符串，行为和原来一致。
  const today = now ? now.toLocaleDateString('en-CA') : '';

  // 「现在是什么课」要跟着真实时间走。20s 一跳足够 —— 状态只精确到分钟，
  // 但下课那一刻要尽快翻页，所以比分针更密。对齐到整分钟再起跳，避免
  // 刷新后一直停在 XX:20 这种半拍上。
  useEffect(() => {
    let timer;
    const tick = () => {
      const d = new Date();
      setNow(d);
      const msToNextMinute =
        60000 - (d.getSeconds() * 1000 + d.getMilliseconds());
      timer = setTimeout(tick, Math.min(msToNextMinute + 500, 20000));
    };
    tick();
    return () => clearTimeout(timer);
  }, []);

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    setError(null);
    setLastSync(
      new Date().toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    );
    const [scheduleRes, tasksRes] = await Promise.all([
      fetch('/api/yungu/schedule', { cache: 'no-store' })
        .then((r) => r.json())
        .catch(() => null),
      fetch('/api/yungu/tasks', { cache: 'no-store' })
        .then((r) => r.json())
        .catch(() => null),
    ]);
    if (tasksRes) setTasks(tasksRes);
    if (scheduleRes) setSchedule(scheduleRes);
    if (tasksRes && scheduleRes) {
      // 两份都拿全才覆盖会话缓存，半拉子数据不值得顶掉上一份完整快照。
      sessionCache = {
        tasks: tasksRes,
        schedule: scheduleRes,
        savedAt: Date.now(),
      };
    }
    if (!tasksRes && !scheduleRes)
      setError('接口请求失败，请点右上角「刷新」重试');
    setLoading(false);
    setRefreshing(false);
  }, []);

  useEffect(() => {
    // 会话缓存命中就直接落位，不等网络；真·首次打开（内存为空）才走加载态。
    // 无论是否命中都拉一次新数据，命中时是后台静默对账。
    // 缓存超过 10 分钟就当作失效，避免把上一次空数据长期钉在页面上。
    const CACHE_TTL_MS = 10 * 60 * 1000;
    const cacheAge = sessionCache?.savedAt ? Date.now() - sessionCache.savedAt : Infinity;
    if (
      sessionCache?.tasks &&
      sessionCache?.schedule &&
      cacheAge < CACHE_TTL_MS
    ) {
      setTasks(sessionCache.tasks);
      setSchedule(sessionCache.schedule);
      setLastSync(
        new Date(sessionCache.savedAt).toLocaleTimeString('zh-CN', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        }),
      );
      setLoading(false);
    } else {
      sessionCache = null;
    }
    load();
  }, [load]);

  // 「刷新」先让采集器完整跑一遍（和 launchd 每 10 分钟跑的是同一段代码），
  // 等它把 tasks/schedule/messages 快照写好了再读快照。以前只是重读旧快照，
  // 点完看到的还是上一次的数据。
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    let failure = null;
    try {
      const res = await fetch('/api/yungu/refresh', {
        method: 'POST',
        cache: 'no-store',
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.ok === false) {
        failure = json.message || `采集失败（HTTP ${res.status}）`;
      }
    } catch {
      failure = '采集请求失败，请稍后重试';
    }
    await load(true);
    if (failure) setError(failure);
  }, [load]);

  const reducedMotion = () =>
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // 不带过渡的切页：用于首挂/URL 深链恢复，那时动画时机不稳定，直接落位。
  const setTabPlain = useCallback((key) => {
    setTab(key);
    window.localStorage.setItem(YUNGU_TAB_KEY, key);
  }, []);

  // 标签切换走确定性 CSS 侧滑：往右切就右侧滑入、往左切就左侧滑入，
  // 不依赖浏览器是否支持 View Transition。slideDir 只负责方向，className
  // 挂在 key={tab} 的容器上，切页即重播。
  const [slideDir, setSlideDir] = useState('fwd');

  const router = useRouter();
  const openDetail = useCallback(
    (event, href) => slideOutAndGo(event, router, href),
    [router],
  );

  const changeTab = useCallback(
    (key) => {
      if (key === tab) {
        setTabPlain(key);
        return;
      }
      const from = TABS.findIndex((item) => item.key === tab);
      const to = TABS.findIndex((item) => item.key === key);
      setSlideDir(to > from ? 'fwd' : 'back');
      setTabPlain(key);
    },
    [tab, setTabPlain],
  );

  // 深链：作业详情页的「去提交」按钮跳过来时，直接落到提交页并预填任务 ID，
  // 免得再在输入框里手抄一遍。
  //
  // 放在 effect 里读 URL 而不是渲染期：服务端不知道客户端此刻的 query，
  // 渲染期读会造成 hydration 不一致。URL 里的 tab 只认白名单，非法值退回默认；
  // 没有 URL 参数时，恢复上次离开的标签页（localStorage），首次访问落「作业」。
  // 这里走 setTabPlain：首挂阶段不该触发 View Transition。
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const wanted = params.get('tab');
    if (TABS.some((item) => item.key === wanted)) {
      setTabPlain(wanted);
    } else {
      const saved = window.localStorage.getItem(YUNGU_TAB_KEY);
      if (saved && TABS.some((item) => item.key === saved)) setTabPlain(saved);
    }
    const taskId = params.get('taskId');
    if (taskId) {
      setForm((current) => (current.taskId ? current : { ...current, taskId }));
    }
  }, []);

  const courses = useMemo(
    () =>
      [
        ...new Set(tasks.entries.map((t) => t.courseName).filter(Boolean)),
      ].sort(),
    [tasks.entries],
  );

  // 「全部作业」按发布时间倒序：最新发布的排最上面。课程内部的 Task 1/Task 2
  // 之类的命名顺序本来就是发布顺序，倒着排才符合「刚布置的先看」的扫读习惯。
  // 兜底用 deadlineTimeMillis / taskPublishId，因为不是每条都有
  // publishTimeMillis（缺时间戳的作业排在末尾而不是混进列表中间）。
  //
  // 待交视图不跟着倒序：那里 sortKey 只有截止时间，一条待交作业的紧迫度就是
  // 它的截止时间，两种口径一致。
  const visibleTasks = useMemo(() => {
    const list = showAll ? tasks.entries : tasks.pending;
    const filtered = course
      ? list.filter((t) => t.courseName === course)
      : list;
    if (!showAll) {
      return [...filtered].sort(
        (a, b) => (a.deadlineTimeMillis ?? 0) - (b.deadlineTimeMillis ?? 0),
      );
    }
    const publishMs = (t) =>
      t.publishTimeMillis ?? t.deadlineTimeMillis ?? null;
    return [...filtered].sort((a, b) => {
      const pa = publishMs(a);
      const pb = publishMs(b);
      // 有时间戳的在前；两条都缺时退回 ID 兜底，保证顺序稳定不抖动。
      if (pa == null && pb == null)
        return (b.taskPublishId ?? 0) - (a.taskPublishId ?? 0);
      if (pa == null) return 1;
      if (pb == null) return -1;
      if (pb !== pa) return pb - pa;
      return (b.taskPublishId ?? 0) - (a.taskPublishId ?? 0);
    });
  }, [tasks.entries, tasks.pending, showAll, course]);

  // 作业按「现在该不该处理」分桶，而不是一条平铺到底。
  // 视觉层级只靠分组标题、左边条、底色和透明度体现，不动字号：
  // 逾期红、24 小时内的黄、普通待交中性、已交/已确认压暗。
  // now 为 null 时（SSR 首帧）只按 ifTimeout 粗分，避免 hydration 串行。
  const bucketOf = (task, nowMs) => {
    const status = task.doTaskStatus;
    if (status === '已交' || status === '已确认') return 'done';
    if (status === '待修改') return 'modify';
    if (status !== '未交') return 'todo';
    if (nowMs == null) return task.ifTimeout ? 'overdue' : 'todo';
    const ms = task.deadlineTimeMillis;
    if (ms && ms <= nowMs) return 'overdue';
    if (ms && ms - nowMs <= 86400000) return 'soon';
    return 'todo';
  };

  // 每个桶保留 visibleTasks 已有的顺序（push 本身就是保序的），不再按截止
  // 时间重排一遍。原来这里重排会把上面 visibleTasks 定的发布顺序覆盖掉：
  // 分组是给人看的语义分层，组内顺序该跟列表口径一致，否则「按发布时间排」
  // 在有分组的界面上根本看不出来。
  const groups = useMemo(() => {
    const buckets = { overdue: [], soon: [], todo: [], modify: [], done: [] };
    for (const task of visibleTasks)
      buckets[bucketOf(task, now?.getTime())].push(task);
    return buckets;
  }, [visibleTasks, now]);

  // 作业行「一个接一个」入场的全局序号：跨组不重置，视觉上从第一条到
  // 最后一条依次上移，而不是四个组各自从 0 数。
  const rowOrder = useMemo(() => {
    const order = new Map();
    let cursor = 0;
    for (const group of TASK_GROUPS) {
      for (const task of groups[group.key]) {
        order.set(task.taskPublishId ?? task.taskId, cursor);
        cursor += 1;
      }
    }
    return order;
  }, [groups]);
  // 顶部统计条：按四分类各数一遍（和卡片徽章同一套 taskStatus 判定），
  // 不掺收没被筛选器收紧的 pending 集合，数字随时和下面的分组对得上。
  // now 为 null（SSR 首帧）时徽章只按 doTaskStatus 粗分，统计条同步粗分,
  // 不会和水合后的数字打架。
  const statusCounts = useMemo(() => {
    const counts = { 待交作业: 0, 即将截止: 0, 待修改: 0, 已逾期: 0 };
    const ms = now ? now.getTime() : null;
    for (const t of tasks.entries) {
      const label = taskStatus(t, ms).label;
      if (label in counts) counts[label] += 1;
    }
    return counts;
  }, [tasks.entries, now]);

  // 提交页左侧的「作业对照」：跟随 taskId 变化拉详情接口，把这条作业的要求
  // 和原附件拿回来放在表单旁边，边看边填。输入时 350ms 防抖，避免每敲一个
  // 字符就发一次请求；任务 ID 为空时不拉。
  const [taskDetail, setTaskDetail] = useState({
    loading: false,
    data: null,
    error: null,
  });
  useEffect(() => {
    const id = String(form.taskId || '').trim();
    if (!id) {
      setTaskDetail({ loading: false, data: null, error: null });
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setTaskDetail((s) => ({ ...s, loading: true }));
      fetch(`/api/yungu/task/${encodeURIComponent(id)}`, { cache: 'no-store' })
        .then(async (res) => {
          const json = await res.json().catch(() => ({}));
          if (cancelled) return;
          if (!res.ok) {
            setTaskDetail({
              loading: false,
              data: null,
              error: json.message || `HTTP ${res.status}`,
            });
          } else {
            setTaskDetail({ loading: false, data: json, error: null });
          }
        })
        .catch((err) => {
          if (!cancelled)
            setTaskDetail({ loading: false, data: null, error: err.message });
        });
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [form.taskId]);

  const sessionValid = tasks.status?.sessionValid !== false;

  const pickTask = (task) => {
    changeTab('submit');
    setResult(null);
    setForm({ taskId: String(task.taskPublishId ?? ''), text: '', files: [] });
  };

  // 提交页里点「待交作业」列表条目：只填 ID，不清空已经打好的文字和附件。
  // 不同 tab 的 pickTask 是从列表页跳过来的「新起一单」，两者语义不同。
  const fillTask = (task) => {
    setResult(null);
    setForm((f) => ({ ...f, taskId: String(task.taskPublishId ?? '') }));
  };

  // 附件是累加的，不是替换：连续选两次、或者先点选再拖拽，之前选的都还在。
  // 官方前端用 antd Upload 的 `multiple`，每次 onChange 都往 fileList 上追加，
  // 并按 antd 分配的 uid 去重 —— uid 每次选文件都会变，所以同名但不同来源的
  // 两个文件在官方那边是分开传的。我们没有 uid，就用 name+size+lastModified
  // 当稳定键：既能挡住「同一个文件被连点两次选进来」，又不会误吞不同目录下的
  // 同名文件（那两个 lastModified 通常不同）。和平台一致，不在这里改名。
  const handleFiles = (fileList) => {
    const incoming = Array.from(fileList || []);
    if (incoming.length === 0) return;
    setForm((f) => {
      const key = (file) => `${file.name}:${file.size}:${file.lastModified}`;
      const seen = new Set(f.files.map(key));
      const merged = [...f.files];
      for (const file of incoming) {
        const k = key(file);
        if (seen.has(k)) continue;
        seen.add(k);
        merged.push(file);
      }
      return { ...f, files: merged };
    });
  };

  const removeFileByKey = (key) =>
    setForm((f) => ({
      ...f,
      files: f.files.filter(
        (x) => `${x.name}:${x.size}:${x.lastModified}` !== key,
      ),
    }));

  const clearFiles = () => setForm((f) => ({ ...f, files: [] }));

  // 删除时的粒子消散。dissolve 存「正被消散的元素 key + 包围盒」；粒子盖一层
  // fixed 覆盖层（视觉），真实删除由 setTimeout 收尾（状态），两者同一节奏。
  // 尊重系统「减少动态」：直接删，不发粒子也不延迟。
  const [dissolve, setDissolve] = useState(null);
  const filesBoxRef = useRef(null);

  const accentColor = () => {
    if (typeof document === 'undefined') return '#d4d4d4';
    return (
      getComputedStyle(document.documentElement)
        .getPropertyValue('--accent')
        .trim() || '#d4d4d4'
    );
  };

  // 单个附件删除：行本体先「化掉」（row-dissolve），粒子从其包围盒散开，
  // 放完动画再从 state 里真正移除。延迟一个固定时长，不抢跑。
  const onRemoveFile = (e, file) => {
    // 缩略图嵌在可点击的虚线框里，点「移除」不能冒泡成打开文件选择器
    e.stopPropagation();
    const li = e.currentTarget.closest('li');
    const rect = li ? li.getBoundingClientRect() : null;
    const key = `${file.name}:${file.size}:${file.lastModified}`;
    if (!rect || reducedMotion()) {
      removeFileByKey(key);
      return;
    }
    setDissolve({ key, rect: rect.toJSON() });
    window.setTimeout(() => {
      removeFileByKey(key);
      setDissolve((d) => (d && d.key === key ? null : d));
    }, 980);
  };

  // 「全部清空」：对附件清单整块做一次爆发，稍后清空。
  const onClearFiles = (e) => {
    // 同上：不能冒泡成打开文件选择器
    e.stopPropagation();
    if (reducedMotion() || form.files.length === 0) {
      clearFiles();
      return;
    }
    const rect = filesBoxRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) {
      clearFiles();
      return;
    }
    setDissolve({ key: '__clear__', rect: rect.toJSON() });
    window.setTimeout(() => {
      clearFiles();
      setDissolve(null);
    }, 980);
  };

  const totalBytes = useMemo(
    () => form.files.reduce((sum, file) => sum + (Number(file.size) || 0), 0),
    [form.files],
  );

  const handleSubmit = async (event) => {
    event.preventDefault();
    setConfirmOpen(true);
  };

  const doSubmit = async () => {
    const files = form.files;
    setSubmitting(true);
    setResult(null);
    try {
      const body = new FormData();
      body.append('taskId', form.taskId);
      body.append('text', form.text);
      files.forEach((file) => body.append('files', file));
      const res = await fetch('/api/yungu/submit', {
        method: 'POST',
        cache: 'no-store',
        body,
      });
      const payload = await res.json();
      setResult(payload);
      // 成功时不立刻关弹窗：让 SubmitReviewDialog 切成成功态、显示回执，
      // 停留一会儿后由它自己触发关闭，这样退场动画才跑得完。失败同理 ——
      // 弹窗留着，用户能立刻看到原因并重试，而不是弹窗消失、错误信息
      // 飘到表单下方那个不起眼的位置。
    } catch (err) {
      setResult({ ok: false, error: err.message });
    } finally {
      setSubmitting(false);
    }
  };

  // 当前「作业对照」命中的作业。平台只在教师关闭「学生上传附件」开关
  // （needEnclosure=false）、作业仍待交、且未过期时，才允许直接标记为已交。
  // 这里据此决定「标记为已提交」按钮出不出现；服务端路由会再校验一遍。
  const markTask = taskDetail.data?.task ?? null;
  const canMarkSubmitted =
    !!markTask &&
    markTask.needEnclosure === false &&
    markTask.doTaskStatus === '未交' &&
    markTask.over !== true;

  const doMarkSubmitted = async () => {
    const id = String(markTask?.taskPublishId ?? form.taskId ?? '').trim();
    if (!id) {
      setMarkResult({ ok: false, error: '缺少任务 ID' });
      return;
    }
    setMarking(true);
    setMarkResult(null);
    try {
      const res = await fetch(
        `/api/yungu/task/${encodeURIComponent(id)}/mark-submitted`,
        { method: 'POST', cache: 'no-store' },
      );
      const payload = await res.json().catch(() => ({}));
      if (payload.ok) {
        setMarkResult({
          ok: true,
          message: payload.message || '已标记为已提交',
        });
        // 平台侧状态要等下次采集才回来，先在本地把这条置为已交：按钮随之
        // 消失，作业列表的分组和待交角标也立刻对上，不必等 10 分钟。
        setTaskDetail((s) =>
          s.data?.task
            ? {
                ...s,
                data: {
                  ...s.data,
                  task: { ...s.data.task, doTaskStatus: '已交' },
                },
              }
            : s,
        );
        setTasks((prev) => {
          if (!Array.isArray(prev?.entries)) return prev;
          const entries = prev.entries.map((t) =>
            String(t.taskPublishId ?? t.taskId ?? '') === id
              ? { ...t, doTaskStatus: '已交', doTaskStatusId: 4 }
              : t,
          );
          const pending = entries.filter(
            (t) => t.doTaskStatus === '未交' || t.doTaskStatus === '待修改',
          );
          return { ...prev, entries, pending };
        });
      } else {
        setMarkResult({
          ok: false,
          error: payload.message || payload.error || `HTTP ${res.status}`,
        });
      }
    } catch (err) {
      setMarkResult({ ok: false, error: err.message });
    } finally {
      setMarking(false);
    }
  };

  const dayEntries = (day) =>
    showAll ? day.entries : day.entries.filter((e) => e.isCourse);

  // 只渲染「今天起」的天，并按日期升序 —— 今天因此永远在最上面。
  //
  // 采集器每天 09:00 刷快照，在那之前页面拿的还是昨天那份、里面带着一整个
  // 已过去的周。这里再滤一次就是为了这个窗口：否则用户每天早上第一眼看到的
  // 是昨天的课。快照里的天本来已是「今天起」，重复过滤是幂等的。
  //
  // date 缺失的老快照不丢，只是排到最后 —— 判不出它是不是已经过去，
  // 宁可多显示一个（而且必定是空日）也不要崩在这里。
  const shown = useMemo(() => {
    const days = Array.isArray(schedule.days) ? schedule.days : [];
    const visible = today
      ? days
          .filter((d) => (typeof d?.date === 'string' ? d.date >= today : true))
          .sort((a, b) =>
            (a?.date ?? '9999-12-31').localeCompare(b?.date ?? '9999-12-31'),
          )
      : days;
    const entriesOf = (d) => (Array.isArray(d?.entries) ? d.entries : []);
    return {
      days: visible,
      total: visible.reduce((sum, d) => sum + entriesOf(d).length, 0),
      courses: visible.reduce(
        (sum, d) => sum + entriesOf(d).filter((e) => e.isCourse).length,
        0,
      ),
      from: visible[0]?.date ?? null,
      to: visible[visible.length - 1]?.date ?? null,
    };
  }, [schedule.days, today]);

  return (
    <div data-page="yungu" className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-headline-lg font-bold tracking-tight text-[var(--text-primary)]">
          云谷小课堂
          <span className="ml-2 align-middle text-label-md font-normal text-[var(--text-tertiary)]">
            {tasks.fetchedAt
              ? `数据更新于 ${formatTime(tasks.fetchedAt)}`
              : '尚未同步'}
            {lastSync ? ` · 页面刷新 ${lastSync}` : ''}
          </span>
        </h1>
        <button
          type="button"
          onClick={handleRefresh}
          disabled={refreshing}
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-card)] px-3 py-1.5 text-label-md font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
        >
          <span
            className={
              refreshing ? 'inline-block animate-spin' : 'inline-block'
            }
          >
            ⟳
          </span>
          {refreshing ? '同步中' : '刷新'}
        </button>
      </header>

      {!sessionValid && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3.5 text-body-md leading-relaxed text-amber-200">
          云谷会话已失效，请在浏览器重新登录后更新 ~/.yungu/session.json。
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-[var(--error)]/30 bg-[var(--error)]/10 px-4 py-3.5 text-body-md leading-relaxed text-[var(--error-strong)]">
          {error}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {tab === 'schedule' ? (
          <>
            <Stat value={schedule.courses} label="本周课时" />
            <Stat value={shown.total} label="安排总数" />
            <Stat value={schedule.days.length} label="有课天数" />
            <Stat
              value={
                shown.from
                  ? `${shown.from.slice(5)} ~ ${shown.to.slice(5)}`
                  : '—'
              }
              label="课表区间"
            />
          </>
        ) : (
          <>
            <Stat
              value={statusCounts['待交作业']}
              label="待交作业"
              tone={statusCounts['待交作业'] ? 'accent' : 'default'}
            />
            <Stat
              value={statusCounts['即将截止']}
              label="即将截止"
              tone={statusCounts['即将截止'] ? 'warn' : 'default'}
            />
            <Stat
              value={statusCounts['待修改']}
              label="待修改"
              tone={statusCounts['待修改'] ? 'modify' : 'default'}
            />
            <Stat
              value={statusCounts['已逾期']}
              label="已逾期"
              tone={statusCounts['已逾期'] ? 'danger' : 'default'}
            />
          </>
        )}
      </div>

      <nav className="flex gap-1 border-b border-[var(--border)]">
        {TABS.map((item) => {
          const active = tab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => changeTab(item.key)}
              className={[
                'relative -mb-px flex items-center gap-1.5 rounded-t-md border-b-2 px-4 py-2.5 text-body-lg font-medium',
                active
                  ? 'border-[var(--accent)] bg-[var(--accent-muted)] text-[var(--text-primary)]'
                  : 'border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
              ].join(' ')}
            >
              {item.label}
              {item.key === 'tasks' && tasks.pending.length > 0 && (
                <span className="rounded-full bg-red-600 px-1.5 py-0.5 text-label-sm font-semibold leading-tight text-white">
                  {tasks.pending.length}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {loading && tasks.entries.length === 0 && (
        <p className="text-body-lg text-[var(--text-secondary)]">加载中…</p>
      )}

      {/* key={tab} 让切标签时整块换 DOM；className 按切换方向包一层纯 CSS 侧滑：
       往右切从右侧滑入、往左切从左侧滑入，任何浏览器都生效。 */}
      <div
        key={tab}
        className={
          slideDir === 'fwd'
            ? 'animate-slide-in-right'
            : 'animate-slide-in-left'
        }
      >
        {tab === 'tasks' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="inline-flex overflow-hidden rounded-md border border-[var(--border)]">
                <button
                  type="button"
                  onClick={() => setShowAll(false)}
                  className={[
                    'px-3 py-1.5 text-label-md font-medium transition-colors',
                    !showAll
                      ? 'bg-[var(--accent)] text-[var(--text-inverse)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                  ].join(' ')}
                >
                  待交 {tasks.pending.length}
                </button>
                <button
                  type="button"
                  onClick={() => setShowAll(true)}
                  className={[
                    'border-l border-[var(--border)] px-3 py-1.5 text-label-md font-medium transition-colors',
                    showAll
                      ? 'bg-[var(--accent)] text-[var(--text-inverse)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                  ].join(' ')}
                >
                  全部 {tasks.total}
                </button>
              </div>
              <select
                value={course}
                onChange={(e) => setCourse(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-[var(--surface-card)] px-3 py-2 text-label-md text-[var(--text-primary)]"
              >
                <option value="">全部课程</option>
                {courses.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </div>

            {visibleTasks.length === 0 && (
              <p className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-6 text-center text-body-lg text-[var(--text-secondary)]">
                没有符合条件的作业。
              </p>
            )}

            <div className="space-y-6">
              {TASK_GROUPS.filter((g) => groups[g.key].length > 0).map((g) => (
                <section key={g.key} className="space-y-2.5">
                  <div className="flex items-center gap-2">
                    <span className={`h-1.5 w-1.5 rounded-full ${g.dot}`} />
                    <h3
                      className={`text-label-md font-semibold tracking-wide ${g.tone}`}
                    >
                      {g.title}
                    </h3>
                    <span className="text-label-sm tabular-nums text-[var(--text-tertiary)]">
                      {groups[g.key].length}
                    </span>
                  </div>
                  <div className="space-y-2.5">
                    {groups[g.key].map((task) => (
                      <TaskRow
                        key={task.taskPublishId ?? task.taskId}
                        task={task}
                        tone={g.key}
                        now={now}
                        retentionDays={tasks.retentionDays}
                        onPick={pickTask}
                        onOpenDetail={openDetail}
                        enterDelay={staggerFor(
                          rowOrder.get(task.taskPublishId ?? task.taskId),
                        )}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          </div>
        )}

        {tab === 'schedule' && (
          <div className="space-y-5">
            <NowClassBanner
              info={now ? computeNowClass(schedule, now) : null}
              now={now}
            />

            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="text-label-md text-[var(--text-secondary)]">
                <span className="font-medium text-[var(--text-primary)]">
                  {shown.from ?? schedule.weekStart} ~{' '}
                  {shown.to ?? schedule.weekEnd}
                </span>
                <span className="ml-2.5 text-[var(--text-tertiary)]">
                  {shown.courses} 节课 · {shown.total} 项安排
                </span>
              </div>
              <div className="inline-flex overflow-hidden rounded-md border border-[var(--border)]">
                <button
                  type="button"
                  onClick={() => setShowAll(false)}
                  className={[
                    'px-3 py-1.5 text-label-md font-medium transition-colors',
                    !showAll
                      ? 'bg-[var(--accent)] text-[var(--text-inverse)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                  ].join(' ')}
                >
                  只看课程
                </button>
                <button
                  type="button"
                  onClick={() => setShowAll(true)}
                  className={[
                    'border-l border-[var(--border)] px-3 py-1.5 text-label-md font-medium transition-colors',
                    showAll
                      ? 'bg-[var(--accent)] text-[var(--text-inverse)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                  ].join(' ')}
                >
                  全部安排
                </button>
              </div>
            </div>

            {shown.days.length === 0 && (
              <p className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-6 text-center text-body-lg text-[var(--text-secondary)]">
                暂无课表数据。
              </p>
            )}

            {shown.days.map((day, dayIndex) => {
              const entries = dayEntries(day);
              const courseCount = day.entries.filter((e) => e.isCourse).length;
              const isToday = day.date === today;
              return (
                <section
                  key={day.dayIndex}
                  className={[
                    'animate-rise-in overflow-hidden rounded-lg border bg-[var(--surface-card)]',
                    isToday
                      ? 'border-[var(--accent)]'
                      : 'border-[var(--border)]',
                  ].join(' ')}
                  style={{ animationDelay: `${dayIndex * 80}ms` }}
                >
                  <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--surface-container-low)] px-4 py-2.5">
                    <div className="flex items-center gap-2.5">
                      <span className="text-title-md font-semibold text-[var(--text-primary)]">
                        {day.dayName}
                      </span>
                      {isToday && (
                        <span className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-label-sm font-semibold leading-tight text-[var(--text-inverse)]">
                          今天
                        </span>
                      )}
                    </div>
                    <span className="text-label-md tabular-nums text-[var(--text-tertiary)]">
                      {day.date} · {courseCount} 节
                    </span>
                  </div>

                  {entries.length === 0 ? (
                    <p className="px-5 py-6 text-center text-label-md text-[var(--text-tertiary)]">
                      无安排
                    </p>
                  ) : (
                    <ol className="relative px-4 py-2">
                      <span
                        aria-hidden
                        className="absolute bottom-4 left-[4.9rem] top-4 w-px bg-[var(--border)]"
                      />
                      {entries.map((entry, index) => {
                        const tint = subjectTint(entry.color);
                        return (
                          <li
                            key={`${entry.startTime}-${index}`}
                            className="relative flex items-center gap-3 py-1.5"
                          >
                            <span className="w-[4.25rem] shrink-0 text-right text-label-md tabular-nums text-[var(--text-secondary)]">
                              {entry.start}
                            </span>
                            <span className="relative z-10 flex shrink-0 items-center gap-1.5">
                              <span
                                className={
                                  tint
                                    ? 'subject-dot h-2.5 w-2.5 rounded-full ring-4 ring-[var(--surface-card)]'
                                    : 'h-2.5 w-2.5 rounded-full bg-[var(--outline-variant)] ring-4 ring-[var(--surface-card)]'
                                }
                                style={tint ?? undefined}
                              />
                            </span>
                            <span
                              className={[
                                'min-w-0 flex-1 rounded-md px-2.5 py-1 text-body-lg',
                                entry.isCourse && tint
                                  ? 'subject-chip font-semibold'
                                  : entry.isCourse
                                    ? 'font-semibold text-[var(--text-primary)]'
                                    : 'text-[var(--text-secondary)]',
                              ].join(' ')}
                              style={
                                entry.isCourse ? (tint ?? undefined) : undefined
                              }
                            >
                              {entry.name}
                            </span>
                            {entry.location && (
                              <span className="shrink-0 text-label-sm tabular-nums text-[var(--text-secondary)]">
                                @{entry.location}
                              </span>
                            )}
                            {entry.period ? (
                              <span className="shrink-0 rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 text-label-sm tabular-nums text-[var(--text-secondary)]">
                                第 {entry.period} 节
                              </span>
                            ) : entry.scheduleType ? (
                              <span className="shrink-0 text-label-sm text-[var(--text-tertiary)]">
                                {TYPE_LABELS[entry.scheduleType] ?? ''}
                              </span>
                            ) : null}
                            {entry.end && (
                              <span className="shrink-0 text-label-sm tabular-nums text-[var(--text-tertiary)]">
                                –{entry.end}
                              </span>
                            )}
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </section>
              );
            })}
          </div>
        )}

        {tab === 'submit' && (
          <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            <div className="order-2 space-y-4 lg:order-1 lg:min-w-0">
              <TaskBrief detail={taskDetail} now={now} />
            </div>
            <form
              onSubmit={handleSubmit}
              className="order-1 space-y-4 lg:order-2 lg:min-w-0"
            >
              <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] p-5">
                <div className="space-y-4">
                  <div>
                    <label
                      htmlFor="taskId"
                      className="mb-2 block text-label-md font-medium text-[var(--text-secondary)]"
                    >
                      任务 ID（taskPublishId）
                    </label>
                    <TaskIdPickerInput
                      value={form.taskId}
                      onChange={(e) =>
                        setForm({ ...form, taskId: e.target.value })
                      }
                      pending={tasks.pending}
                      onPick={fillTask}
                      now={now}
                      placeholder="从作业列表点「去提交」自动填入，或点右侧箭头选择"
                    />
                  </div>

                  <div>
                    <span className="mb-2 block text-label-md font-medium text-[var(--text-secondary)]">
                      附件
                    </span>
                    <div
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragOver(true);
                      }}
                      onDragLeave={() => setDragOver(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragOver(false);
                        handleFiles(e.dataTransfer.files);
                      }}
                      onClick={() => fileRef.current?.click()}
                      className={[
                        'cursor-pointer rounded-lg border-2 border-dashed px-4 py-6 text-center transition-[border-color,background-color,transform] duration-300 ease-[var(--ease-in-out-soft)]',
                        dragOver
                          ? 'scale-[1.01] border-[var(--accent)] bg-[var(--accent-muted)]'
                          : 'border-[var(--border)] hover:border-[var(--border-hover)]',
                      ].join(' ')}
                    >
                      <input
                        ref={fileRef}
                        type="file"
                        multiple
                        className="hidden"
                        onChange={(e) => {
                          handleFiles(e.target.files);
                          // 清空 value，否则删掉一个附件后再选同一个文件，
                          // change 事件因为 value 没变而不触发，看起来像失灵。
                          e.target.value = '';
                        }}
                      />
                      {form.files.length > 0 && (
                        <div className="mb-3 border-t border-[var(--border)] pt-3">
                          <div className="mb-1.5 flex items-baseline justify-between gap-2 text-label-sm">
                            <span className="tabular-nums text-[var(--text-secondary)]">
                              {form.files.length} 个附件 · 合计{' '}
                              {formatBytes(totalBytes)}
                            </span>
                            <button
                              type="button"
                              onClick={onClearFiles}
                              className="shrink-0 text-[var(--text-tertiary)] underline underline-offset-4 transition-colors hover:text-[var(--error-strong)]"
                            >
                              全部清空
                            </button>
                          </div>
                          <ul
                            ref={filesBoxRef}
                            className="grid grid-cols-3 gap-1.5 sm:grid-cols-4 md:grid-cols-5"
                          >
                            {form.files.map((file) => {
                              const oversize = file.size > MAX_ATTACHMENT_BYTES;
                              const key = `${file.name}:${file.size}:${file.lastModified}`;
                              const dissolving =
                                dissolve && dissolve.key === key;
                              return (
                                <li
                                  // key 用内容指纹而不是下标：删除中间一项后，后面几项
                                  // 的下标会整体前移，用下标当 key 会让 React 复用错行，
                                  // 出现「删掉 A，结果 B 的名字不见了」这种显示串行。
                                  key={key}
                                  className={[
                                    'animate-rise-in group relative overflow-hidden rounded-md border border-[var(--border)] bg-[var(--bg-elevated)] text-left',
                                    dissolving ? 'row-dissolve' : '',
                                  ].join(' ')}
                                >
                                  <div className="relative h-16 w-full">
                                    <FileThumb file={file} />
                                    {oversize && (
                                      <span
                                        className="absolute left-1 top-1 rounded bg-[var(--error)] px-1 py-0.5 text-label-sm font-medium text-white"
                                        title="超 800MB"
                                      >
                                        超
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex items-center justify-between gap-1 px-1.5 py-1">
                                    <span
                                      className="min-w-0 flex-1 truncate text-label-sm text-[var(--text-primary)]"
                                      title={file.name}
                                    >
                                      {file.name}
                                    </span>
                                    <span className="shrink-0 tabular-nums text-label-sm text-[var(--text-tertiary)]">
                                      {formatBytes(file.size)}
                                    </span>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={(e) => onRemoveFile(e, file)}
                                    aria-label={`移除附件 ${file.name}`}
                                    title="移除"
                                    className="absolute right-1 top-1 rounded-full bg-black/55 p-0.5 text-body-lg leading-none text-white opacity-0 transition-opacity group-hover:opacity-100"
                                  >
                                    ×
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}
                      <p className="mt-4 text-body-lg text-[var(--text-secondary)]">
                        拖拽文件到此处，或
                        <span className="font-medium text-[var(--text-primary)] underline underline-offset-4">
                          点击选择
                        </span>
                      </p>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="text"
                      className="mb-2 block text-label-md font-medium text-[var(--text-secondary)]"
                    >
                      文字内容
                    </label>
                    <textarea
                      id="text"
                      value={form.text}
                      onChange={(e) =>
                        setForm({ ...form, text: e.target.value })
                      }
                      rows={7}
                      placeholder="请输入要提交的内容"
                      className="w-full resize-y rounded-md border border-[var(--border)] bg-[var(--background)] px-3.5 py-2.5 text-body-lg leading-relaxed outline-none transition-colors focus:border-[var(--border-focus)]"
                    />
                    <div className="mt-2 text-right text-label-sm tabular-nums text-[var(--text-tertiary)]">
                      {form.text.length} 字
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="submit"
                      disabled={submitting}
                      className="rounded-md bg-[var(--error-strong)] px-6 py-2.5 text-body-lg font-medium text-[var(--text-inverse)] transition-colors hover:opacity-90 disabled:opacity-60"
                    >
                      {submitting ? '提交中…' : '确认提交到云谷'}
                    </button>
                    {canMarkSubmitted && (
                      <button
                        type="button"
                        onClick={() => {
                          setMarkResult(null);
                          setMarkConfirmOpen(true);
                        }}
                        disabled={marking}
                        className="rounded-md border border-[var(--border)] bg-[var(--surface-card)] px-5 py-2.5 text-body-lg font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-hover)] hover:bg-[var(--bg-hover)] disabled:opacity-60"
                      >
                        标记为已提交
                      </button>
                    )}
                    {result && (
                      <span
                        className={`text-label-md ${result.ok ? 'text-[var(--success)]' : 'text-[var(--error-strong)]'}`}
                      >
                        {result.ok
                          ? result.message
                          : `提交失败：${result.error}`}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </form>
          </div>
        )}
      </div>

      {/* Dialog 必须常驻挂载：Dialog 自己管退场动画，条件渲染会让它在
          cond 变 false 的瞬间被卸载，动画被跳过。 */}
      <SubmitReviewDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={doSubmit}
        taskId={form.taskId}
        text={form.text}
        files={form.files}
        totalBytes={totalBytes}
        submitting={submitting}
        // 关键：回执只在弹窗还开着的时候生效。关窗时 result 会被清掉，
        // 若不带上 confirmOpen 这层判断，退场动画那 180ms 面板还在屏幕上，
        // 内容却已经闪回「确认提交作业」—— 用户会看到成功提示突然变成
        // 确认框，第二次点提交就真发出去了。
        successMessage={result?.ok ? result.message : null}
        errorMessage={result && !result.ok ? result.error || '未知错误' : null}
        onClosed={() => {
          // 退场播完再清回执。放在 onClose 里一起清会赶在动画前面，
          // 下次打开弹窗也就看不到上一次的「已提交」了。
          setResult(null);
        }}
      />

      <MarkSubmittedDialog
        open={markConfirmOpen}
        onClose={() => setMarkConfirmOpen(false)}
        onConfirm={doMarkSubmitted}
        taskTitle={markTask?.title ?? ''}
        marking={marking}
        successMessage={markResult?.ok ? markResult.message : null}
        errorMessage={
          markResult && !markResult.ok ? markResult.error || '未知错误' : null
        }
        onClosed={() => setMarkResult(null)}
      />

      {dissolve && (
        <ParticleDissolve
          key={dissolve.key}
          rect={dissolve.rect}
          color={accentColor()}
        />
      )}
    </div>
  );
}
