/**
 * services/dingtalk-digest/render.js — vault rendering.
 *
 * Three outputs per compiled day:
 *   1. digests/dingtalk/YYYY-MM-DD.md — the day digest page (type: digest)
 *      with evidence pointers (conversation cid + message ids + attachments)
 *   2. tasks/YYYY-MM-DD-dingtalk-*.md — Action Required mirrors (skipped in
 *      --replay: stale actions must not flood the board; completed tasks are
 *      never overwritten)
 *   3. people/<slug>.md timeline blocks — high-memory items appended as
 *      replaceable blocks keyed by (day, conversation), so a window re-run
 *      replaces its block instead of duplicating it.
 *
 * --staging writes everything to a non-vault directory and touches nothing.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';

const SECTION_BY_CATEGORY = {
  action_required: 'Action Required',
  change: 'Important Changes',
  teacher_feedback: 'Teacher Feedback',
  project_decision: 'Project Decisions',
  open_loop: 'Open Loops',
  knowledge: 'Useful Academic Knowledge',
};
const SECTION_ORDER = Object.keys(SECTION_BY_CATEGORY);
const TASK_STATUS_DONE = new Set(['done', 'completed', 'archived']);

function taskSlug(s) {
  return String(s || 'item')
    .replace(/[\\/:*?"<>|#\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .replace(/\s/g, '-');
}

function itemName(item, fallbackIdx) {
  return item.summary || `钉钉待办 ${fallbackIdx}`;
}

/**
 * Build the day digest page (frontmatter + markdown).
 * @param {{day: string, items: Array, windows: Array<object>, generated: string}} args
 */
export function renderDayPage({ day, items, windows, generated }) {
  const conversations = [...new Set(windows.map((w) => w.title).filter(Boolean))];
  const groupSlugs = [...new Set(windows.map((w) => w._groupSlug).filter(Boolean))];
  const frontmatter = {
    type: 'digest',
    Digest: 'dingtalk',
    Date: day,
    Conversations: conversations,
    'Digest-Groups': groupSlugs,
    Items: items.length,
    'Generated-At': generated,
    tags: ['digest/dingtalk'],
  };

  const lines = [`# 钉钉摘要 · ${day}`, ''];
  lines.push(
    `> ${windows.length} 个会话窗口 · ${items.length} 条值得注意 · 证据见页面底部`,
    '',
  );

  const bySection = new Map();
  for (const item of items) {
    const section = SECTION_BY_CATEGORY[item.category] || 'Notes';
    if (!bySection.has(section)) bySection.set(section, []);
    bySection.get(section).push(item);
  }

  let rendered = 0;
  for (const section of SECTION_ORDER) {
    const list = bySection.get(SECTION_BY_CATEGORY[section]);
    if (!list?.length) continue;
    lines.push(`## ${SECTION_BY_CATEGORY[section]}`, '');
    for (const item of list) {
      const sender = item.senderSlug
        ? `[[${item.senderSlug}|${item.sender}]]`
        : item.sender || '';
      const group = item.groupSlug
        ? `（[[${item.groupSlug}|${item.group}]]）`
        : item.group ? `（${item.group}）` : '';
      const scores = `注意力 ${fmt(item.attention)} · 记忆 ${fmt(item.memory)} · 权威 ${item.authority}`;
      lines.push(`- ${item.summary}${sender ? ` —— ${sender}` : ''}${group}`);
      lines.push(`  - ${scores}${item.due ? ` · 截止：${item.due}` : ''}${item.owner ? ` · 负责人：${item.owner}` : ''}`);
      rendered++;
    }
    lines.push('');
  }
  if (rendered === 0) {
    lines.push('（当天没有值得注意的内容）', '');
  }

  // Evidence block: every claim traceable to its messages (guide §18).
  const evidence = items.map((item, i) => ({
    id: `item-${i + 1}`,
    category: item.category,
    conversation: item.group || null,
    conversation_id: item.cid || null,
    message_ids: item.messageIds || [],
    sender: item.sender || null,
    attachments: (item.attachments || []).filter((a) => a.attachment === 'ok' || a.attachment === 'partial'),
    partial: item.partial === true,
  }));
  lines.push('## Evidence', '', '```json', JSON.stringify({ day, items: evidence }, null, 2), '```', '');

  return matter.stringify(lines.join('\n'), frontmatter);
}

function fmt(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n.toFixed(2) : String(x);
}

