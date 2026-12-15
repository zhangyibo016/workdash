import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateArgs } from '@/lib/mcp/validate';

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', description: '名字' },
    age: { type: 'number' },
    tags: { type: 'array', items: { type: 'string' } },
    files: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
    },
    status: { type: 'string', enum: ['proposal', 'backlog', 'done'] },
    nullable: { type: ['string', 'null'] },
    active: { type: 'boolean' },
    meta: { type: 'object' },
  },
  required: ['name'],
};

test('缺必填参数报错', () => {
  const errors = validateArgs(SCHEMA, { age: 3 });
  assert.ok(errors.some((e) => e.includes('name')));
});

test('未知参数报错（additionalProperties:false）', () => {
  const errors = validateArgs(SCHEMA, { name: 'x', nope: 1 });
  assert.ok(errors.some((e) => e.includes('未知参数 nope')));
});

test('类型匹配：正确参数零错误', () => {
  assert.deepEqual(
    validateArgs(SCHEMA, {
      name: '云谷',
      age: 7,
      tags: ['a', 'b'],
      files: [{ name: 'a.md' }],
      status: 'done',
      nullable: null,
      active: true,
      meta: { a: 1 },
    }),
    [],
  );
});

test('类型不匹配报错', () => {
  const errors = validateArgs(SCHEMA, { name: 'x', age: '7岁' });
  assert.ok(errors.some((e) => e.includes('age')));
});

test('枚举越界报错', () => {
  const errors = validateArgs(SCHEMA, { name: 'x', status: 'doneX' });
  assert.ok(errors.some((e) => e.includes('只能')));
});

test('数组项：标量类型校验', () => {
  const errors = validateArgs(SCHEMA, { name: 'x', tags: [1, 'ok'] });
  assert.ok(errors.some((e) => e.includes('tags')));
});

test('数组项：对象缺必填字段报错', () => {
  const errors = validateArgs(SCHEMA, { name: 'x', files: [{ size: 1 }] });
  assert.ok(errors.some((e) => e.includes('files')));
});

test('null 联合类型：接受 null、拒绝数字', () => {
  assert.deepEqual(validateArgs(SCHEMA, { name: 'x', nullable: null }), []);
  assert.ok(validateArgs(SCHEMA, { name: 'x', nullable: 3 }).some((e) => e.includes('nullable')));
});

test('非对象参数按缺省处理', () => {
  assert.deepEqual(validateArgs(SCHEMA, 'oops'), ['缺少必填参数 name']);
});