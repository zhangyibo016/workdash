/**
 * lib/yungu/domains.js — 云谷各站点的白名单。
 *
 * 云谷不是一个站点，而是一组共享同一个 `SESSION` cookie 的子域：主应用在
 * `task.yungu.org`，综合评价/画像/相册/智能排课/AI 助教各在自己的子域上。
 * cookie 的作用域是 `.yungu.org`，所以同一个会话拿去请求这些子域即可（实测
 * 全部返回 `status:true`）。
 *
 * 这个文件是「能去哪些域」的唯一出处：`lib/yungu/apiAccess.js` 用它校验
 * `yungu_api_get` 传进来的域名，`lib/yungu/client.js` 用它把域名解析成 base
 * URL。不在表里的域名一律拒绝，避免只读调用器变成任意 SSRF 跳板。
 *
 * 纯数据 + 纯函数，无网络、无 vault 依赖，方便单测。
 */

/**
 * 域名 key → 基址。
 *
 * `task` 刻意留成「用会话里的 baseUrl」，而不是写死 https://task.yungu.org：
 * 会话文件（~/.yungu/session.json）可能指向自建/测试环境，主站要以它为准。
 */
export const YUNGU_DOMAINS = {
  task: null,
  evaluation: 'https://evaluation.yungu.org',
  profile: 'https://profile.yungu.org',
  ai: 'https://ai.yungu.org',
  'smart-scheduling': 'https://smart-scheduling.yungu.org',
  newphoto: 'https://newphoto.yungu.org',
  leave: 'https://leave.yungu.org',
};

/** 域名 key 的中文说明，给工具描述和错误提示用。 */
export const YUNGU_DOMAIN_LABELS = {
  task: '主站（课程/任务/记录/未来规划…）',
  evaluation: '综合评价（素养指标/荣誉/成长画像）',
  profile: '学生画像（校内外活动）',
  ai: 'AI 助教（答题/互动）',
  'smart-scheduling': '智能排课（选课）',
  newphoto: '相册',
  leave: '请假',
};

/** 默认域名：不带 domain 时仍打主站，保持旧调用不变。 */
export const DEFAULT_DOMAIN = 'task';

/** 规范化域名 key：去空白、转小写、空值回落默认。 */
export function normalizeDomain(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return key || DEFAULT_DOMAIN;
}

/** 是否在白名单里。 */
export function isKnownDomain(value) {
  return Object.hasOwn(YUNGU_DOMAINS, normalizeDomain(value));
}

/** 全部域名 key，按声明顺序。 */
export function domainNames() {
  return Object.keys(YUNGU_DOMAINS);
}

/**
 * 域名 key → base URL；`task`（或未知 key）返回 `null`，让 client 回落到会话的
 * baseUrl。调用方只有在 `isKnownDomain` 为真时才应信任这个结果。
 */
export function resolveDomainBaseUrl(value) {
  const key = normalizeDomain(value);
  if (key === DEFAULT_DOMAIN) return null;
  return YUNGU_DOMAINS[key] ?? null;
}
