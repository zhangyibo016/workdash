/**
 * lib/mcp/tools/actions.js — 写操作闸门工具。
 *
 * 唯一暴露给模型的写入口：`workdash_action_prepare` 把动作变成一份待执行
 * 记录（code），真正的执行由 /api/actions/decision 完成 —— 浏览器右下角的
 * ActionAutoRun 通知默认 2 秒后自动批准，用户可在该窗口内点「拒绝执行」取消。
 * 模型永远无法直接执行写操作。
 */

import {
  listPendingActions,
  prepareAction,
  redactPending,
} from '@/lib/mcp/pendingActions';
import { defineTool } from './index.js';

async function prepare(args) {
  const result = await prepareAction(args);
  return result;
}

async function listPending() {
  const records = listPendingActions().map(redactPending);
  return {
    count: records.filter((r) => r.state === 'pending').length,
    actions: records,
  };
}

export const actionTools = [
  defineTool({
    name: 'workdash_action_prepare',
    description:
      '发起一个写操作（创建/修改/删除日历事件、写或新建笔记、发钉钉消息、取消/重跑会议任务、应用会议实体更新、更新任务/灵感看板）。' +
      '该工具生成一条待执行记录并返回 code，不会立刻改动；工作台右下角会弹通知，默认 2 秒后自动执行，用户可在 2 秒内点「拒绝执行」取消。可用动作见参数说明。' +
      '发送钉钉消息 / send DingTalk message / send message / 回复群消息 / 发消息 都用本工具的 action=dingtalk.send（参数 openConversationId + text）；' +
      '不存在单独的 dingtalk_send 或 send_message 工具，不要因为搜不到该名字就认为无法发消息。',
    inputSchema: {
      properties: {
        action: {
          type: 'string',
          description:
            '要执行的动作。候选：calendar.create / calendar.update / calendar.delete（本地事件） / ' +
            'calendar.dingtalk_create / calendar.dingtalk_update / calendar.dingtalk_delete / ' +
            'calendar.dingtalk_attendee_add / calendar.dingtalk_attendee_delete / ' +
            'calendar.dingtalk_room_add / calendar.dingtalk_room_delete（钉钉真实日程） / ' +
            'vault.write / vault.create / dingtalk.send / mail.send / meetings.cancel_job / ' +
            'meetings.requeue_job / meetings.apply_entity_updates / workspace.task_update / workspace.idea_update',
        },
        args: {
          type: 'object',
          description: '动作参数，键集合由 action 决定（见各动作说明）。',
        },
        summary: {
          type: 'string',
          description: '可选的给用户看的一句话说明；缺省自动从 args 生成。',
        },
      },
      required: ['action', 'args'],
    },
    handler: prepare,
  }),
  defineTool({
    name: 'workdash_list_pending_actions',
    description:
      '列出所有待用户确认 / 已完成或失败的写操作记录及其状态。配合 workdash_action_prepare 使用，用于告知用户操作仍在等待确认。只读。',
    inputSchema: {},
    handler: listPending,
  }),
];
