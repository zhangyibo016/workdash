#!/usr/bin/env node
/**
 * yungu-pages-collector.mjs — 云谷页面库 → 大学软件工程 I 课件原文（每日采集）。
 *
 * 和云谷采集器同一套路：按固定节奏跑、把最新数据落到 vault、只在内容变化时
 * 写入并在结束时敲一次 GBrain sync hook。数据源是老师维护的只读页面库
 * （hsapp.yungu.org/pages），而不是 task.yungu.org 的教学步骤。
 *
 * 每一页直接保存**原文**：抓 HTML → 取 <main class="document"> → 用仓库里
 * 现成的 html-to-markdown 转成 Markdown（保留标题层级、列表、表格、代码块、
 * 链接），不做摘要。
 *
 * 流程：
 *   1. GET /pages/api/catalog 确认课程仍在；
 *   2. 抓课程页，解析内联的 `const modules = [...]`（单元 → 课程页 URL）；
 *   3. 逐页抓 HTML，转 Markdown，算 sha256；
 *   4. 与 .workdash/yungu-pages/state.json 比对，只重写新增/变化的页面；
 *   5. 重建 课件.md 索引；有变化才 git commit + 触发 sync。
 *
 * 只读约束：全程只有 GET；令牌不写进 vault，默认读
 * ~/.config/workdash/yungu-pages-token（600）。
 *
 * 用法：
 *   node scripts/yungu-pages-collector.mjs            # 正常采集（cron 用）
 *   node scripts/yungu-pages-collector.mjs --dry-run  # 只拉取和比对，不写
 *   node scripts/yungu-pages-collector.mjs --force    # 忽略 hash，全部重写
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { htmlToMarkdown } from '../lib/fetch/html-to-markdown.js';

const execFileAsync = promisify(execFile);

const BASE = process.env.YUNGU_PAGES_BASE || 'https://hsapp.yungu.org';
const COURSE_PATH =
  process.env.YUNGU_PAGES_COURSE || '/pages/c/software-engineering';
const VAULT = process.env.VAULT_HOST_PATH || path.join(os.homedir(), 'workdash', 'vault');

const COURSE_DIR = path.join(VAULT, 'yungu', '大学软件工程-I');
const PAGE_DIR = path.join(COURSE_DIR, '课件');
const INDEX_FILE = path.join(COURSE_DIR, '课件.md');
const STATE_DIR = path.join(VAULT, '.workdash', 'yungu-pages');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const RAW_DIR = path.join(STATE_DIR, 'raw');
const SYNC_URL =
  process.env.GBRAIN_SYNC_HOOK_URL || 'http://127.0.0.1:9103/sync';

const DRY = process.argv.includes('--dry-run');
const FORCE = process.argv.includes('--force');
const MIN_MARKDOWN_CHARS = 120;

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function fail(message) {
  console.error(`[${new Date().toISOString()}] ERROR ${message}`);
  process.exitCode = 1;
}

// ---------------------------------------------------------------- credentials

function readToken() {
  if (process.env.YUNGU_PAGES_TOKEN) return process.env.YUNGU_PAGES_TOKEN.trim();
  const file = path.join(os.homedir(), '.config', 'workdash', 'yungu-pages-token');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    throw new Error(
      `缺少页面库令牌：写入 ${file}（chmod 600），或设置 YUNGU_PAGES_TOKEN`,
    );
  }
}

// ------------------------------------------------------------------- upstream

async function get(pathname) {
  const token = readToken();
  const res = await fetch(BASE + pathname, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`${pathname} → HTTP ${res.status}`);
  return res.text();
}

async function getJson(pathname) {
  const res = await fetch(BASE + pathname, {
    headers: { Authorization: `Bearer ${readToken()}` },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`${pathname} → HTTP ${res.status}`);
  return res.json();
}

/** 从课程页里抠出 `const modules = [...]`，按括号配平解析，避免正则截断。 */
function parseModules(html) {
  const marker = 'const modules = ';
  const start = html.indexOf(marker);
  if (start < 0) throw new Error('课程页里找不到 modules');
  const first = html.indexOf('[', start);
  let depth = 0;
  let inString = false;
  let quote = '';
  let escaped = false;
  for (let i = first; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) inString = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === '[') depth += 1;
    if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        return JSON.parse(html.slice(first, i + 1));
      }
    }
  }
  throw new Error('modules 数组没有闭合');
}

