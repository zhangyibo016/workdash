/**
 * 把 WorkDash 的课堂纪要自动交到 recording-share。
 *
 * 触发条件（与用户约定一致）：
 *  - 上传会议时选了「科目」，且该科目能在 recording-share 当前课表里找到；
 *  - 任务与会议在同一天（北京时间）；
 *  - 任务仍是 assigned（没交过、没请假、没过期），且没超过最终截止。
 *
 * 默认优先交 WorkDash 生成的完整课堂纪要（Markdown 正文，含总结和完整
 * 转写），日期头只在发送时补在请求体里，不改动本地纪要。原始录音是最后
 * 手段：只有纪要文本为空时才上传，因为平台对上传录音自己跑 ASR，客户端
 * 无法把 `Date:` 头写进它生成的正文。
 * 需要恢复「录音优先」时设置 RECORDING_SHARE_SUBMIT_VIA=recording。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { downloadObjectToFile } from '@/lib/meetingPipeline/storage';
import {
  recordingShareConfig,
  rsFetch,
  rsSubmitTranscript,
  rsUploadRecording,
} from '@/lib/recordingShare';
import {
  beijingDate,
  meetingDateKey,
  pickMatchingTask,
  withDateHeader,
} from '@/lib/recordingShareMatch';

const MAX_AUDIO_BYTES = 500 * 1024 * 1024;
// 平台正文上限 200000 字，超出会 413。
const MAX_TEXT_CHARS = 200000;

function submitMode() {
  return String(process.env.RECORDING_SHARE_SUBMIT_VIA || 'transcript')
    .trim()
    .toLowerCase();
}

function shouldFallbackToText(error) {
  if (!error) return true;
  if (!error.status) return true; // 网络/超时
  if (error.status >= 500) return true;
  if (error.status === 413 || error.status === 415 || error.status === 422) {
    return true;
  }
  return (
    error.status === 409 &&
    /asr is not configured/i.test(error.detail || error.message || '')
  );
}

function isAlreadySubmitted(error) {
  return (
    error?.status === 409 &&
    /already submitted/i.test(error?.detail || error?.message || '')
  );
}

async function uploadAudioForTask({ taskId, audioKey, jobId }) {
  const ext =
    path.extname(String(audioKey || '')).slice(1).toLowerCase() || 'mp3';
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'recording-share-'));
  const filePath = path.join(tmpDir, `recording.${ext}`);
  try {
    await downloadObjectToFile(audioKey, filePath);
    const stat = await fs.stat(filePath);
    if (!stat.size) {
      throw Object.assign(new Error('录音文件为空'), { status: 422 });
    }
    if (stat.size > MAX_AUDIO_BYTES) {
      throw Object.assign(
        new Error(`录音超过 500 MB（${stat.size} bytes）`),
        { status: 413 },
      );
    }
    return await rsUploadRecording(taskId, {
      filePath,
      filename: `class-${jobId}.${ext}`,
      ext,
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function submitText({ task, text, meta, fallbackFrom }) {
  // 日期必须来自任务；拿不到就宁可失败，也不要交一篇注定 date_wrong −7 的稿。
  const day = beijingDate(task.starts_at);
  if (!day) {
    return {
      status: 'failed',
      via: 'transcript',
      ...meta,
      error: '任务缺少可解析的 starts_at，无法写日期头',
    };
  }

  // 平台按正文开头的日期核对任务日期，缺了结算扣 7 分。日期取任务
  // starts_at 的上海日期，不用本地日期；只在请求体里补，不改本地纪要。
  let body = withDateHeader(text, task.starts_at);
  let truncated = false;
  if (body.length > MAX_TEXT_CHARS) {
    // 平台上限 200000 字，超了会 413。整篇不交等于按逾期扣 15 分，
    // 截断保留前半篇至少能拿按时分；日期头在最前面，不会丢。
    console.warn('[recording-share] 文本超过平台上限，截断后提交', {
      taskId: task.id,
      chars: body.length,
      limit: MAX_TEXT_CHARS,
    });
    body = body.slice(0, MAX_TEXT_CHARS);
    truncated = true;
  }

  try {
    const result = await rsSubmitTranscript(task.id, body);
    console.log('[recording-share] 已交文本稿', {
      ...meta,
      transcriptId: result?.id,
      charCount: result?.char_count,
      fallback: Boolean(fallbackFrom),
    });
    return {
      status: 'submitted',
      via: 'transcript',
      fallbackFrom: fallbackFrom?.detail || null,
      ...meta,
      truncated: truncated || undefined,
      result,
    };
  } catch (error) {
    if (isAlreadySubmitted(error)) {
      return {
        status: 'skipped',
        via: 'transcript',
        reason: '平台已收过这篇纪要',
        ...meta,
      };
    }
    console.error('[recording-share] 文本交稿失败', { ...meta, error });
    return {
      status: 'failed',
      via: 'transcript',
      ...meta,
      error: error.message,
    };
  }
}

async function submitAudio({ task, audioKey, jobId, meta }) {
  try {
    const result = await uploadAudioForTask({
      taskId: task.id,
      audioKey,
      jobId,
    });
    console.log('[recording-share] 已上传录音', {
      ...meta,
      transcriptId: result?.id,
      charCount: result?.char_count,
    });
    return { status: 'submitted', via: 'recording', ...meta, result };
  } catch (error) {
    if (isAlreadySubmitted(error)) {
      return {
        status: 'skipped',
        via: 'recording',
        reason: '平台已收过这篇纪要',
        ...meta,
      };
    }
    console.warn('[recording-share] 录音上传失败', {
      ...meta,
      status: error.status,
      detail: error.detail || error.message,
    });
    return {
      status: 'failed',
      via: 'recording',
      ...meta,
      error,
      canFallback: shouldFallbackToText(error),
    };
  }
}

/**
 * 自动交稿入口。永远不抛异常给会议流水线；返回结果用于日志/排查。
 */
