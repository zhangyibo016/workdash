/**
 * 纪要拉取/访问总开关。
 *
 * 默认关闭：纪要中心只显示任务，不再从 recording-share 拉取纪要，也不再
 * 提供单篇纪要访问。需要恢复时在 `.env` 加：
 *
 *   RECORDING_SHARE_TRANSCRIPTS=on
 *
 * 然后重启 app 容器。
 */
const FLAG = 'RECORDING_SHARE_TRANSCRIPTS';

export function transcriptsEnabled() {
  return String(process.env[FLAG] || '').toLowerCase() === 'on';
}

export const TRANSCRIPTS_DISABLED_MESSAGE = '纪要拉取与访问已暂停';