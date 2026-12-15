/**
 * lib/browser/errorPage.test.js — the proxy's own failures, in the shape each reader wants.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ERROR_COPY,
  escapeHtml,
  errorPageHtml,
  errorResponse,
  wantsHtmlDocument,
} from './errorPage.js';

function requestFor(headers) {
  return new Request('http://127.0.0.1:3003/api/browser/s/T/x', { headers });
}

test('wantsHtmlDocument: 只有顶层导航要文档', () => {
  assert.equal(wantsHtmlDocument(requestFor({ 'sec-fetch-mode': 'navigate' })), true);
  // 页面脚本自己发的 fetch/XHR 拿到 HTML 就全完了 —— 它们要读 response.json()。
  assert.equal(wantsHtmlDocument(requestFor({ 'sec-fetch-mode': 'cors' })), false);
  assert.equal(wantsHtmlDocument(requestFor({ 'sec-fetch-mode': 'no-cors' })), false);
  assert.equal(wantsHtmlDocument(requestFor({ accept: '*/*' })), false, 'curl 之类');
  assert.equal(
    wantsHtmlDocument(requestFor({ accept: 'text/html,application/xhtml+xml' })),
    true,
    '没有 Sec-Fetch 时的兜底',
  );
  assert.equal(wantsHtmlDocument(undefined), false);
});

test('errorResponse: 导航给页面，其它给 JSON，状态码一致', async () => {
  const navigate = requestFor({ 'sec-fetch-mode': 'navigate' });
  const html = await errorResponse('upstream_unreachable', 502, {
    request: navigate,
    target: 'http://host.docker.internal:9119/',
  });
  assert.equal(html.status, 502);
  assert.match(html.headers.get('content-type') || '', /text\/html/);
  assert.equal(html.headers.get('cache-control'), 'no-store');
  // HEAD 没有正文，横幅只能从头上读原因。
  assert.equal(html.headers.get('x-browser-error'), 'upstream_unreachable');
  const body = await html.text();
  assert.ok(body.includes(ERROR_COPY.upstream_unreachable), body.slice(0, 200));
  assert.ok(body.includes('host.docker.internal:9119'), '得让人看见是哪个地址');
  assert.ok(body.includes('upstream_unreachable'), '排查时要能对上号');

  const api = requestFor({ 'sec-fetch-mode': 'cors' });
  const json = await errorResponse('upstream_unreachable', 502, { request: api });
  assert.equal(json.status, 502);
  assert.equal(json.headers.get('x-browser-error'), 'upstream_unreachable');
  assert.deepEqual(await json.json(), { ok: false, error: 'upstream_unreachable' });
});

test('errorPageHtml: extra 与地址都转义，不能把错误页变成注入点', () => {
  const page = errorPageHtml({
    reason: 'host_blocked',
    status: 400,
    target: 'https://example.com/<script>alert(1)</script>',
    extra: { host: '"><img src=x onerror=alert(1)>' },
  });
  // 这个页面自己不带任何脚本；逃逸的证据是“出现了标签”，不是出现了这串字。
  assert.ok(!page.includes('<script'), page.slice(0, 400));
  assert.ok(!page.includes('<img'), page.slice(0, 400));
  assert.ok(page.includes('&lt;script&gt;alert(1)'), '转义后要照样看得见原文');
});

test('errorPageHtml: 未知原因也有话说', () => {
  const page = errorPageHtml({ reason: 'brand_new_reason', status: 599, target: '' });
  assert.ok(page.includes('The proxy could not load this page.'));
  assert.ok(page.includes('brand_new_reason'));
  assert.ok(page.includes('this address'), '没有目标地址时不能留空');
});

test('每个错误码在横幅文案里都有一行（新增原因别漏了）', async () => {
  const { ERROR_TIPS } = await import('./errorPage.js');
  for (const reason of Object.keys(ERROR_TIPS)) {
    assert.ok(ERROR_COPY[reason], `ERROR_TIPS 有 ${reason} 但 ERROR_COPY 没有`);
  }
});

test('escapeHtml: 引号与尖括号都盖住', () => {
  assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(0), '0');
});
