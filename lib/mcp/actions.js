/**
 * lib/mcp/actions.js — Whitelist of gated write actions.
 *
 * This file is intentionally *light*: it only carries metadata (title,
 * argument schema, summary builder, executor name). The heavy executor
 * implementations live in `./actionExecutors.js` and are loaded lazily at
 * execution time by the browser-only decision route. Keeping heavy imports
 * out of here means the MCP route and unit tests can load the whitelist
 * without pulling in Prisma / dws / pg.
 *
 * An action is executed via `/api/actions/decision`: the browser's
 * ActionAutoRun notification approves it automatically after a 2-second
 * grace window unless the human rejects it. The MCP surface exposes exactly
 * `workdash_action_prepare`; there is no MCP tool that can execute an action
 * directly.
 */

import {
  hasRecurrence,
  validateIsoInstant,
  validateRecurrence,
} from '@/lib/dingtalk/calendarRules';

const required = (names, props) => ({ ...props, required: names });

const TASK_STATUS = ['Proposed', 'Todo', 'Doing', 'Done', 'Archived'];
const TASK_PRIORITY = ['High', 'Medium', 'Low'];
const IDEA_STATUS = [
  'Backburner',
  'Exploring',
  'In Progress',
  'Done',
  'Abandoned',
];
const IDEA_SCORE = ['High', 'Medium', 'Low'];

/**
 * 循环规则必须 pattern+range 全量传：钉钉没有 thisEventOnly /
 * thisAndFollowing 的局部修改语义，缺字段会被服务端覆盖成残缺规则。
 */
const RECURRENCE_SCHEMA = {
  type: 'object',
  description:
    '完整循环规则（可选）。一旦提供就必须是全量 pattern+range：type + interval + rangeType，' +
    '以及类型对应字段（weekly/relativeMonthly 要 daysOfWeek，absoluteMonthly/absoluteYearly 要 dayOfMonth，' +
    'relativeMonthly 要 index；rangeType=endDate 要 endDate，numbered 要 count）。只改一部分会被拒绝。',
  properties: {
    type: {
      type: 'string',
      enum: ['daily', 'weekly', 'absoluteMonthly', 'relativeMonthly', 'absoluteYearly'],
      description: '循环类型',
    },
    interval: { type: 'number', description: '循环间隔，必须 > 0' },
    daysOfWeek: {
      type: 'array',
      items: { type: 'string' },
      description: 'weekly / relativeMonthly 必填，如 ["monday","wednesday"]',
    },
    dayOfMonth: { type: 'number', description: 'absoluteMonthly / absoluteYearly 必填，1-31' },
    index: {
      type: 'string',
      enum: ['first', 'second', 'third', 'fourth', 'last'],
      description: 'relativeMonthly 必填：每月第几周',
    },
    firstDayOfWeek: {
      type: 'string',
      enum: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'],
      description: '一周起始日，默认 sunday',
    },
    rangeType: {
      type: 'string',
      enum: ['noEnd', 'endDate', 'numbered'],
      description: '循环范围',
    },
    endDate: { type: 'string', description: 'rangeType=endDate 必填，带时区偏移的 ISO-8601' },
    count: { type: 'number', description: 'rangeType=numbered 必填，循环次数 > 0' },
  },
};

const ATTENDEE_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  description: '参会人 userId 列表（不是姓名；最多 500 人）',
};

const ROOM_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  description:
    '会议室 roomId 列表，必须来自 calendar_dingtalk_suggest_rooms 的返回；不能传名称，location 文本也不等于订房。',
};

function validateEventTimes(args) {
  const errors = [];
  if (args.start !== undefined) {
    const error = validateIsoInstant(args.start, 'start');
    if (error) errors.push(error);
  }
  if (args.end !== undefined) {
    const error = validateIsoInstant(args.end, 'end');
    if (error) errors.push(error);
  }
  if (
    args.start !== undefined &&
    args.end !== undefined &&
    !errors.length &&
    Date.parse(args.end) <= Date.parse(args.start)
  ) {
    errors.push('end 必须晚于 start');
  }
  return errors;
}

