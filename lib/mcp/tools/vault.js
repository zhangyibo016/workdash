/**
 * lib/mcp/tools/vault.js — gbrain 知识库只读工具。
 * 只允许读取 vault 内的 Markdown；写入/新建走 workdash_action_prepare 闸门。
 */

import fs from 'node:fs';
import {
  listMarkdownFiles,
  readNote,
  resolveVaultPath,
} from '@/lib/vault';
import config from '@/lib/config';
import { defineTool } from './index.js';

const MAX_LIST = 2000;
const MAX_READ_BYTES = 512 * 1024;
const SEARCH_MAX_FILE_BYTES = 256 * 1024;

async function listNotes() {
  const files = await listMarkdownFiles('');
  const shown = files.slice(0, MAX_LIST);
  return {
    vault: config.vaultPath,
    count: files.length,
    truncated: files.length > shown.length,
    files: shown,
  };
}

async function readNoteTool(args) {
  const fullPath = resolveVaultPath(args.path);
  const stats = await fs.promises.stat(fullPath);
  if (stats.size > MAX_READ_BYTES) {
    const error = new Error(`笔记过大（${(stats.size / 1024).toFixed(0)} KB，上限 ${MAX_READ_BYTES / 1024} KB）`);
    error.reason = 'too_large';
    throw error;
  }
  const content = await readNote(args.path);
  return {
    path: args.path,
    bytes: content.length,
    content,
  };
}

async function searchNotes(args) {
  const query = args.query.trim().toLowerCase();
  if (!query) return { query: args.query, matches: [] };
  const limit = Math.min(args.limit || 20, 100);
  const files = await listMarkdownFiles('');
  const matches = [];
  let scanned = 0;
  let skippedLarge = 0;

  for (const rel of files) {
    scanned += 1;
    const fullPath = resolveVaultPath(rel);
    let stats;
    try {
      stats = await fs.promises.stat(fullPath);
    } catch {
      continue;
    }
    if (stats.size > SEARCH_MAX_FILE_BYTES) {
      skippedLarge += 1;
      continue;
    }
    let content;
    try {
      content = await fs.promises.readFile(fullPath, 'utf8');
    } catch {
      continue;
    }
    const idx = content.toLowerCase().indexOf(query);
    const relLower = rel.toLowerCase();
    if (relLower.includes(query) || idx >= 0) {
      const snippet = idx >= 0
        ? content.slice(Math.max(0, idx - 60), idx + 120).replace(/\s+/g, ' ').trim()
        : content.replace(/\s+/g, ' ').slice(0, 180).trim();
      // 文件名命中优先于正文命中，标题前缀命中再优先，避免命中被目录顺序
      // 或正文里高频出现的日期挤到 limit 之外。
      const base = relLower.slice(relLower.lastIndexOf('/') + 1);
      const score = (base.includes(query) ? 100 : 0)
        + (base.startsWith(query) ? 50 : 0)
        + (relLower.includes(query) ? 10 : 0);
      matches.push({ path: rel, snippet, score, order: matches.length });
    }
  }

  matches.sort((a, b) => b.score - a.score || a.order - b.order);

  return {
    query: args.query,
    scanned,
    skippedLarge,
    truncated: matches.length > limit,
    matches: matches.slice(0, limit).map(({ path, snippet }) => ({ path, snippet })),
  };
}

export const vaultTools = [
  defineTool({
    name: 'vault_list_notes',
    description: `列出知识库（vault，${config.vaultPath || '由 VAULT_PATH 配置'}）内所有 Markdown 文件路径。只读。`,
    inputSchema: {},
    handler: listNotes,
  }),
  defineTool({
    name: 'vault_read_note',
    description: '读取一篇笔记的完整内容（最多 512 KB）。path 必须指向 vault 内且以 .md 结尾。只读。',
    inputSchema: {
      properties: {
        path: { type: 'string', description: 'vault 相对路径，如 meeting/2026-09.md' },
      },
      required: ['path'],
    },
    handler: readNoteTool,
  }),
  defineTool({
    name: 'vault_search_notes',
    description: '按关键词在知识库内全文搜索（文件名或正文命中），返回路径与命中片段。只读。',
    inputSchema: {
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        limit: { type: 'number', description: '最多返回条数（默认 20，最大 100）' },
      },
      required: ['query'],
    },
    handler: searchNotes,
  }),
];