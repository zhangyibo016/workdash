/**
 * lib/mcp/tools/workspace.js — 任务/灵感/会议看板只读工具（同步自知识库，DB 镜像）。
 * 看板字段的改动走 workdash_action_prepare 的 workspace.* 闸门。
 */

import prisma from '@/lib/db';
import { listMeetingJobs } from '@/lib/meetingPipeline/jobsDb';
import { TASK_STATUSES, TASK_PRIORITIES } from '@/lib/domain';
import { defineTool } from './index.js';

const DONE_LIKE = ['Done', 'done', 'Archived', 'archived'];

function parseIdList(value) {
  return (value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

async function listTasks(args) {
  const where = { note: { deletedAt: null } };
  const statuses = parseIdList(args.status);
  if (statuses.length > 0) where.status = { in: statuses };
  if (args.project) where.project = args.project;
  const priorities = parseIdList(args.priority);
  if (priorities.length > 0) where.priority = { in: priorities };
  if (args.overdue) {
    where.whenDate = { lt: new Date() };
    where.status = { notIn: DONE_LIKE };
  }
  const limit = Math.min(Number(args.limit) || 100, 500);

  const tasks = await prisma.task.findMany({
    where,
    take: limit,
    orderBy: [{ whenDate: 'asc' }, { priority: 'desc' }, { updatedAt: 'desc' }],
    include: { note: { select: { filepath: true } } },
  });

  return {
    truncated: tasks.length >= limit,
    tasks: tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      priority: t.priority,
      project: t.project,
      whenDate: t.whenDate ? t.whenDate.toISOString() : null,
      filepath: t.note?.filepath ?? null,
    })),
    validStatuses: TASK_STATUSES,
    validPriorities: TASK_PRIORITIES,
  };
}

async function listIdeas(args) {
  const where = { note: { deletedAt: null } };
  const statuses = parseIdList(args.status);
  if (statuses.length > 0) where.status = { in: statuses };
  if (args.domain) where.domain = args.domain;
  const limit = Math.min(Number(args.limit) || 100, 500);

  const ideas = await prisma.idea.findMany({
    where,
    take: limit,
    orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
    select: {
      id: true,
      title: true,
      status: true,
      domain: true,
      impact: true,
      effort: true,
      updatedAt: true,
      note: { select: { filepath: true } },
    },
  });

  return {
    truncated: ideas.length >= limit,
    ideas: ideas.map((i) => ({
      id: i.id,
      title: i.title,
      status: i.status,
      domain: i.domain,
      impact: i.impact,
      effort: i.effort,
      updatedAt: i.updatedAt.toISOString(),
      filepath: i.note?.filepath ?? null,
    })),
  };
}

async function listMeetings(args) {
  const where = { note: { deletedAt: null } };
  if (args.type) where.meetingType = args.type;
  const limit = Math.min(Number(args.limit) || 50, 200);

  const meetings = await prisma.meeting.findMany({
    where,
    take: limit,
    orderBy: [{ meetingDate: 'desc' }, { updatedAt: 'desc' }],
    include: { note: { select: { filepath: true } } },
  });

  return {
    truncated: meetings.length >= limit,
    meetings: meetings.map((m) => ({
      id: m.id,
      title: m.title,
      meetingType: m.meetingType,
      meetingDate: m.meetingDate ? m.meetingDate.toISOString() : null,
      attendees: m.attendees || [],
      filepath: m.note?.filepath ?? null,
    })),
  };
}

async function listJobs(args) {
  const jobs = await listMeetingJobs({ activeOnly: Boolean(args.activeOnly), limit: 100 });
  return {
    jobs: jobs.map((j) => ({
      id: j.id,
      status: j.status,
      step: j.step,
      audioName: j.audioName ?? null,
      createdAt: j.createdAt.toISOString(),
      finishedAt: j.finishedAt ? j.finishedAt.toISOString() : null,
      error: j.error ?? null,
      outputPath: j.outputPath ?? null,
    })),
  };
}

export const workspaceTools = [
  defineTool({
    name: 'workspace_list_tasks',
    description:
      '列出任务看板（status/project/priority/overdue 可过滤）。返回 id、标题、状态、优先级、项目、计划日期与笔记路径。只读。',
    inputSchema: {
      properties: {
        status: { type: 'string', description: '逗号分隔的状态过滤（Proposed/Todo/Doing/Done/Archived）' },
        project: { type: 'string', description: '按项目过滤' },
        priority: { type: 'string', description: '逗号分隔的优先级过滤（High/Medium/Low）' },
        overdue: { type: 'boolean', description: '只看已过期未完成' },
        limit: { type: 'number', description: '最多条数（默认 100，最大 500）' },
      },
    },
    handler: listTasks,
  }),
  defineTool({
    name: 'workspace_list_ideas',
    description: '列出灵感看板（status/domain 可过滤）。只读。',
    inputSchema: {
      properties: {
        status: { type: 'string', description: '逗号分隔的状态过滤' },
        domain: { type: 'string', description: '按领域过滤' },
        limit: { type: 'number', description: '最多条数（默认 100，最大 500）' },
      },
    },
    handler: listIdeas,
  }),
  defineTool({
    name: 'workspace_list_meetings',
    description: '列出会议纪要看板（type 可过滤，默认最近优先）。只读。',
    inputSchema: {
      properties: {
        type: { type: 'string', description: '会议类型过滤' },
        limit: { type: 'number', description: '最多条数（默认 50，最大 200）' },
      },
    },
    handler: listMeetings,
  }),
  defineTool({
    name: 'workspace_list_meeting_jobs',
    description: '列出会议流水线任务（音频转文字→纪要生成）。activeOnly 只看运行/排队中。只读。',
    inputSchema: {
      properties: {
        activeOnly: { type: 'boolean', description: '只看运行中的任务' },
      },
    },
    handler: listJobs,
  }),
];