export const ACTIONS = {
  'calendar.create': {
    title: '创建日历事件',
    executor: 'executeCalendarCreate',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'start'],
      properties: {
        summary: { type: 'string', description: '事件标题' },
        start: {
          type: 'string',
          description:
            '开始：定时刻带显式时区偏移(如 2026-09-30T14:00:00+08:00)；整天事件用 YYYY-MM-DD 并置 allDay=true',
        },
        end: {
          type: 'string',
          description: '结束（可选，同上规则）；缺省为 1 小时（整天 1 天）',
        },
        allDay: { type: 'boolean', description: '是否整天事件' },
        description: { type: 'string', description: '详细说明' },
        location: { type: 'string', description: '地点' },
      },
    },
    summarize(args) {
      return args.allDay
        ? `整天事件「${args.summary}」（${args.start}）`
        : `事件「${args.summary}」（${args.start}${args.end ? ` ~ ${args.end}` : ''}）`;
    },
  },
  'calendar.update': {
    title: '修改日历事件',
    executor: 'executeCalendarUpdate',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['uid'],
      properties: {
        uid: { type: 'string', description: '本地事件 uid（非 local: 前缀）' },
        summary: { type: 'string', description: '新标题' },
        start: {
          type: 'string',
          description:
            '新开始时间；代表形式切换时必填，并遵守与创建相同的偏移规则',
        },
        end: { type: 'string', description: '新结束时间（可选）' },
        allDay: { type: 'boolean', description: '切换为整天/定时' },
        description: {
          type: ['string', 'null'],
          description: '新说明，null 可清空',
        },
        location: {
          type: ['string', 'null'],
          description: '新地点，null 可清空',
        },
      },
    },
    summarize(args) {
      const changes = [
        'summary',
        'start',
        'end',
        'allDay',
        'description',
        'location',
      ]
        .filter((k) => args[k] !== undefined)
        .map((k) => `${k}=${JSON.stringify(args[k])}`)
        .join(', ');
      return `修改事件 ${args.uid}：${changes}`;
    },
  },
  'calendar.delete': {
    title: '删除本地日历事件',
    executor: 'executeCalendarDelete',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['uid'],
      properties: {
        uid: {
          type: 'string',
          description:
            '本地事件 uid（非 local: 前缀），只删 Agent 创建的本地事件，不动 CalDAV',
        },
      },
    },
    summarize(args) {
      return `删除本地日历事件 ${args.uid}`;
    },
  },
  'calendar.dingtalk_create': {
    title: '创建钉钉日程',
    executor: 'executeDingtalkCalendarCreate',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'start'],
      properties: {
        title: { type: 'string', description: '日程标题' },
        start: {
          type: 'string',
          description: '开始时间，带显式时区偏移的 ISO-8601，如 2026-09-30T14:00:00+08:00',
        },
        end: {
          type: 'string',
          description: '结束时间（同上）；缺省为开始后 1 小时',
        },
        timezone: { type: 'string', description: 'IANA 时区，如 Asia/Shanghai' },
        description: { type: 'string', description: '日程描述（≤5000 字）' },
        location: { type: 'string', description: '地点文本（不等于预订会议室）' },
        attendees: ATTENDEE_SCHEMA,
        recurrence: RECURRENCE_SCHEMA,
        rooms: ROOM_SCHEMA,
        calendarId: { type: 'string', description: '日历本 id，默认 primary' },
      },
    },
    validate(args) {
      const errors = [];
      if (!String(args.title ?? '').trim()) errors.push('title 不能为空');
      errors.push(...validateEventTimes(args));
      errors.push(...validateRecurrence(args.recurrence));
      if (
        Array.isArray(args.rooms) &&
        args.rooms.length > 0 &&
        hasRecurrence(args.recurrence) &&
        args.recurrence?.rangeType !== 'endDate'
      ) {
        errors.push(
          '循环日程订会议室必须使用 rangeType=endDate 并给出 endDate；noEnd / numbered 会变成长期预订',
        );
      }
      return errors;
    },
    summarize(args) {
      const range = `${args.start}${args.end ? ` ~ ${args.end}` : '（+1 小时）'}`;
      const extra = [
        args.attendees?.length ? `${args.attendees.length} 位参会人` : '',
        args.rooms?.length ? `${args.rooms.length} 间会议室` : '',
        hasRecurrence(args.recurrence) ? '循环日程' : '',
      ]
        .filter(Boolean)
        .join('，');
      return `创建钉钉日程「${args.title}」（${range}${extra ? `，${extra}` : ''}）`;
    },
  },
  'calendar.dingtalk_update': {
    title: '修改钉钉日程',
    executor: 'executeDingtalkCalendarUpdate',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: {
          type: 'string',
          description:
            '钉钉 eventId；传实例 id 只改那一次，传系列 id 改整个系列/母事件',
        },
        title: { type: 'string', description: '新标题' },
        start: {
          type: 'string',
          description:
            '新开始时间；必须与 end 同时提供，否则会覆盖另一边。把某个实例挪到另一场的日期时服务端不报冲突，两场会挨在一起',
        },
        end: { type: 'string', description: '新结束时间；必须与 start 同时提供' },
        description: { type: ['string', 'null'], description: '新描述' },
        location: { type: ['string', 'null'], description: '新地点文本' },
        timezone: { type: 'string', description: 'IANA 时区' },
        recurrence: RECURRENCE_SCHEMA,
        calendarId: { type: 'string', description: '日历本 id，默认 primary' },
      },
    },
    validate(args) {
      const errors = [];
      if (!String(args.id ?? '').trim()) errors.push('id 不能为空');
      if ((args.start === undefined) !== (args.end === undefined)) {
        errors.push('update 改时间必须 start 和 end 一起给：只给一个会拿新时间覆盖另一边');
      }
      errors.push(...validateEventTimes(args));
      errors.push(...validateRecurrence(args.recurrence));
      const changed = [
        'title',
        'start',
        'description',
        'location',
        'timezone',
        'recurrence',
        'calendarId',
      ].some((key) => args[key] !== undefined);
      if (!changed) errors.push('update 至少要给一个要修改的字段');
      return errors;
    },
    summarize(args) {
      const changes = [
        'title',
        'start',
        'end',
        'description',
        'location',
        'timezone',
        'recurrence',
        'calendarId',
      ]
        .filter((key) => args[key] !== undefined)
        .map((key) =>
          key === 'recurrence'
            ? '循环规则（全量重设）'
            : `${key}=${JSON.stringify(args[key])}`,
        );
      return `修改钉钉日程 ${args.id}：${changes.join(', ')}`;
    },
  },
  'calendar.dingtalk_delete': {
    title: '删除钉钉日程',
    executor: 'executeDingtalkCalendarDelete',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: {
          type: 'string',
          description:
            '钉钉 eventId；删实例只取消那一次，删系列 id 会取消整个系列',
        },
        calendarId: { type: 'string', description: '日历本 id，默认 primary' },
      },
    },
    summarize(args) {
      return `删除钉钉日程 ${args.id}（软删除：列表消失，get 仍返回 cancelled）`;
    },
  },
  'calendar.dingtalk_attendee_add': {
    title: '钉钉日程添加参会人',
    executor: 'executeDingtalkCalendarAttendeeAdd',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['event', 'attendees'],
      properties: {
        event: { type: 'string', description: '钉钉日程 eventId' },
        attendees: ATTENDEE_SCHEMA,
        optional: { type: 'boolean', description: '是否可选参会人，默认否' },
        calendarId: { type: 'string', description: '日历本 id，默认 primary' },
      },
    },
    summarize(args) {
      return `日程 ${args.event} 添加参会人：${(args.attendees || []).join(', ')}`;
    },
  },
  'calendar.dingtalk_attendee_delete': {
    title: '钉钉日程移除参会人',
    executor: 'executeDingtalkCalendarAttendeeDelete',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['event', 'attendees'],
      properties: {
        event: { type: 'string', description: '钉钉日程 eventId' },
        attendees: ATTENDEE_SCHEMA,
        calendarId: { type: 'string', description: '日历本 id，默认 primary' },
      },
    },
    summarize(args) {
      return `日程 ${args.event} 移除参会人：${(args.attendees || []).join(', ')}`;
    },
  },
  'calendar.dingtalk_room_add': {
    title: '钉钉日程预订会议室',
    executor: 'executeDingtalkCalendarRoomAdd',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['event', 'rooms'],
      properties: {
        event: {
          type: 'string',
          description: '钉钉日程 eventId（来自 list/get；循环日程订房要求系列有结束日期）',
        },
        rooms: ROOM_SCHEMA,
        calendarId: { type: 'string', description: '日历本 id，默认 primary' },
      },
    },
    validate(args) {
      const errors = [];
      if (!String(args.event ?? '').trim()) errors.push('event 不能为空');
      if (!Array.isArray(args.rooms) || args.rooms.length === 0) {
        errors.push('rooms 至少要有一个 roomId');
      }
      return errors;
    },
    summarize(args) {
      return `为钉钉日程 ${args.event} 预订会议室：${(args.rooms || []).join(', ')}`;
    },
  },
  'calendar.dingtalk_room_delete': {
    title: '钉钉日程取消会议室',
    executor: 'executeDingtalkCalendarRoomDelete',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['event', 'rooms'],
      properties: {
        event: { type: 'string', description: '钉钉日程 eventId' },
        rooms: ROOM_SCHEMA,
        calendarId: { type: 'string', description: '日历本 id，默认 primary' },
      },
    },
    validate(args) {
      const errors = [];
      if (!String(args.event ?? '').trim()) errors.push('event 不能为空');
      if (!Array.isArray(args.rooms) || args.rooms.length === 0) {
        errors.push('rooms 至少要有一个 roomId');
      }
      return errors;
    },
    summarize(args) {
      return `取消钉钉日程 ${args.event} 的会议室：${(args.rooms || []).join(', ')}`;
    },
  },
  'vault.write': {
    title: '覆写笔记文件',
    executor: 'executeVaultWrite',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'content'],
      properties: {
        path: {
          type: 'string',
          description: '笔记相对路径，只能指向 vault 内，需以 .md 结尾',
        },
        content: {
          type: 'string',
          description: '完整新内容（整篇覆盖，不是追加）',
        },
      },
    },
    summarize(args) {
      return `覆写笔记 ${args.path}（${args.content?.length ?? 0} 字，整篇覆盖）`;
    },
  },
  'vault.create': {
    title: '新建笔记',
    executor: 'executeVaultCreate',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['filename', 'content'],
      properties: {
        directory: { type: 'string', description: 'vault 内目标目录（可空）' },
        filename: {
          type: 'string',
          description: '笔记文件名，冲突时自动加 -2/-3 后缀',
        },
        content: { type: 'string', description: '笔记正文' },
      },
    },
    summarize(args) {
      return `新建笔记 ${args.directory ? `${args.directory}/` : ''}${args.filename}`;
    },
  },
  'dingtalk.send': {
    title: '发送钉钉消息',
    executor: 'executeDingtalkSend',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['openConversationId', 'text'],
      properties: {
        openConversationId: {
          type: 'string',
          description: '会话 openConversationId',
        },
        text: {
          type: 'string',
          description: `消息正文（≤4000 字），以本人身份通过 dws 发送`,
        },
      },
    },
    summarize(args) {
      const preview =
        args.text.length > 20 ? `${args.text.slice(0, 20)}…` : args.text;
      return `向会话 ${args.openConversationId} 发送消息「${preview}」`;
    },
  },
  'mail.send': {
    title: '发送邮件',
    executor: 'executeMailSend',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['to', 'subject', 'text'],
      properties: {
        to: {
          type: 'array',
          items: { type: 'string' },
          description: '收件人邮箱列表',
        },
        cc: {
          type: 'array',
          items: { type: 'string' },
          description: '抄送邮箱列表（可选）',
        },
        subject: { type: 'string', description: '邮件主题' },
        text: {
          type: 'string',
          description: '纯文本正文（≤200000 字），以本人身份通过企业邮箱 SMTP 发送',
        },
      },
    },
    summarize(args) {
      const to = Array.isArray(args.to) ? args.to.join(', ') : args.to;
      return `发送邮件给 ${to}，主题「${args.subject}」`;
    },
  },
  'meetings.cancel_job': {
    title: '取消会议流水线任务',
    executor: 'executeMeetingsCancelJob',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: '会议任务 jobId' },
      },
    },
    summarize(args) {
      return `取消会议流水线任务 ${args.jobId}`;
    },
  },
  'meetings.requeue_job': {
    title: '重新并入队列重跑',
    executor: 'executeMeetingsRequeueJob',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: {
          type: 'string',
          description: '会议任务 jobId（已取消的任务）',
        },
      },
    },
    summarize(args) {
      return `把已取消的会议任务 ${args.jobId} 重新进队列重跑`;
    },
  },
  'meetings.apply_entity_updates': {
    title: '应用会议实体更新',
    executor: 'executeMeetingsApplyEntityUpdates',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: '会议任务 jobId' },
      },
    },
    summarize(args) {
      return `把任务 ${args.jobId} 的分析实体更新写入议程/纪要/待办`;
    },
  },
  'workspace.task_update': {
    title: '更新任务看板字段',
    executor: 'executeTaskUpdate',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '任务 id' },
        status: { type: 'string', enum: TASK_STATUS, description: '新状态' },
        priority: {
          type: 'string',
          enum: TASK_PRIORITY,
          description: '新优先级',
        },
        project: {
          type: ['string', 'null'],
          description: '所属项目，null 清除',
        },
        whenDate: {
          type: 'string',
          description: '计划日期 YYYY-MM-DD，null 清除',
        },
      },
    },
    summarize(args) {
      const bits = ['status', 'priority', 'project', 'whenDate']
        .filter((k) => args[k] !== undefined)
        .map((k) => `${k}=${JSON.stringify(args[k])}`);
      return `更新任务 ${args.id}：${bits.join(', ')}`;
    },
  },
  'workspace.idea_update': {
    title: '更新灵感看板字段',
    executor: 'executeIdeaUpdate',
    argSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: '灵感 id' },
        status: { type: 'string', enum: IDEA_STATUS, description: '新状态' },
        domain: { type: ['string', 'null'], description: '新领域，null 清除' },
        impact: {
          type: ['string', 'null'],
          enum: IDEA_SCORE,
          description: '影响分，null 清除',
        },
        effort: {
          type: ['string', 'null'],
          enum: IDEA_SCORE,
          description: '工作量分，null 清除',
        },
      },
    },
    summarize(args) {
      const bits = ['status', 'domain', 'impact', 'effort']
        .filter((k) => args[k] !== undefined)
        .map((k) => `${k}=${JSON.stringify(args[k])}`);
      return `更新灵感 ${args.id}：${bits.join(', ')}`;
    },
  },
};

/**
 * Resolve the executor for an action by name (lazy, caller decides).
 * Kept separate from `actions.js` imports so the whitelist stays loadable
 * in environments without DATABASE_URL / dws.
 */
export async function loadExecutor(actionName) {
  const meta = ACTIONS[actionName];
  if (!meta) return null;
  const mod = await import('./actionExecutors.js');
  return mod[meta.executor] || null;
}
