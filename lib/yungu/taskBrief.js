/**
 * lib/yungu/taskBrief.js — 服务端拼一条作业的「上下文正文」（CTX 围栏里的内容）。
 *
 * 问 Hermes 面板每次发送都做两件事：拿这段正文 + 把附件取回来分流（图片走
 * image.attach_bytes，文档正文已经在这里）。于是那条消息的结构是：
 *
 *   <<<CTX>>> 纪律 + 作业信息 + 要求正文 + 附件清单 + 附件正文 <<<END_CTX>>> 我的问题
 *
 * 为什么在服务器上做而不是浏览器上做：附件字节要在服务端经 preview_file 转 PDF
 * 才谈得上提取，浏览器那一路任何一步失败都只是静悄悄少一块内容，于是 Hermes
 * 拿着半截材料照样自信作答。这里每个附件都记「读到了多少字 / 为什么读不到」，
 * 读不到的直接写进正文，让它照着纪律第 4 条说实话。
 *
 * 图片不塞 base64 进文本：容器是 Linux，lib/hermes/ocr.js 只在 macOS 生效，
 * 服务端 OCR 恒为空。图片一律交回给面板走图像内容，这里只点名它存在。
 */

import {
  ASSIGNMENT_DISCIPLINE,
  getSubmission,
  getTaskContext,
  readAttachment,
} from '@/lib/mcp/tools/yungu';

/** 单个附件正文上限。超过的部分标注截断。 */
const PER_ATTACHMENT_CHARS = 30_000;
/** 整条上下文上限，避免一条消息把窗口挤没。 */
const TOTAL_CHARS = 140_000;
/** 同时提取的附件数。LibreOffice 转换是秒级的，串行会把发送拖太久。 */
const CONCURRENCY = 2;

const REASON_TEXT = {
  unknown_attachment: '在作业附件里找不到这个 id',
  upstream_error: '云谷预览端点没有返回文件',
  too_large: '附件过大，超过读取上限',
  extract_failed: '转成 PDF 后仍没能提取出文字',
  unsupported: '这个格式没有可用的文字提取器',
  empty: '提取结果为空（扫描件/图片型 PDF，页面里没有文字层）',
  renderer_missing: '需要把页面渲染成图片来读，但运行环境没有 PDF 渲染器',
  zip_unparseable: '压缩包结构读不出来（可能损坏或用了不支持的压缩方法）',
  archive_no_text: '压缩包里全是图片/二进制，没有文本文件',
};

function reasonText(error) {
  const reason = error?.reason;
  if (reason && REASON_TEXT[reason]) return REASON_TEXT[reason];
  return String(error?.message || '').slice(0, 120) || '读取失败';
}

/**
 * readAttachment 的返回压成 { kind, text, note }。
 * 图片走 __mcpContent（text 是 JSON、image 是 base64），base64 丢掉：它不该进
 * 文本消息，该走 image.attach_bytes。
 */
/**
 * readAttachment 的返回压成 { kind, text, note, pages }。
 *
 * 两种 payload 带 `__mcpContent`：真图片附件（image block 就是原图）和扫描件
 * （image block 是渲染出来的页面）。两者的共同点是「内容由图像通道递」，所以
 * base64 在这里一律丢掉——它不该进文本消息。丢掉的同时要把**页码**留下，
 * 面板靠 `?page=N` 逐页向 /api/yungu/attachment/[id] 取图（服务端已缓存，
 * 不会再下一遍原文件）。
 */
