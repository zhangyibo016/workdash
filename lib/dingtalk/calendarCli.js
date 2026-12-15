/**
 * lib/dingtalk/calendarCli.js — thin wrapper around `dws calendar` for the MCP
 * tools and the gated write executors.
 *
 * Why a dedicated runner instead of `lib/fetch/sources/dws.js`:
 * `runDws` retries transient failures. That is right for capture reads and
 * wrong for writes — retrying `event create` after a timeout can create the
 * same event twice. Reads here are single-shot too; the model can retry.
 *
 * Output parsing: dws may print the result bundle followed by a second JSON
 * error document (see lib/fetch/sources/dws.js). We decode only the first
 * document and treat `error` / `success:false` as failure.
 */

import { execFile } from 'node:child_process';

import {
  hasRecurrence,
  validateIsoInstant,
  validateRecurrence,
} from './calendarRules.js';

const DWS_PATH = process.env.DWS_PATH || 'dws';
const DEFAULT_TIMEOUT_MS = Number(process.env.DWS_TIMEOUT_MS) || 60_000;

function bad(message, reason = 'bad_args') {
  const error = new Error(message);
  error.reason = reason;
  return error;
}

/** Split stdout into its first JSON value (ignore trailing documents). */
export function firstJsonDocument(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  const start = text.search(/[[{]/);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function errorMessage(doc, stderr) {
  const first =
    doc?.error?.message ||
    doc?.error?.msg ||
    doc?.errorMsg ||
    doc?.message ||
    (typeof doc?.error === 'string' ? doc.error : '') ||
    stderr ||
    '';
  return String(first).split('\n')[0].slice(0, 300) || 'dws calendar 调用失败';
}

/**
 * Invoke `dws calendar ... --format json --yes`. Single attempt, no retry.
 * @param {string[]} args - subcommand + flags (without --format/--yes)
 * @returns {Promise<any>} the `result` field (or the whole document)
 */
export function runCalendarCli(args) {
  return new Promise((resolve, reject) => {
    execFile(
      DWS_PATH,
      ['calendar', ...args, '--format', 'json', '--yes'],
      {
        timeout: DEFAULT_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, HOME: process.env.HOME || '/root' },
      },
      (error, stdout, stderr) => {
        const doc = firstJsonDocument(stdout);
        if (!doc) {
          const detail = String(stderr || '').trim() || error?.message || '无输出';
          reject(bad(`dws calendar 调用失败：${detail}`, 'dws_failed'));
          return;
        }
        if (doc.error || doc.success === false) {
          reject(bad(`dws calendar 返回错误：${errorMessage(doc, stderr)}`, 'dws_failed'));
          return;
        }
        resolve(doc.result ?? doc);
      },
    );
  });
}

function requireIso(value, label) {
  const error = validateIsoInstant(value, label);
  if (error) throw bad(error);
  return value.trim();
}

function joinList(values, label) {
  const list = (Array.isArray(values) ? values : [])
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
  if (list.length === 0) throw bad(`${label} 至少要有一个值`);
  return list.join(',');
}

/**
 * Add one hour while keeping the caller's explicit UTC offset.
 * @param {string} iso
 */
export function addOneHour(iso) {
  const match = iso.match(/(Z|([+-])(\d{2}):(\d{2}))$/);
  const offsetMinutes = match
    ? match[1] === 'Z'
      ? 0
      : (match[2] === '-' ? -1 : 1) * (Number(match[3]) * 60 + Number(match[4]))
    : 0;
  const shifted = new Date(Date.parse(iso) + 60 * 60 * 1000 + offsetMinutes * 60 * 1000);
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const suffix = match ? match[1] : '+00:00';
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}` +
    suffix
  );
}

/**
 * Full recurrence rule -> CLI flags. Throws when the rule is incomplete.
 * @param {Record<string, any>} recurrence
 */
export function recurrenceArgs(recurrence) {
  if (!hasRecurrence(recurrence)) return [];
  const errors = validateRecurrence(recurrence);
  if (errors.length) throw bad(errors.join('；'));

  const flags = [
    '--recurrence-type',
    recurrence.type,
    '--recurrence-interval',
    String(recurrence.interval),
  ];

  if (recurrence.daysOfWeek !== undefined) {
    flags.push(
      '--recurrence-days-of-week',
      joinList(
        Array.isArray(recurrence.daysOfWeek)
          ? recurrence.daysOfWeek
          : String(recurrence.daysOfWeek).split(','),
        'recurrence.daysOfWeek',
      ),
    );
  }
  if (recurrence.dayOfMonth !== undefined) {
    flags.push('--recurrence-day-of-month', String(recurrence.dayOfMonth));
  }
  if (recurrence.index !== undefined) {
    flags.push('--recurrence-index', recurrence.index);
  }
  if (recurrence.firstDayOfWeek !== undefined) {
    flags.push('--recurrence-first-day-of-week', recurrence.firstDayOfWeek);
  }

  flags.push('--recurrence-range-type', recurrence.rangeType);
  if (recurrence.rangeType === 'endDate') {
    flags.push('--recurrence-end-date', recurrence.endDate);
  }
  if (recurrence.rangeType === 'numbered') {
    flags.push('--recurrence-count', String(recurrence.count));
  }
  return flags;
}

function pushOptional(flags, name, value) {
  if (value !== undefined && value !== null && value !== '') {
    flags.push(name, String(value));
  }
}

/** Build args for `event create`; also validates/normalizes. */
export function buildCreateArgs(args) {
  const start = requireIso(args.start, 'start');
  const end = args.end === undefined ? addOneHour(start) : requireIso(args.end, 'end');
  const flags = ['event', 'create', '--title', String(args.title ?? '').trim(), '--start', start, '--end', end];

  if (!flags[3]) throw bad('title 不能为空');
  pushOptional(flags, '--timezone', args.timezone);
  pushOptional(flags, '--desc', args.description);
  pushOptional(flags, '--location', args.location);
  pushOptional(flags, '--calendar-id', args.calendarId);
  if (args.attendees !== undefined) {
    flags.push('--attendees', joinList(args.attendees, 'attendees'));
  }
  if (args.rooms !== undefined) {
    if (hasRecurrence(args.recurrence)) {
      const rangeType = args.recurrence?.rangeType;
      if (rangeType !== 'endDate') {
        throw bad(
          '循环日程订会议室必须使用 rangeType=endDate，并给出 endDate；noEnd / numbered 会变成长期预订，CLI 不允许',
        );
      }
    }
    flags.push('--rooms', joinList(args.rooms, 'rooms'));
  }
  flags.push(...recurrenceArgs(args.recurrence));
  return flags;
}

/** Build args for `event update`. Time changes must supply start AND end. */
export function buildUpdateArgs(args) {
  const flags = ['event', 'update', '--id', String(args.id ?? '').trim()];
  if (!flags[3]) throw bad('id 不能为空');

  const hasStart = args.start !== undefined;
  const hasEnd = args.end !== undefined;
  if (hasStart !== hasEnd) {
    throw bad(
      'update 改时间必须 start 和 end 一起给：只给一个会拿新时间覆盖另一边',
    );
  }
  if (hasStart) {
    flags.push('--start', requireIso(args.start, 'start'));
    flags.push('--end', requireIso(args.end, 'end'));
  }

  pushOptional(flags, '--title', args.title);
  // null 表示清空描述/地点：CLI 用空字符串表达空值。
  if (args.description === null) flags.push('--desc', '');
  else pushOptional(flags, '--desc', args.description);
  if (args.location === null) flags.push('--location', '');
  else pushOptional(flags, '--location', args.location);
  pushOptional(flags, '--timezone', args.timezone);
  pushOptional(flags, '--calendar-id', args.calendarId);
  flags.push(...recurrenceArgs(args.recurrence));

  const changed = [
    'start',
    'title',
    'description',
    'location',
    'timezone',
    'calendarId',
    'recurrence',
  ].some((key) => args[key] !== undefined);
  if (!changed) throw bad('update 至少要给一个要修改的字段');
  return flags;
}

export function buildDeleteArgs(args) {
  const flags = ['event', 'delete', '--id', String(args.id ?? '').trim()];
  if (!flags[3]) throw bad('id 不能为空');
  pushOptional(flags, '--calendar-id', args.calendarId);
  return flags;
}

export function buildAttendeeArgs(action, args) {
  if (action !== 'add' && action !== 'delete') throw bad(`未知参会人动作：${action}`);
  const flags = ['attendee', action, '--event', String(args.event ?? '').trim()];
  if (!flags[3]) throw bad('event 不能为空');
  flags.push('--attendees', joinList(args.attendees, 'attendees'));
  if (action === 'add' && args.optional === true) flags.push('--optional');
  pushOptional(flags, '--calendar-id', args.calendarId);
  return flags;
}

/** Build args for `room search`; name-only and availability modes share it. */
export function buildRoomSearchArgs(args = {}) {
  const flags = ['room', 'search'];
  const hasStart = args.start !== undefined;
  const hasEnd = args.end !== undefined;
  if (hasStart !== hasEnd) {
    throw bad('按时间段查会议室必须 start 和 end 一起给');
  }
  if (hasStart) {
    flags.push('--start', requireIso(args.start, 'start'));
    flags.push('--end', requireIso(args.end, 'end'));
  }
  if (args.roomName !== undefined) {
    const name = String(args.roomName).trim();
    if (!name) throw bad('roomName 不能为空');
    flags.push('--room-name', name);
  }
  pushOptional(flags, '--group-id', args.groupId);
  if (args.limit !== undefined) flags.push('--limit', String(args.limit));
  if (args.page !== undefined) flags.push('--page', String(args.page));
  return flags;
}

export function buildRoomArgs(action, args) {
  if (action !== 'add' && action !== 'delete') throw bad(`未知会议室动作：${action}`);
  const flags = ['room', action, '--event', String(args.event ?? '').trim()];
  if (!flags[3]) throw bad('event 不能为空');
  flags.push('--rooms', joinList(args.rooms, 'rooms'));
  pushOptional(flags, '--calendar-id', args.calendarId);
  return flags;
}

function normalizeDateTime(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  return value.dateTime || value.date || null;
}

/** Instances sometimes serialize location as {"displayName": "..."} text. */
function normalizeLocation(value) {
  if (!value) return null;
  if (typeof value !== 'string') return value.displayName ?? null;
  const text = value.trim();
  if (text.startsWith('{')) {
    try {
      return JSON.parse(text)?.displayName ?? text;
    } catch {
      return text;
    }
  }
  return text;
}

/**
 * Trim a dws event document to the fields an agent needs (id especially).
 * `id` is the only value accepted by writes; for a recurring series the
 * instance id is `<seriesMasterId>_<startEpochMs>`.
 */
export function compactEvent(event) {
  if (!event || typeof event !== 'object') return event;
  const attendees = Array.isArray(event.attendees)
    ? event.attendees.map((person) => ({
        displayName: person.displayName ?? null,
        userId: person.id ?? person.userId ?? null,
        optional: Boolean(person.optional),
        responseStatus: person.responseStatus ?? null,
        self: Boolean(person.self),
      }))
    : [];
  return {
    id: event.id ?? null,
    seriesMasterId: event.seriesMasterId ?? null,
    iCalUID: event.iCalUID ?? null,
    summary: event.summary ?? null,
    description: event.description ?? null,
    location: normalizeLocation(event.location),
    start: normalizeDateTime(event.start),
    end: normalizeDateTime(event.end),
    timeZone: event.start?.timeZone ?? null,
    allDay: Boolean(event.isAllDay),
    status: event.status ?? null,
    freeBusy: event.freeBusy ?? null,
    organizer: event.organizer?.displayName ?? null,
    attendees,
    meetingRooms: Array.isArray(event.meetingRooms) ? event.meetingRooms : [],
    recurrence: event.recurrence ?? null,
  };
}

/**
 * 从会议室名推断楼层：A117-1 -> 1，B317多功能培训教室 -> 3，D414-1 -> 4。
 * 也兼容 4F / 4楼 这类显式写法；推断不出来返回 null。
 */
export function roomFloor(roomName) {
  if (!roomName) return null;
  const text = String(roomName).trim();
  const explicit = text.match(/(?:^|[^0-9])(\d{1,2})\s*(?:F|f|楼)/);
  if (explicit) return Number(explicit[1]);
  const code = text.match(/^[A-Za-z]+(\d)/);
  if (code) return Number(code[1]);
  return null;
}

function floorDistance(room, preferredFloor) {
  return room.floor == null ? Infinity : Math.abs(room.floor - preferredFloor);
}

/** 按距 preferredFloor 由近到远排序；同楼层优先小房间，避免浪费大会议室。 */
export function rankSuggestedRooms(rooms, preferredFloor = 4) {
  return [...rooms].sort((a, b) => {
    const distance = floorDistance(a, preferredFloor) - floorDistance(b, preferredFloor);
    if (distance) return distance;
    const capacity =
      (a.capacity ?? Number.MAX_SAFE_INTEGER) - (b.capacity ?? Number.MAX_SAFE_INTEGER);
    if (capacity) return capacity;
    return String(a.roomName ?? '').localeCompare(String(b.roomName ?? ''), 'zh-CN');
  });
}

/** Trim a room search hit to the fields needed to book it. */
export function compactRoom(room) {
  if (!room || typeof room !== 'object') return room;
  return {
    roomId: room.roomId ?? room.id ?? null,
    roomName: room.roomName ?? room.name ?? null,
    capacity: room.capacity ?? null,
    groupId: room.groupId ?? null,
    fullGroupPath: room.fullGroupPath ?? null,
    labels: Array.isArray(room.labels)
      ? room.labels.map((label) => ({
          labelId: label?.labelId ?? null,
          labelName: label?.labelName ?? null,
        }))
      : [],
    customApprovalProcess: Boolean(room.customApprovalProcess),
    needApproval: Boolean(room.needApproval),
    supportRecurring: Boolean(room.supportRecurring),
  };
}

export async function listCalendarEvents(args) {
  const flags = [
    'event',
    'list',
    '--start',
    requireIso(args.start, 'start'),
    '--end',
    requireIso(args.end, 'end'),
  ];
  pushOptional(flags, '--calendar-id', args.calendarId);
  if (args.limit !== undefined) flags.push('--limit', String(args.limit));
  pushOptional(flags, '--cursor', args.cursor);

  const result = await runCalendarCli(flags);
  return {
    events: (result?.events || []).map(compactEvent),
    hasMore: Boolean(result?.hasMore),
    nextCursor: result?.nextCursor ?? null,
  };
}

export async function getCalendarEvent(args) {
  const flags = ['event', 'get', '--id', String(args.id ?? '').trim()];
  if (!flags[3]) throw bad('id 不能为空');
  pushOptional(flags, '--calendar-id', args.calendarId);
  const result = await runCalendarCli(flags);
  return { event: compactEvent(result?.event || result) };
}

export async function listCalendarInstances(args) {
  const flags = ['event', 'instances', '--id', String(args.id ?? '').trim()];
  if (!flags[3]) throw bad('id 不能为空（循环系列 SeriesMaster 的 eventId）');
  if (args.start !== undefined) flags.push('--start', requireIso(args.start, 'start'));
  if (args.end !== undefined) flags.push('--end', requireIso(args.end, 'end'));
  pushOptional(flags, '--calendar-id', args.calendarId);
  if (args.limit !== undefined) flags.push('--limit', String(args.limit));
  pushOptional(flags, '--cursor', args.cursor);

  const result = await runCalendarCli(flags);
  return {
    events: (result?.events || []).map(compactEvent),
    hasMore: Boolean(result?.hasMore),
    nextCursor: result?.nextCursor ?? null,
  };
}

/**
 * 跨全部分组找某时段可用的会议室，并按距 preferredFloor（默认 4 楼）由近到远排序。
 * 根分组通常只是容器，查询叶子分组避免重复；单个分组超过 100 间会记入 searchErrors。
 */
export async function suggestCalendarRooms(args = {}) {
  const start = requireIso(args.start, 'start');
  const end = requireIso(args.end, 'end');
  if (Date.parse(end) <= Date.now()) throw bad('end 必须是未来时间');

  const preferredFloor = Number.isFinite(Number(args.floor)) ? Number(args.floor) : 4;
  const hasCapacity = args.capacity !== undefined && args.capacity !== null;
  const minCapacity = hasCapacity ? Number(args.capacity) : null;
  if (hasCapacity && (!Number.isFinite(minCapacity) || minCapacity < 0)) {
    throw bad('capacity 必须是非负数字');
  }
  const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
  const recurring = args.recurring === true;
  const bookableOnly = args.bookableOnly !== false;

  const groupsDoc = await runCalendarCli(['room', 'list-groups', '--limit', '100']);
  const groups = Array.isArray(groupsDoc?.groupList) ? groupsDoc.groupList : [];
  const parentIds = new Set(groups.map((group) => String(group.parentId)));
  const leaves = groups.filter((group) => !parentIds.has(String(group.groupId)));
  const searchGroups = leaves.length > 0 ? leaves : groups;

  const searchResults = await Promise.all(
    searchGroups.map(async (group) => {
      try {
        const result = await runCalendarCli(
          buildRoomSearchArgs({
            start,
            end,
            groupId: String(group.groupId),
            roomName: args.roomName,
            limit: 100,
          }),
        );
        return { group, rooms: result?.result ?? result?.rooms ?? [] };
      } catch (error) {
        return { group, error };
      }
    }),
  );

  const seen = new Set();
  const collected = [];
  const searchErrors = [];
  for (const result of searchResults) {
    if (result.error) {
      searchErrors.push({
        groupId: result.group.groupId,
        groupName: result.group.groupName ?? null,
        message: result.error.message,
      });
      continue;
    }
    for (const raw of Array.isArray(result.rooms) ? result.rooms : []) {
      const room = compactRoom(raw);
      if (!room.roomId || seen.has(room.roomId)) continue;
      seen.add(room.roomId);
      collected.push({
        ...room,
        floor: roomFloor(room.roomName),
        groupName: result.group.groupName ?? null,
      });
    }
  }

  const skipped = { unbookable: 0, tooSmall: 0, unsupportedRecurring: 0 };
  const candidates = collected.filter((room) => {
    if (bookableOnly && room.customApprovalProcess) {
      skipped.unbookable += 1;
      return false;
    }
    if (recurring && room.supportRecurring !== true) {
      skipped.unsupportedRecurring += 1;
      return false;
    }
    if (hasCapacity && !(Number(room.capacity) >= minCapacity)) {
      skipped.tooSmall += 1;
      return false;
    }
    return true;
  });

  const ranked = rankSuggestedRooms(candidates, preferredFloor)
    .slice(0, limit)
    .map((room) => ({
      ...room,
      floorDistance: room.floor == null ? null : Math.abs(room.floor - preferredFloor),
    }));

  return {
    preferredFloor,
    recurring,
    searchedGroups: searchGroups.length,
    consideredRooms: collected.length,
    skipped,
    searchErrors,
    rooms: ranked,
    best: ranked[0] ?? null,
    hint:
      ranked.length > 0
        ? `已按距 ${preferredFloor} 楼由近到远排序；把 best.roomId（或 rooms 里的 roomId）放进 calendar.dingtalk_create 的 rooms 即可。`
        : '没有找到满足条件的可预订会议室；可放宽 capacity、换时间段或检查 searchErrors。',
  };
}

export async function createCalendarEvent(args) {
  const result = await runCalendarCli(buildCreateArgs(args));
  return { created: true, id: result?.id ?? result?.event?.id ?? null, result };
}

export async function updateCalendarEvent(args) {
  const result = await runCalendarCli(buildUpdateArgs(args));
  return { updated: true, id: args.id, result };
}

export async function deleteCalendarEvent(args) {
  const result = await runCalendarCli(buildDeleteArgs(args));
  return {
    deleted: true,
    id: args.id,
    softDelete: true,
    note: '钉钉为软删除：event get 仍返回 status=cancelled，列表里才消失。',
    result,
  };
}

export async function addCalendarAttendees(args) {
  const result = await runCalendarCli(buildAttendeeArgs('add', args));
  return { updated: true, event: args.event, added: args.attendees, result };
}

export async function removeCalendarAttendees(args) {
  const result = await runCalendarCli(buildAttendeeArgs('delete', args));
  return { updated: true, event: args.event, removed: args.attendees, result };
}

export async function addCalendarRooms(args) {
  const result = await runCalendarCli(buildRoomArgs('add', args));
  return { updated: true, event: args.event, booked: args.rooms, result };
}

export async function removeCalendarRooms(args) {
  const result = await runCalendarCli(buildRoomArgs('delete', args));
  return { updated: true, event: args.event, released: args.rooms, result };
}