// --------------------------------------------------------------- html → text

function mainHtml(html) {
  // 课程页通常是 <main class="document">，但个别实验页换了布局，所以按 <main> 找。
  const m = /<main\b[^>]*>/i.exec(html);
  if (!m) return '';
  const from = m.index + m[0].length;
  const end = html.indexOf('</main>', from);
  return end < 0 ? html.slice(from) : html.slice(from, end);
}

function metaDescription(html) {
  const m = /<meta\b[^>]*name="description"[^>]*content="([^"]*)"/i.exec(html);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

function pageTitle(html) {
  const m = /<title>([\s\S]*?)<\/title>/i.exec(html);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

/**
 * 页面正文 → Markdown。开头的 <header> 只放徽标、标题和课程元数据，
 * 这些已经在 frontmatter 与首段里，去掉可避免重复标题和挤在一起的字段。
 */
function toMarkdown(html, url) {
  const fragment = mainHtml(html).replace(
    /^\s*<header\b[\s\S]*?<\/header>/i,
    '',
  );
  const markdown = htmlToMarkdown(fragment, { baseUrl: url }).trim();
  if (markdown.length >= MIN_MARKDOWN_CHARS) return markdown;
  // 交互式页面（正文由 JS 渲染）无法转写，保留可读的说明和原文链接。
  const desc = metaDescription(html) || pageTitle(html) || '';
  return [
    '> 此页是交互式页面，正文由 JavaScript 渲染，无法直接转为 Markdown。',
    desc ? `>\n> ${desc}` : '',
    '',
    `实验步骤与验证请打开原文：${url}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------- state

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { version: 1, pages: {} };
  }
}

async function saveState(state) {
  await fsp.mkdir(STATE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await fsp.rename(tmp, STATE_FILE);
}

function pagePath(slug) {
  return path.join(PAGE_DIR, `${slug}.md`);
}

function lessonNoOf(title) {
  const m = /^(U0\.\d+|Lesson \d+[^·:]*)/.exec(title);
  return m ? m[1].trim() : '';
}

// ----------------------------------------------------------------- page write

function yaml(value) {
  const s = String(value ?? '');
  if (s === '' || /[:#\[\]{}&*?|>'"%@`]/.test(s) || s.trim() !== s) {
    return `'${s.replace(/'/g, "''")}'`;
  }
  return s;
}

function frontmatter(item, url, hash, now) {
  return [
    '---',
    'Type: source',
    `title: ${yaml(`课件 · ${item.title}`)}`,
    'Source: yungu-pages',
    'Content: 原文（HTML → Markdown）',
    'Subject: 大学软件工程 I',
    'Course: software_engineering',
    `Course-URL: ${BASE}${COURSE_PATH}`,
    `Unit: ${yaml(item.module)}`,
    `Lesson: ${yaml(lessonNoOf(item.title))}`,
    `Original-URL: ${url}`,
    `Content-SHA256: ${hash.slice(0, 16)}`,
    `FetchedAt: '${now}'`,
    'tags:',
    '  - yungu',
    '  - 课件',
    '  - 大学软件工程-I',
    'type: source',
    '---',
  ].join('\n');
}

async function writePage(item, url, hash, markdown, now) {
  const page = [
    frontmatter(item, url, hash, now),
    `# 课件 · ${item.title}`,
    '',
    `> 课程：大学软件工程 I｜单元：${item.module}｜原文：[课程页面](${url})`,
    '',
    markdown,
    '',
    '---',
    `原文：${url}`,
    '',
  ].join('\n');
  await fsp.mkdir(PAGE_DIR, { recursive: true });
  await fsp.writeFile(pagePath(item.slug), page, 'utf8');
}

