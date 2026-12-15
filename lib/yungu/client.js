import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SESSION_PATH = path.join(os.homedir(), '.yungu', 'session.json');
const REQUEST_TIMEOUT_MS = 45000;

export const SESSION_EXPIRED_CODES = new Set([1000, 9001]);

export class YunguError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'YunguError';
    Object.assign(this, detail);
  }
}

export function readSession() {
  if (!fs.existsSync(SESSION_PATH)) {
    throw new YunguError('未找到云谷会话文件', { reason: 'no_session' });
  }
  let session;
  try {
    session = JSON.parse(fs.readFileSync(SESSION_PATH, 'utf8'));
  } catch {
    throw new YunguError('云谷会话文件无法解析', { reason: 'bad_session' });
  }
  if (!session?.sessionId || !session?.baseUrl) {
    throw new YunguError('云谷会话文件缺少 sessionId 或 baseUrl', {
      reason: 'bad_session',
    });
  }
  return session;
}

async function call(
  session,
  pathname,
  { method = 'GET', query, body, headers, baseUrl } = {},
) {
  // `baseUrl` lets one caller reach a *different* 云谷 origin than the main app
  // (evaluation / profile / ai / …) while sharing the same `SESSION` cookie —
  // the cookie is scoped to `.yungu.org`, so every subdomain accepts it. See
  // lib/yungu/domains.js for the allow-list; unknown hosts never get here.
  const url = new URL(pathname, baseUrl || session.baseUrl);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      signal: controller.signal,
      headers: {
        cookie: `SESSION=${session.sessionId}; cookie-language=cn`,
        accept: 'application/json, text/plain, */*',
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new YunguError('云谷返回了非 JSON 响应', {
        reason: 'parse_error',
        status: res.status,
        body: text.slice(0, 200),
      });
    }
    if (data.ifLogin === false || SESSION_EXPIRED_CODES.has(data.code)) {
      throw new YunguError('云谷会话已过期，请重新登录', {
        reason: 'session_expired',
        code: data.code,
      });
    }
    return { httpStatus: res.status, ...data };
  } catch (error) {
    if (error instanceof YunguError) throw error;
    if (error.name === 'AbortError') {
      throw new YunguError('云谷请求超时', { reason: 'timeout' });
    }
    throw new YunguError(`云谷请求失败：${error.message}`, {
      reason: 'network_error',
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `GET https://task.yungu.org/api/preview_file?id=<fileId>` — 附件字节的上游。
 *
 * 三条已知脾气（都是线上实测出来的，改这条 URL 前先读这段）：
 *  - 它会把 Office / iWork / EPUB **转成 PDF** 再回吐，所以拿到的字节类型和扩展名
 *    可以完全不符；反过来 zip / epub 它**不转**，原样给 zip 字节，Content-Type 还
 *    谎报 image/png。管道选择必须看字节魔数，见 lib/hermes/extractContent.js。
 *  - 它 302 到 OSS 的签名地址，HEAD 请求回来的只有 application/xml、长度不可信，
 *    所以尺寸要靠带 Range 的 GET 或流式计数得到。
 *  - 它**不需要**登录 cookie（对比下面的 resolveOriginalFileUrl），所以能在没有会话
 *    的采集/渲染路径上用。
 */
export const FILE_HOST = 'https://task.yungu.org';

export function previewFileUrl(fileId) {
  return `${FILE_HOST}/api/preview_file?id=${encodeURIComponent(String(fileId))}`;
}

/**
 * `GET /api/new_download_file?id=<fileId>` — resolves to the file as it was
 * originally uploaded, via a 302 to a temporary signed OSS URL.
 *
 * This is the counterpart to `/api/preview_file`, which converts document
 * formats to PDF before serving them: a `.pages`/`.docx`/`.numbers` attachment
 * comes back from preview_file as PDF bytes under its original name, so saving
 * it produces a file the OS refuses to open ("格式无效"). The original is the one
 * to download.
 *
 * The signed URL carries `Expires`, so it cannot be cached — callers must
 * re-resolve per request.
 *
 * Unlike preview_file, this one *requires* the session: without the cookie it
 * answers `{ifLogin:false}` instead of a Location header, so it is also the
 * safer of the two to lean on.
 *
 * @param {string|number} fileId
 * @returns {Promise<string>} absolute URL of the original bytes
 */
export async function resolveOriginalFileUrl(fileId) {
  const session = readSession();
  // The id rides in the query string, not a path segment — and the parameter is
  // `id`, not `fileId`: the latter answers 200 with an empty body and no
  // Location, which is indistinguishable from a dead session unless you know.
  const url = new URL('/api/new_download_file', session.baseUrl);
  url.searchParams.set('id', String(fileId));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        cookie: `SESSION=${session.sessionId}; cookie-language=cn`,
        accept: '*/*',
      },
    });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      return new URL(location, session.baseUrl).toString();
    }
    // Not a redirect: either the session died (code 1000) or the id is unknown.
    // Both surface as a missing Location, but only the second is worth retrying
    // through preview_file, so report the status and let the caller fall back.
    throw new YunguError('云谷未返回原件下载地址', {
      reason: 'no_original',
      status: res.status,
    });
  } catch (error) {
    if (error instanceof YunguError) throw error;
    if (error.name === 'AbortError') {
      throw new YunguError('云谷原件地址请求超时', { reason: 'timeout' });
    }
    throw new YunguError(`云谷原件地址请求失败：${error.message}`, {
      reason: 'network_error',
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `GET /api/getTaskResult?taskId=<taskPublishId>` returns the caller's own
 * submission scaffold, including any `fileList` already stored for the task.
 * The platform rejects the internal numeric taskId (code 1039 任务不存在) — only
 * the taskPublishId works here, which is why the collector and this client both
 * key off taskPublishId.
 */
export async function getTaskResult(taskPublishId) {
  const result = await call(readSession(), '/api/getTaskResult', {
    query: { taskId: taskPublishId },
  });
  if (!result.status || result.code !== 0) {
    throw new YunguError(`读取提交记录失败：${result.message || result.code}`, {
      reason: 'read_failed',
      code: result.code,
    });
  }
  return result.content;
}

/**
 * `GET` any 云谷 read endpoint and return its `content`.
 *
 * Most `/api/*` reads share the same envelope (`status` + `code` + `content`), so
 * one helper covers the long tail — the courseware tree, the course list, the
 * classroom app's material/library endpoints — instead of a bespoke function per
 * endpoint. A business rejection (`status:false`, or a non-zero `code`) is
 * surfaced as a YunguError so callers never mistake an error page for data.
 *
 * `options.baseUrl` reaches a sibling 云谷 sub-domain (see lib/yungu/domains.js)
 * with the same session cookie; omit it for the main app.
 *
 * @param {string} pathname e.g. `/api/listUnitUnderCourseStudent`
 * @param {Record<string, unknown>} [query]
 * @param {{baseUrl?: string}} [options]
 * @returns {Promise<unknown>} the envelope's `content`
 */
export async function yunguGet(pathname, query, options = {}) {
  const result = await call(readSession(), pathname, { ...options, query });
  if (result.status === false || (result.code !== undefined && result.code !== 0)) {
    throw new YunguError(
      `${pathname} 读取失败：${result.message || result.code}`,
      { reason: 'read_failed', code: result.code },
    );
  }
  return result.content;
}

/**
 * Raw authenticated call: returns the whole envelope (`status` / `code` /
 * `message` / `content`) without judging it. Used by the generic read-only MCP
 * tool, which must surface a business error verbatim rather than guess at it.
 */
export async function yunguRequest(pathname, options = {}) {
  return call(readSession(), pathname, options);
}

/**
 * `POST /api/messageCenter/read` — marks station messages read on the platform.
 *
 * The shape comes from the platform's own bundle (chunk 267 of the
 * 20260922090917 build): the body is `{ ids: [...] }` and the request *must*
 * carry `domain: task`, or the service rejects it. `ids` are the numeric
 * `messageId`s, not the string normalised id.
 *
 * There is no server-side delete endpoint anywhere in `/api/messageCenter/*`, so
 * "抹除" is local: after this call the collector's unread-only feed stops
 * returning the message on its own. An empty list is a no-op, matching the
 * front-end which short-circuits before calling.
 */
export async function markMessagesRead(ids) {
  const list = (Array.isArray(ids) ? ids : [ids])
    .map((id) => Number(id))
    .filter((id) => Number.isFinite(id));
  if (!list.length) return { status: true, skipped: true };

  const result = await call(readSession(), '/api/messageCenter/read', {
    method: 'POST',
    headers: { domain: 'task' },
    body: { ids: list },
  });
  // `call` only throws for a dead session; a business rejection comes back as a
  // normal envelope, so surface it rather than reporting a false success and
  // dropping the message from the local snapshot.
  if (result.status === false) {
    throw new YunguError(`标记已读失败：${result.message || result.code}`, {
      reason: 'read_failed',
      code: result.code,
    });
  }
  return result;
}

/**
 * `POST /api/upload_file` — multipart/form-data with the field named `file`
 * (singular). antd posts one file per request even when the picker allows
 * multiple, so this helper is intentionally single-file.
 *
 * Success looks like `{status:true, ifLogin:true, code:3007, content:[{...}]}`.
 * Note the 3007: uploads do not use the `code:0` envelope the read endpoints
 * use, so the caller must check `status`/`ifLogin` rather than `code === 0`.
 * The payload is `content[0]`; the UI then sets `isDownload = true` on it.
 */
export async function uploadTaskFile({ buffer, name, type }) {
  const session = readSession();
  const form = new FormData();
  form.append(
    'file',
    new Blob([buffer], { type: type || 'application/octet-stream' }),
    name,
  );

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  let result;
  try {
    const res = await fetch(new URL('/api/upload_file', session.baseUrl), {
      method: 'POST',
      signal: controller.signal,
      headers: {
        cookie: `SESSION=${session.sessionId}; cookie-language=cn`,
        accept: 'application/json, text/plain, */*',
        authorization: 'authorization-text',
      },
      body: form,
    });
    const text = await res.text();
    try {
      result = JSON.parse(text);
    } catch {
      throw new YunguError('云谷上传返回了非 JSON 响应', {
        reason: 'parse_error',
        status: res.status,
        body: text.slice(0, 200),
      });
    }
  } catch (error) {
    if (error instanceof YunguError) throw error;
    if (error.name === 'AbortError') {
      throw new YunguError('云谷上传超时', { reason: 'timeout' });
    }
    throw new YunguError(`云谷上传失败：${error.message}`, {
      reason: 'network_error',
    });
  } finally {
    clearTimeout(timer);
  }

  if (result.ifLogin === false || SESSION_EXPIRED_CODES.has(result.code)) {
    throw new YunguError('云谷会话已过期，请重新登录', {
      reason: 'session_expired',
      code: result.code,
    });
  }
  if (!result.status) {
    throw new YunguError(
      `上传「${name}」失败：${result.message || result.code}`,
      {
        reason: 'upload_failed',
        code: result.code,
      },
    );
  }
  const file = Array.isArray(result.content) ? result.content[0] : null;
  if (!file?.fileId) {
    throw new YunguError(`上传「${name}」成功但未返回 fileId`, {
      reason: 'upload_no_fileid',
    });
  }
  return { ...file, isDownload: true };
}

/**
 * Payload for `POST /api/users/taskPublish/status` with `status: 4`, the
 * student's own "标记为已交" action. Split out pure so it can be unit tested
 * without a session or network.
 *
 * `taskId` must be the *internal* numeric taskId, not the taskPublishId: the
 * endpoint answers 任务不存在 (code 1039) for the publish id. For a personal
 * task the caller's own id rides in `userIds`; a group task (distributionType
 * 2) moves it to `teamIds` and sends `userIds: null`.
 */
export function buildMarkSubmittedPayload({
  taskId,
  userId,
  distributionType = 1,
  teamId,
}) {
  const isGroup = Number(distributionType) === 2;
  return {
    status: 4,
    taskId,
    userIds: isGroup ? null : userId != null ? [userId] : [],
    teamIds: isGroup && teamId != null ? [teamId] : null,
  };
}

/**
 * `POST /api/users/taskPublish/status` — mark a task that requires no
 * attachment as submitted (已交) without uploading anything.
 *
 * Shape comes from the platform's own student bundle (chunk 68 of the
 * 20261002023909 build, `studyActivity/handIn`). This is a real write: the
 * teacher sees the task as 已完成, so only offer it for tasks the platform
 * itself allows it on (`needEnclosure === false`, still 未交, not expired).
 *
 * `userId` resolution order: explicit argument (callers pass the task's own
 * `stuId` as fallback) → `session.userId` from session.json. An unresolved id
 * used to send `userIds: []`, which the platform answered with the cryptic
 * 「当前学生没有收到这个任务」 — fail locally with an actionable message
 * instead.
 */
export async function markTaskSubmitted({
  taskId,
  distributionType,
  teamId,
  userId,
}) {
  const session = readSession();
  const resolvedUserId = userId ?? session.userId;
  if (resolvedUserId == null && Number(distributionType) !== 2) {
    throw new YunguError(
      '缺少平台用户 ID：session.json 没有 userId 字段，任务快照也没有 stuId。' +
        '运行 scripts/yungu-set-session.sh 重配会话，或手动向 session.json 补 ' +
        'userId（取自 https://task.yungu.org/api/currentUser 的 content.userId）。',
      { reason: 'no_user_id' },
    );
  }
  const body = buildMarkSubmittedPayload({
    taskId,
    distributionType,
    teamId,
    userId: resolvedUserId,
  });
  const result = await call(session, '/api/users/taskPublish/status', {
    method: 'POST',
    body,
  });
  if (result.status === false) {
    throw new YunguError(`标记为已提交失败：${result.message || result.code}`, {
      reason: 'mark_failed',
      code: result.code,
    });
  }
  return result;
}

/**
 * `POST /api/submitTaskResult` — the real homework submission. This is
 * irreversible: it lands in the teacher's grading queue.
 *
 * Field names come from the student submit form (chunk 393 of the
 * 20260924213209 build, `stuPublish`): `taskId` carries the taskPublishId,
 * `content` is the raw text for the plain-text composer (textStatus 0) or
 * editor HTML for the long-text composer (textStatus 1), and `fileList` is the
 * array returned by the upload endpoint, not the raw browser File objects.
 */
export async function submitTaskResult(payload) {
  const result = await call(readSession(), '/api/submitTaskResult', {
    method: 'POST',
    body: payload,
  });
  if (!result.status || result.code !== 0) {
    throw new YunguError(`提交失败：${result.message || result.code}`, {
      reason: 'submit_failed',
      code: result.code,
    });
  }
  return result;
}

/**
 * The platform rejects a submission whose creator list is empty with
 * `请选择创作人`. `studentIds` is that list: in the student submit form
 * (chunk 393, `publish(e, t, n)` → `addResult/submit`) it is built as
 *   studentIds: distributioType && 1 !== distributioType ? [] : e
 *   teamList:   "task" === taskTips && 2 === distributioType ? e : []
 * i.e. for a personal task (distributioType 1) it is the caller's own student
 * id, and for a group task (distributioType 2) the ids move to `teamList`
 * instead. Omitting the field entirely produces the error above.
 */
export function buildSubmitPayload({
  taskPublishId,
  text,
  fileList,
  courseId = 0,
  stuId,
  distributioType = 1,
  richText = false,
  markHighlightMoment = 0,
}) {
  const isGroup = Number(distributioType) === 2;
  const creatorIds = stuId ? [String(stuId)] : [];
  return {
    taskId: String(taskPublishId),
    content: text || '',
    textStatus: richText ? 1 : 0,
    courseId: courseId || 0,
    typeSource: courseId ? 1 : 2,
    type: 1,
    fileList: fileList || [],
    labelModelList: [],
    studentIds: isGroup ? [] : creatorIds,
    teamList: isGroup ? creatorIds : [],
    markHighlightMoment,
    typeWorkModelList: null,
    scopeList: null,
    templateId: null,
    contentTemplate: null,
    redisValue: null,
    id: null,
  };
}