/**
 * Write tasks/ mirrors for Action Required items.
 * @returns {string[]} written task page paths (vault-relative)
 */
export function mirrorTasks({ day, items, vaultDir }) {
  const actions = items.filter((i) => i.category === 'action_required');
  if (!actions.length) return [];
  const tasksDir = path.join(vaultDir, 'tasks');
  mkdirSync(tasksDir, { recursive: true });
  const written = [];
  actions.forEach((item, i) => {
    const name = itemName(item, i + 1);
    const rel = `tasks/${day}-钉钉-${String(i + 1).padStart(2, '0')}-${taskSlug(name)}.md`;
    const abs = path.join(vaultDir, rel);
    // Completed/archived tasks are never overwritten by a re-run.
    if (existsSync(abs)) {
      try {
        const existing = matter(readFileSync(abs, 'utf8'));
        if (TASK_STATUS_DONE.has(String(existing.data?.Status || '').toLowerCase())) return;
      } catch {
        return;
      }
    }
    const checklist = `- [ ] ${name}${item.owner ? ` (@${item.owner})` : ''}${item.due ? ` (${item.due})` : ''}`;
    const body = [
      `# ${name}`,
      '',
      '## Why',
      `Captured from the ${day} DingTalk digest.`,
      '',
      '## Checklist',
      checklist,
      '',
      '## Related',
      `- Digest: [[digests/dingtalk/${day}]]`,
      '',
      '## Notes',
      `Source messages: ${(item.messageIds || []).join(', ') || 'n/a'}`,
    ].join('\n');
    const frontmatter = {
      type: 'task',
      Status: 'To Do',
      'Priority Level': 'Medium',
      When: item.due || null,
      Project: '',
      Context: 'Work',
      Area: null,
      People: item.senderSlug ? [`[[${item.senderSlug}]]`] : [],
      Meetings: [],
      Domain: null,
      Notes: `Mirrored from dingtalk digest ${day}`,
      tags: ['type/task'],
    };
    writeFileSync(abs, matter.stringify(body, frontmatter));
    written.push(rel);
  });
  return written;
}

/**
 * Replaceable timeline block on a person page (plan §timeline 可替换区块).
 * Block key = (day, conversation slug); a re-run of the same window replaces
 * its block instead of appending a duplicate.
 * @returns {string[]} person page paths touched (vault-relative)
 */
export function writeTimelineBlocks({ day, items, vaultDir }) {
  const touched = new Set();
  const byPerson = new Map();
  for (const item of items) {
    if (!item.senderSlug || Number(item.memory) < 0.7) continue;
    if (!byPerson.has(item.senderSlug)) byPerson.set(item.senderSlug, []);
    byPerson.get(item.senderSlug).push(item);
  }
  for (const [personSlug, personItems] of byPerson) {
    const abs = path.join(vaultDir, `${personSlug}.md`);
    if (!existsSync(abs)) continue;
    const raw = readFileSync(abs, 'utf8');
    const convKey = taskSlug(personItems[0].groupSlug || personItems[0].group || 'dingtalk');
    const begin = `<!-- digest-timeline:begin ${day} ${convKey} -->`;
    const end = `<!-- digest-timeline:end -->`;
    const block = [
      begin,
      `### ${day}${personItems[0].group ? ` · ${personItems[0].group}` : ''}`,
      ...personItems.map((i) => `- ${i.summary}（权威 ${i.authority}）`),
      end,
    ].join('\n');
    const blockRe = new RegExp(
      `${escapeRe(begin.replace(day, '\\d{4}-\\d{2}-\\d{2}'))}[\\s\\S]*?${escapeRe(end)}\\n?`,
    );
    let next;
    if (blockRe.test(raw)) {
      next = raw.replace(blockRe, `${block}\n`);
    } else {
      const linksIdx = raw.search(/^## Links/m);
      next = linksIdx === -1
        ? `${raw.replace(/\s*$/, '')}\n\n${block}\n`
        : `${raw.slice(0, linksIdx).replace(/\s*$/, '')}\n\n${block}\n${raw.slice(linksIdx)}`;
    }
    if (next !== raw) {
      writeFileSync(abs, next);
      touched.add(personSlug);
    }
  }
  return [...touched];
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Vault-relative digest page path for a day. */
export function digestPath(day) {
  return `digests/dingtalk/${day}.md`;
}