/** 第一次切换到原文模式时，把旧的 39 页摘要留在点目录里，避免误删。 */
async function archiveOldSummaries() {
  const flag = path.join(STATE_DIR, 'summary-archive.done');
  if (fs.existsSync(flag)) return;
  try {
    const files = (await fsp.readdir(PAGE_DIR)).filter((f) => f.endsWith('.md'));
    if (files.length) {
      const dir = path.join(STATE_DIR, 'summaries-archive-20261204');
      await fsp.mkdir(dir, { recursive: true });
      for (const file of files) {
        await fsp.copyFile(path.join(PAGE_DIR, file), path.join(dir, file));
      }
      log(`archived ${files.length} old summaries`);
    }
  } catch (error) {
    log(`archive skipped: ${error.message}`);
  }
  await fsp.writeFile(flag, `${new Date().toISOString()}\n`, 'utf8');
}

// --------------------------------------------------------------------- index

async function rebuildIndex(items, state, now) {
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.module)) groups.set(item.module, []);
    groups.get(item.module).push(item);
  }
  // 内容没变时不刷新时间戳，避免每天一次空提交。
  const stamps = Object.values(state.pages || {})
    .map((page) => page.lastChanged)
    .filter(Boolean)
    .sort();
  const stamp = stamps.length ? stamps[stamps.length - 1] : now;
  const lines = [
    '---',
    'Type: source',
    'title: 云谷课件 · 大学软件工程 I',
    'Source: yungu-pages',
    'Subject: 大学软件工程 I',
    'Course: software_engineering',
    `Course-URL: ${BASE}${COURSE_PATH}`,
    `Lessons: ${items.length}`,
    `FetchedAt: '${stamp}'`,
    'tags:',
    '  - yungu',
    '  - 课件',
    '  - 大学软件工程-I',
    'type: source',
    '---',
    '# 云谷课件 · 大学软件工程 I',
    '',
    '- 课程：大学软件工程 I（`software_engineering`，教师 benny.zqs）',
    `- 课件来源：[hsapp.yungu.org/pages](${BASE}${COURSE_PATH})（只读页面库）`,
    `- 已收录：${items.length} 个课程页面，${groups.size} 个单元/分组`,
    `- 最近更新：${stamp}（每日自动）`,
    '',
    '> 每页保存的是页面原文（HTML 转 Markdown），保留标题、列表、表格与代码块。',
    '',
  ];
  for (const [module, list] of groups) {
    lines.push(`## ${module}`, '');
    for (const item of list) {
      lines.push(`- [${item.title}](课件/${item.slug}.md)`);
    }
    lines.push('');
  }
  lines.push(
    '## 本地文件',
    '',
    '- [A Mind For Numbers (Barbara Oakley).epub](课件/10919615-A-Mind-For-Numbers-Barbara-Oakley.epub)｜epub（旧版教学步骤附件，保留）',
    '',
  );
  await fsp.mkdir(COURSE_DIR, { recursive: true });
  const next = lines.join('\n');
  let previous = '';
  try {
    previous = await fsp.readFile(INDEX_FILE, 'utf8');
  } catch {
    // first run
  }
  if (previous === next) return false;
  await fsp.writeFile(INDEX_FILE, next, 'utf8');
  return true;
}

// ----------------------------------------------------------------------- git

