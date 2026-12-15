/**
 * lib/mcp/tools/calendar.js — 日历域工具。
 *
 * 两组来源：
 *   - calendar_*：本地 Agent 事件 + CalDAV 缓存（只读，id 不是钉钉 eventId）。
 *   - calendar_dingtalk_*：直接走 dws 查钉钉日历，返回真实 eventId，
 *     供写闸里的 calendar.dingtalk_* 动作使用。
 */

import { listExpandedEvents } from '@/lib/caldav/events';
import {
  getCalendarEvent,
  listCalendarEvents,
  listCalendarInstances,
  suggestCalendarRooms,
} from '@/lib/dingtalk/calendarCli';
import { defineTool } from './index.js';

async function listEvents(args) {
  // listExpandedEvents 自己会做范围解析（含 ISO 归一化），这里直接透传，
  // 不要先转 toISOString 再喂给它 —— parseEventRange 只认 YYYY-MM-DD，
  // 双重解析会把合法参数误判为非法（曾导致 calendar_list_events 全挂）。
  return listExpandedEvents(args.from, args.to);
}

export const calendarTools = [
  defineTool({
    name: 'calendar_list_events',
    description:
      '按时间范围（含起止）列出日历事件，合并 CalDAV 远程对象与本地 Agent 事件。时间可用 ISO 时间戳或 YYYY-MM-DD。只读。' +
      '注意：本工具返回的 id 不是钉钉 eventId；要改/删钉钉日程请先用 calendar_dingtalk_list_events。',
    inputSchema: {
      properties: {
        from: { type: 'string', description: '范围起点（ISO 时间戳或 YYYY-MM-DD）' },
        to: { type: 'string', description: '范围终点（ISO 时间戳或 YYYY-MM-DD）' },
      },
      required: ['from', 'to'],
    },
    handler: listEvents,
  }),
  defineTool({
    name: 'calendar_dingtalk_list_events',
    description:
      '直接查询钉钉日历在时间范围内的日程，返回真实 eventId（写操作的唯一凭据）。只读。' +
      '循环日程每一条是实例：id 形如 <seriesMasterId>_<开始毫秒>，seriesMasterId 是系列 id。',
    inputSchema: {
      properties: {
        start: { type: 'string', description: '开始时间（带时区偏移的 ISO-8601，如 2026-12-09T00:00:00+08:00）' },
        end: { type: 'string', description: '结束时间（同上）' },
        calendarId: { type: 'string', description: '日历本 id，默认 primary' },
        limit: { type: 'number', description: '每页条数（默认/最大 100）' },
        cursor: { type: 'string', description: '下一页游标（上一页返回的 nextCursor）' },
      },
      required: ['start', 'end'],
    },
    handler: listCalendarEvents,
  }),
  defineTool({
    name: 'calendar_dingtalk_get_event',
    description:
      '按 eventId 查询钉钉日程详情（含 recurrence、status、参会人）。只读。' +
      '删除是软删除：已删除的日程这里仍会返回 status=cancelled。',
    inputSchema: {
      properties: {
        id: { type: 'string', description: '钉钉日程 eventId（来自 list/instances）' },
        calendarId: { type: 'string', description: '日历本 id，默认 primary' },
      },
      required: ['id'],
    },
    handler: getCalendarEvent,
  }),
  defineTool({
    name: 'calendar_dingtalk_list_instances',
    description:
      '展开循环日程（SeriesMaster）在时间范围内的实例，返回每个实例的真实 eventId。只读。' +
      '只能查循环系列；普通单次日程请用 calendar_dingtalk_list_events。' +
      'noEnd 系列等于无限，单页最多 100 条，不要靠列实例做批量操作。',
    inputSchema: {
      properties: {
        id: { type: 'string', description: '循环系列 SeriesMaster 的 eventId' },
        start: { type: 'string', description: '范围起点（带时区偏移的 ISO-8601）' },
        end: { type: 'string', description: '范围终点（同上）' },
        calendarId: { type: 'string', description: '日历本 id，默认 primary' },
        limit: { type: 'number', description: '每页条数（默认/最大 100）' },
        cursor: { type: 'string', description: '下一页游标（上一页返回的 nextCursor）' },
      },
      required: ['id'],
    },
    handler: listCalendarInstances,
  }),
  defineTool({
    name: 'calendar_dingtalk_suggest_rooms',
    description:
      '自动找某时段可用的会议室，并按距指定楼层（默认 4 楼）由近到远排序，返回带真实 roomId 的候选。只读。' +
      '用户说“要会议室/找个空会议室/4 楼附近/永澄亭”时先用本工具（可传 roomName 按名称过滤），' +
      '再把 best.roomId 放进 calendar.dingtalk_create 的 rooms，这样通知里能看到具体订了哪间；' +
      '已有日程则用 calendar.dingtalk_room_add。已过滤 customApprovalProcess=true 的会议室；' +
      'recurring=true 时只返回支持循环预订的房间。',
    inputSchema: {
      properties: {
        start: { type: 'string', description: '时段起点（带时区偏移的 ISO-8601，未来时间）' },
        end: { type: 'string', description: '时段终点（同上）' },
        roomName: {
          type: 'string',
          description: '可选，会议室名称核心词（如「永澄亭」）；不要带「会议室」等口语后缀',
        },
        floor: { type: 'number', description: '以哪一层为最近基准，默认 4' },
        capacity: { type: 'number', description: '最少容纳人数，可选' },
        recurring: { type: 'boolean', description: '是否循环日程；true 时只保留支持循环预订的会议室' },
        limit: { type: 'number', description: '返回候选数量，默认 10，最大 50' },
      },
      required: ['start', 'end'],
    },
    handler: suggestCalendarRooms,
  }),
];
