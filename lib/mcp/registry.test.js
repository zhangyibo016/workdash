import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-registry-test-'));
after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

const { agentTools, findAgentTool } = await import('@/lib/mcp/registry');

function names() {
  return agentTools.map((t) => t.name);
}

test('注册表：无重名，元数据齐全', () => {
  assert.equal(new Set(agentTools.map((t) => t.name)).size, agentTools.length);
  for (const tool of agentTools) {
    assert.ok(
      tool.name && tool.description?.length > 10,
      `${tool.name} 缺描述`,
    );
    assert.equal(typeof tool.handler, 'function', `${tool.name} 缺 handler`);
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} 缺 schema`);
  }
});

test('注册表：各域工具都在', () => {
  const all = names();
  for (const expect of [
    'yungu_list_tasks',
    'yungu_get_schedule',
    'yungu_get_now',
    'yungu_get_status',
    'yungu_get_task_context',
    'yungu_open_task',
    'yungu_read_attachment',
    'yungu_get_submission',
    'calendar_list_events',
    'calendar_dingtalk_list_events',
    'calendar_dingtalk_get_event',
    'calendar_dingtalk_list_instances',
    'calendar_dingtalk_suggest_rooms',
    'vault_list_notes',
    'vault_read_note',
    'vault_search_notes',
    'dingtalk_list_conversations',
    'dingtalk_search_messages',
    'dingtalk_get_messages',
    'dingtalk_read_attachment',
    'workspace_list_tasks',
    'workspace_list_ideas',
    'workspace_list_meetings',
    'workspace_list_meeting_jobs',
    'workdash_action_prepare',
    'workdash_list_pending_actions',
  ]) {
    assert.ok(all.includes(expect), `缺 ${expect}`);
  }
});

test('注册表：findAgentTool 命中与未命中', () => {
  assert.equal(findAgentTool('vault_read_note')?.name, 'vault_read_note');
  assert.equal(findAgentTool('no_such_tool'), null);
});

test('注册表：提交闸门仍旧是 pending 而非执行', () => {
  const prepare = findAgentTool('yungu_submit_prepare');
  assert.ok(prepare.description.includes('待确认'));
  assert.ok(
    prepare.description.includes('不') || prepare.description.includes('确认'),
    '提交准备工具的说明应强调等待确认',
  );
});

test('注册表：附件理解工具就位', () => {
  const read = findAgentTool('yungu_read_attachment');
  assert.ok(read.description.includes('图片'));
  assert.deepEqual(read.inputSchema.required, ['attachmentId']);

  const ctx = findAgentTool('yungu_get_task_context');
  assert.ok(ctx.description.includes('作答纪律'));
  assert.deepEqual(ctx.inputSchema.required, ['taskPublishId']);
  assert.equal(ctx.inputSchema.properties.taskPublishId.type, 'string');

  const sub = findAgentTool('yungu_get_submission');
  assert.deepEqual(sub.inputSchema.required, ['taskPublishId']);

  const open = findAgentTool('yungu_open_task');
  assert.deepEqual(open.inputSchema.required, ['taskPublishId']);
  assert.ok(open.description.includes('/yungu/task'));

  const dt = findAgentTool('dingtalk_read_attachment');
  assert.deepEqual(dt.inputSchema.required, ['messageId', 'resourceId']);
});

test('注册表：写操作闸门工具就位', () => {
  const prepare = findAgentTool('workdash_action_prepare');
  assert.ok(prepare.description.includes('自动执行'));
  assert.ok(prepare.description.includes('拒绝执行'));
  assert.ok(prepare.inputSchema.properties.action.type === 'string');
  assert.ok(prepare.inputSchema.required.includes('action'));
  assert.ok(prepare.inputSchema.required.includes('args'));
});