async function commitAndSync(changedCount) {
  try {
    await execFileAsync(
      'git',
      ['-C', VAULT, 'add', '-A', '--', 'yungu/大学软件工程-I'],
      { timeout: 120000 },
    );
    await execFileAsync(
      'git',
      [
        '-C',
        VAULT,
        '-c',
        'user.name=Zhang San',
        '-c',
        'user.email=dev@example.com',
        'commit',
        '-q',
        '-m',
        `yungu: 页面库课件原文更新（${changedCount} 页）`,
      ],
      { timeout: 120000 },
    );
    log(`git commit ok (${changedCount} pages)`);
  } catch (error) {
    log(`git commit skipped/failed: ${String(error.message).slice(0, 300)}`);
  }
  try {
    const res = await fetch(SYNC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'yungu-pages-collector' }),
      signal: AbortSignal.timeout(5000),
    });
    await res.text();
    log('gbrain sync triggered');
  } catch (error) {
    log(`gbrain sync failed (不影响写入): ${String(error.message).slice(0, 200)}`);
  }
}

// ---------------------------------------------------------------------- main

async function main() {
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  readToken();

  const catalog = await getJson('/pages/api/catalog');
  const course = (catalog.courses || []).find(
    (c) => c.url === COURSE_PATH || c.title === 'software_engineering',
  );
  if (!course) throw new Error(`catalog 里找不到课程 ${COURSE_PATH}`);
  log(`catalog ok course=${course.title} items=${course.items}`);

  const courseHtml = await get(COURSE_PATH);
  const modules = parseModules(courseHtml);
  const items = [];
  modules.forEach((module) => {
    (module.items || []).forEach((entry) => {
      const slug = entry.href.replace(/\/+$/, '').split('/').pop();
      items.push({
        slug,
        title: entry.title,
        href: entry.href,
        module: module.title,
        kind: entry.kind,
      });
    });
  });
  log(`discovered ${items.length} pages in ${modules.length} modules`);

  const state = loadState();
  const changed = [];
  const failed = [];

  if (!DRY) await archiveOldSummaries();

  for (const item of items) {
    const url = BASE + item.href;
    try {
      const html = await get(item.href);
      const markdown = toMarkdown(html, url);
      const hash = sha256(markdown);
      const prev = state.pages[item.slug] || {};
      const isChanged = FORCE || !prev.textHash || prev.textHash !== hash;

      if (isChanged) {
        if (!DRY) {
          await fsp.mkdir(RAW_DIR, { recursive: true });
          await fsp.writeFile(
            path.join(RAW_DIR, `${item.slug}.md`),
            `${markdown}\n`,
            'utf8',
          );
          await writePage(item, url, hash, markdown, now);
        }
        changed.push(item.slug);
        log(
          `${DRY ? 'would update' : 'updated'} ${item.slug} (${markdown.length} chars)`,
        );
      }

      if (!DRY) {
        state.pages[item.slug] = {
          ...prev,
          textHash: hash,
          title: item.title,
          url,
          module: item.module,
          firstSeen: prev.firstSeen || now,
          lastChanged: isChanged ? now : prev.lastChanged || now,
          lastChecked: now,
        };
      }
    } catch (error) {
      failed.push(`${item.slug}: ${error.message}`);
      log(`FAILED ${item.slug}: ${error.message}`);
    }
  }

  const seen = new Set(items.map((i) => i.slug));
  const removed = Object.keys(state.pages).filter((s) => !seen.has(s));
  for (const slug of removed) {
    if (!state.pages[slug].removedAt) {
      state.pages[slug].removedAt = now;
      log(`removed upstream: ${slug}`);
    }
  }

  if (!DRY) {
    state.lastRunAt = now;
    state.course = { title: course.title, url: BASE + COURSE_PATH };
    await saveState(state);
    const indexChanged = await rebuildIndex(items, state, now);
    if (changed.length || removed.length || indexChanged) {
      await commitAndSync(changed.length);
    }
  }

  log(
    `done pages=${items.length} changed=${changed.length} failed=${failed.length} removed=${removed.length}${DRY ? ' (dry-run)' : ''}`,
  );
  if (failed.length) {
    fail(`${failed.length} 页失败：${failed.slice(0, 5).join('; ')}`);
  }
}

main().catch((error) => {
  fail(error?.stack || error?.message || String(error));
});