function flatten(payload) {
  const blocks = Array.isArray(payload?.__mcpContent)
    ? payload.__mcpContent
    : null;
  // 带 image block 的那两种（真图片 / 扫描页第 1 趟）：JSON 元数据藏在 text 块里；
  // 扫描页第 2 趟（pageImages:'cache'）本来就是普通对象，直接用
  let info = payload || {};
  if (blocks) {
    try {
      info = JSON.parse(
        blocks.find((block) => block?.type === 'text')?.text || '{}',
      );
    } catch {
      info = {};
    }
  }
  if (info.kind === 'scanned') {
    return {
      kind: 'scanned',
      // 扫描件可能带一点文字层（页码、条码），交回来的是那部分
      text: String(info.text || '').trim(),
      note: String(info.note || '').trim(),
      pages: (Array.isArray(info.pages) ? info.pages : [])
        .map((page) => Number(page))
        .filter((page) => Number.isFinite(page) && page >= 1),
      pageCount: Number(info.pageCount) || 0,
    };
  }
  if (blocks) {
    return { kind: 'image', text: String(info.ocrText || '').trim(), note: '' };
  }
  const text = String(payload?.text || '').trim();
  return {
    kind: payload?.kind || 'text',
    text,
    note: text ? '' : '这个附件没有提取出文字内容。',
    truncated: Boolean(payload?.truncated),
  };
}

/** 小并发池：按顺序取结果，槽位失败返回 null。 */
async function mapPool(items, worker, limit = CONCURRENCY) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, () =>
    (async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await worker(items[index], index);
      }
    })(),
  );
  await Promise.allSettled(runners);
  return results;
}

/**
 * 附件正文块：`[Attached file: 名称]` + 换行 + 三反引号包裹的正文。
 * 正文里本身有 ``` 时把围栏加长一位，否则附件里的代码块会提前把围栏关掉。
 */
function attachmentBlock(name, body) {
  const fence = body.includes('```') ? '````' : '```';
  return `[Attached file: ${name}]\n${fence}\n${body}\n${fence}`;
}

/**
 * 一条作业的完整上下文正文（不含围栏，围栏由面板加）。
 * @param {string} taskPublishId
 * @param {{ includeSubmission?: boolean }} [options]
 * @returns {Promise<{ context: string, meta: object }>}
 */
