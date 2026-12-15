/**
 * lib/mcp/registry.js — 单一工具注册表，聚合各域工具。
 *
 * 以前 workdash 只有 yunguAgentTools 一个 registry（5 个工具）；现在所有域
 * （云谷 / 日历 / 知识库 / 钉钉 / 工作台 / 写操作闸门）的 MCP 工具都在这里。
 * 有重复的工具名会直接抛错（部署时即发现）。
 */

import { yunguTools } from './tools/yungu.js';
import { yunguCoursewareTools } from './tools/yungu-courseware.js';
import { agentMaxTools } from './tools/agentmax.js';
import { calendarTools } from './tools/calendar.js';
import { vaultTools } from './tools/vault.js';
import { dingtalkTools } from './tools/dingtalk.js';
import { workspaceTools } from './tools/workspace.js';
import { actionTools } from './tools/actions.js';
import { promiseKeeperTools } from './tools/promiseKeeper.js';

export const agentTools = [
  ...yunguTools,
  ...yunguCoursewareTools,
  ...agentMaxTools,
  ...calendarTools,
  ...vaultTools,
  ...dingtalkTools,
  ...workspaceTools,
  ...actionTools,
  ...promiseKeeperTools,
];

const byName = new Map();
for (const tool of agentTools) {
  if (byName.has(tool.name)) {
    throw new Error(`MCP 工具重名：${tool.name}`);
  }
  byName.set(tool.name, tool);
}

export function findAgentTool(name) {
  return byName.get(name) || null;
}