/**
 * lib/yungu/apiAccess.js — 通用云谷读取的路径闸门。
 *
 * `yungu_api_get` 让 agent 能读任意云谷接口，但云谷不少「写」接口也是 GET
 * （`/api/deleteTask`、`/api/endTaskPublish`、`/api/exportCourseTaskStatisticsByParams`
 * …，见随附接口目录里标 ⚠️写 的条目），所以只靠「只发 GET」挡不住状态变化。
 * 这里按路径做一次保守判定：命中写动词就拒绝，宁可误伤也不让一次只读查询
 * 意外改状态。规则是启发式的，接口地图（docs/yungu-api-map.md）里标 ⚠️写 的
 * 接口即由此类规则覆盖。
 *
 * 域名同样要过闸：云谷是一组共享会话的子域（task / evaluation / profile /
 * ai / smart-scheduling / newphoto / leave，见 lib/yungu/domains.js），调用方
 * 只能点名白名单里的域名，不能传任意 URL。
 *
 * 纯函数、无网络、无 vault 依赖，方便单测。
 */

import {
  DEFAULT_DOMAIN,
  domainNames,
  isKnownDomain,
  normalizeDomain,
  resolveDomainBaseUrl,
} from './domains.js';

/** 云谷各服务前缀。只读调用器只放行这些前缀下的路径。 */
export const ALLOWED_PREFIXES = [
  '/api/',
  '/calendar/api/',
  '/evaluation/api/',
  '/course/api/',
  '/iot/api/',
  '/leave/api/',
  '/center/api/',
  '/agent-max/api/',
  '/task/api/',
  '/work/api/',
  '/health/api/',
  '/flashNote/api/',
  '/message/api/',
];

/**
 * 写动词。按「最后一个路径片段的前缀」匹配，能覆盖 camelCase 的
 * deleteTask / endTaskPublish / createNewTask 这类写法；也匹配整段，
 * 覆盖 recent/mark、favorite/update 这种动词在末段的路径。
 */
const WRITE_SEGMENT =
  /^(delete|create|update|set|add|remove|submit|upload|save|edit|modify|cancel|bind|copy|move|rename|send|publish|end|close|finish|confirm|apply|import|export|batch|mark|favorite|recent|withdraw|reject|agree|approve|distribute|generate|reset|clear|renew|write|put|post|patch|del|insert|fork|deliver|resolve|retry|trigger|push|sync|refresh|invalidate|disable|enable|start|stop)/i;

/** 已知写接口：动词不显眼，但确实改状态。 */
const KNOWN_WRITES = new Set(['/api/messageCenter/read']);

/**
 * @param {string} rawPath 形如 `/api/my/currentCourses` 或带查询串
 * @param {{domain?: string}} [options] 目标子域；缺省或 `task` 走主站
 * @returns {{ok: true, path: string, domain: string, baseUrl: string|null}
 *   | {ok: false, reason: string, message: string}}
 */
export function checkReadOnlyGetPath(rawPath, { domain } = {}) {
  const key = normalizeDomain(domain);
  if (!isKnownDomain(key)) {
    return {
      ok: false,
      reason: 'bad_domain',
      message: `只允许云谷子域：${domainNames().join('、')}（收到「${domain}」）`,
    };
  }

  const value = String(rawPath || '').trim();
  if (!value.startsWith('/')) {
    return {
      ok: false,
      reason: 'bad_path',
      message: 'path 必须以 / 开头，例如 /api/my/currentCourses',
    };
  }

  // A query string in `path` is tolerated (the caller may paste a full URL path),
  // but the gate only ever looks at the path itself.
  const pathOnly = value.split('?')[0].split('#')[0];

  if (!ALLOWED_PREFIXES.some((prefix) => pathOnly.startsWith(prefix))) {
    return {
      ok: false,
      reason: 'path_not_allowed',
      message: `只允许云谷服务前缀：${ALLOWED_PREFIXES.join('、')}`,
    };
  }

  if (KNOWN_WRITES.has(pathOnly)) {
    return {
      ok: false,
      reason: 'write_endpoint',
      message: `${pathOnly} 是写接口（标记已读），不在 yungu_api_get 的只读范围`,
    };
  }

  const segments = pathOnly.split('/').filter(Boolean);
  const last = segments[segments.length - 1] || '';
  if (WRITE_SEGMENT.test(last)) {
    return {
      ok: false,
      reason: 'write_endpoint',
      message: `${pathOnly} 疑似写接口（${last}），yungu_api_get 只用于读取`,
    };
  }
  const verb = segments.find((segment) => WRITE_SEGMENT.test(segment));
  if (verb && verb !== last) {
    return {
      ok: false,
      reason: 'write_endpoint',
      message: `${pathOnly} 含写动词片段（${verb}），不在只读范围`,
    };
  }

  return {
    ok: true,
    path: pathOnly,
    domain: key,
    baseUrl: resolveDomainBaseUrl(key),
  };
}