export async function autoSubmitMeetingToRecordingShare({
  jobId,
  subject,
  meetingDate,
  note,
  audioKey,
  createdAt,
} = {}) {
  const cfg = recordingShareConfig();
  if (!cfg.configured) {
    return { status: 'skipped', reason: 'RECORDING_SHARE_TOKEN 未配置' };
  }
  if (process.env.RECORDING_SHARE_AUTO_SUBMIT === 'false') {
    return { status: 'skipped', reason: 'RECORDING_SHARE_AUTO_SUBMIT=false' };
  }
  if (!subject) {
    return { status: 'skipped', reason: '会议没有选择科目' };
  }

  let tasks;
  try {
    tasks = await rsFetch('/tasks', { timeout: 15000 });
  } catch (error) {
    console.error('[recording-share] 拉取任务失败', { jobId, error });
    return { status: 'failed', error: error.message };
  }

  const task = pickMatchingTask(tasks, { subject, meetingDate, createdAt });
  if (!task) {
    return {
      status: 'skipped',
      reason: `没有匹配任务：${subject} @ ${meetingDateKey(meetingDate) || '未知日期'}`,
    };
  }

  const meta = {
    taskId: task.id,
    course: task.course_name,
    startsAt: task.starts_at,
    subject,
    meetingDate,
  };

  // 过了最终截止就别再发写请求了，平台也会 409。
  const deadline = Date.parse(task.deadline_at || '');
  if (Number.isFinite(deadline) && Date.now() > deadline) {
    return {
      status: 'skipped',
      reason: `已过最终截止 ${task.deadline_at}`,
      ...meta,
    };
  }

  const text = typeof note === 'string' ? note.trim() : '';
  const mode = submitMode();

  // 录音优先是可选的旧行为。默认先走文本，避免平台 ASR 生成的正文缺日期。
  if (mode === 'recording' && audioKey) {
    const audio = await submitAudio({ task, audioKey, jobId, meta });
    if (audio.status === 'submitted' || audio.status === 'skipped') {
      return audio;
    }
    if (!audio.canFallback) {
      const { canFallback, ...rest } = audio;
      return rest;
    }
    if (text) {
      return submitText({
        task,
        text,
        meta,
        fallbackFrom: audio.error,
      });
    }
    const { canFallback, ...rest } = audio;
    return rest;
  }

  if (text) {
    return submitText({ task, text, meta });
  }

  // 没有文本时才用录音兜底；这条路径的日期由平台 ASR 生成，客户端控制不到。
  if (audioKey) {
    const audio = await submitAudio({ task, audioKey, jobId, meta });
    const { canFallback, ...rest } = audio;
    return rest;
  }

  return { status: 'failed', ...meta, error: '录音和文本都为空' };
}