export async function buildTaskBrief(
  taskPublishId,
  { includeSubmission = true } = {},
) {
  const context0 = await getTaskContext({ taskPublishId });

  const readable = [];
  const unreadable = [];
  for (const attachment of context0.attachments || []) {
    if (!attachment.id) {
      unreadable.push({
        name: attachment.name,
        why: '外链附件，没有文件 id，取不到正文',
      });
      continue;
    }
    if (attachment.readable === false) {
      unreadable.push({ name: attachment.name, why: '这个格式无法提取正文' });
      continue;
    }
    readable.push(attachment);
  }

  const read = await mapPool(readable, async (attachment) => {
    try {
      const payload = await readAttachment({
        attachmentId: String(attachment.id),
        taskPublishId,
        // 页面图只落盘、不进正文：面板随后按 ?page=N 取，简报里塞 base64 是纯浪费
        pageImages: 'cache',
      });
      const flat = flatten(payload);
      if (flat.kind === 'scanned') {
        return {
          ok: true,
          kind: 'scanned',
          id: attachment.id,
          name: attachment.name,
          text: flat.text,
          pages: flat.pages,
          pageCount: flat.pageCount,
        };
      }
      if (flat.kind === 'image') {
        // 图片交回面板走 image.attach_bytes；服务端 OCR 在 Linux 上是空的。
        return {
          ok: true,
          kind: 'image',
          id: attachment.id,
          name: attachment.name,
          text: flat.text,
        };
      }
      if (!flat.text) {
        return {
          ok: false,
          name: attachment.name,
          id: attachment.id,
          why: flat.note || REASON_TEXT.empty,
        };
      }
      return {
        ok: true,
        kind: 'document',
        name: attachment.name,
        id: attachment.id,
        text: flat.text,
        truncated: flat.truncated,
      };
    } catch (error) {
      return {
        ok: false,
        name: attachment.name,
        id: attachment.id,
        why: reasonText(error),
      };
    }
  });

  const blocks = [];
  const images = [];
  let readCount = 0;
  let used = 0;
  for (const item of read) {
    if (!item) continue;
    // 扫描件那句「内容在图上」的说明只贴在当前这一条附件前面
    let blockLead = '';
    if (item.kind === 'scanned') {
      // 页面图交回面板逐页 image.attach_bytes；服务端 OCR 在 Linux 上是空的
      for (const page of item.pages) {
        images.push({
          id: item.id,
          page,
          name: `${item.name} 第${page}页`,
          hasText: Boolean(item.text),
        });
      }
      const lead =
        `[Attached file: ${item.name}]（扫描件/内容在图上：共 ${
          item.pageCount || item.pages.length
        } 页，第 ${item.pages.join('、')} 页已作为图片附在本条消息里，` +
        '请读图中的题干、表格与批注作答）';
      if (!item.text) {
        blocks.push(lead);
        continue; // 没文字可贴：只作为图像内容发，不占正文额度
      }
      blockLead = lead;
      readCount += 1;
    } else if (item.kind === 'image') {
      images.push({
        id: item.id,
        name: item.name,
        hasText: Boolean(item.text),
      });
      if (!item.text) continue; // 没有 OCR 文字：只作为图像内容发，不占正文额度
      readCount += 1;
    } else if (!item.ok) {
      unreadable.push({ name: item.name, why: item.why });
      continue;
    } else {
      readCount += 1;
    }
    let body = item.text;
    const clipped = [];
    if (body.length > PER_ATTACHMENT_CHARS) {
      body = body.slice(0, PER_ATTACHMENT_CHARS);
      clipped.push(`原文超过 ${PER_ATTACHMENT_CHARS} 字，已截断`);
    }
    if (item.truncated) clipped.push('上游提取时已经截断过');
    const budget = TOTAL_CHARS - used;
    if (budget <= 0) {
      unreadable.push({
        name: item.name,
        why: '整条上下文超过长度上限，未附正文',
      });
      continue;
    }
    if (body.length > budget) {
      body = body.slice(0, budget);
      clipped.push(`为放进一条消息，这里截到 ${budget} 字`);
    }
    used += body.length;
    blocks.push(
      [
        clipped.length ? `（${clipped.join('；')}）` : '',
        item.kind === 'image' ? '（以下是图片的 OCR 文字，图本身另附）' : '',
        blockLead,
        attachmentBlock(item.name, body),
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  const sections = [
    '你正在协助我完成一条作业。回答我的问题时必须遵守：',
    ASSIGNMENT_DISCIPLINE,
    '',
    `作业标题：${context0.title}`,
    `课程：${context0.courseName || '未知'}`,
    `截止时间：${context0.deadline || '未提供'}`,
    `提交状态：${context0.doTaskStatus || '未知'}`,
    '',
    '【作业要求正文】',
    context0.requirementText || '（无文字要求）',
    '',
    '【本作业的附件】',
    ...(context0.attachments || []).map((a) => `- ${a.name}`),
    '',
    '【附件正文】',
    blocks.length ? blocks.join('\n') : '（没有可提取文字的附件正文）',
  ];

  if (unreadable.length > 0) {
    sections.push(
      '',
      '【读取失败的附件】以下附件我读取失败，你看不到正文：' +
        unreadable.map((item) => `${item.name}（${item.why}）`).join('；') +
        '。如果问题涉及它，请直接说我读不到，并让我手动提供内容，不要猜测其中内容。',
    );
  }

  // 我已提交的附件：只列名字。正文要再跑一遍转换器，首条消息会慢得很明显。
  if (includeSubmission) {
    try {
      const submission = await getSubmission({ taskPublishId });
      const files = Array.isArray(submission?.files) ? submission.files : [];
      if (files.length > 0) {
        sections.push(
          '',
          `【我之前已经提交的附件】共 ${files.length} 个（正文未附）：` +
            files.map((file) => `${file.name ?? '未命名文件'}`).join('、') +
            '。如果问题涉及这些文件的内容，直接说我需要提供正文，不要猜测。',
        );
      }
    } catch {
      // 提交记录读不到不影响作业本身。
    }
  }

  const meta = {
    taskPublishId: context0.taskPublishId,
    title: context0.title,
    courseName: context0.courseName ?? null,
    deadline: context0.deadline ?? null,
    attachmentTotal: (context0.attachments || []).length,
    attachmentRead: readCount,
    attachmentFailed: unreadable,
    images,
    chars: sections.join('\n').length,
  };

  return { context: sections.join('\n'), meta };
}
