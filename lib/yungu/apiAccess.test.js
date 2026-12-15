import test from 'node:test';
import assert from 'node:assert/strict';
import { checkReadOnlyGetPath } from './apiAccess.js';

test('allows the courseware / course read tree', () => {
  for (const path of [
    '/api/my/currentCourses',
    '/api/listUnitUnderCourseStudent',
    '/api/student/unit/lessonTeachingSteps',
    '/api/all/course',
    '/api/courseware/library/list',
    '/api/fileContent/list',
    '/api/getTaskResult',
    '/api/student/listUnitUnderPageHome',
  ]) {
    const check = checkReadOnlyGetPath(path);
    assert.equal(check.ok, true, `${path} 应当放行（${check.reason || ''}）`);
    assert.equal(check.path, path);
  }
});

test('tolerates a pasted query string but only judges the path', () => {
  const check = checkReadOnlyGetPath('/api/listUnitUnderCourseStudent?courseId=1086');
  assert.equal(check.ok, true);
  assert.equal(check.path, '/api/listUnitUnderCourseStudent');
});

test('rejects write endpoints, including GET-implemented writes', () => {
  for (const path of [
    '/api/deleteTask',
    '/api/createNewTask',
    '/api/updateUnit',
    '/api/insertUnit',
    '/api/course/setClassDate',
    '/api/submitTaskResult',
    '/api/upload_file',
    '/api/copyLesson',
    '/api/endTaskPublish',
    '/api/messageCenter/read',
    '/api/courseware/library/favorite/update',
    '/api/courseware/library/recent/mark',
    '/api/courseware/worksheet/fork',
  ]) {
    const check = checkReadOnlyGetPath(path);
    assert.equal(check.ok, false, `${path} 应当拒绝`);
    assert.equal(check.reason, 'write_endpoint');
  }
});

test('rejects non-云谷 paths and non-paths', () => {
  assert.equal(checkReadOnlyGetPath('https://evil.example/api/x').reason, 'bad_path');
  assert.equal(checkReadOnlyGetPath('/other/api/x').reason, 'path_not_allowed');
  assert.equal(checkReadOnlyGetPath('').reason, 'bad_path');
  assert.equal(checkReadOnlyGetPath(undefined).reason, 'bad_path');
});

test('defaults to the main site and resolves its base from the session', () => {
  for (const domain of [undefined, '', 'task', 'TASK', ' task ']) {
    const check = checkReadOnlyGetPath('/api/currentUser', { domain });
    assert.equal(check.ok, true);
    assert.equal(check.domain, 'task');
    // null 让 client 回落到会话里的 baseUrl，而不是写死线上地址。
    assert.equal(check.baseUrl, null);
  }
});

test('allows the known sub-domains and returns their base URL', () => {
  const cases = {
    evaluation: 'https://evaluation.yungu.org',
    profile: 'https://profile.yungu.org',
    ai: 'https://ai.yungu.org',
    'smart-scheduling': 'https://smart-scheduling.yungu.org',
    newphoto: 'https://newphoto.yungu.org',
    leave: 'https://leave.yungu.org',
  };
  for (const [domain, baseUrl] of Object.entries(cases)) {
    for (const path of ['/api/all/semester', '/agent-max/api/saas-proxy/x']) {
      const check = checkReadOnlyGetPath(path, { domain });
      assert.equal(check.ok, true, `${domain} ${path} 应当放行`);
      assert.equal(check.domain, domain);
      assert.equal(check.baseUrl, baseUrl);
    }
  }
});

test('rejects an unknown domain before it can become an SSRF hop', () => {
  for (const domain of ['evil.example', 'https://evil.example', 'task.evil', 0]) {
    const check = checkReadOnlyGetPath('/api/currentUser', { domain });
    assert.equal(check.ok, false, `${domain} 应当拒绝`);
    assert.equal(check.reason, 'bad_domain');
  }
});

test('write gate still applies on a sub-domain', () => {
  const check = checkReadOnlyGetPath('/api/portrait/createPermission', {
    domain: 'evaluation',
  });
  assert.equal(check.ok, false);
  assert.equal(check.reason, 'write_endpoint');
});
