/**
 * lib/mcp/validate.js — Tiny JSON Schema subset used for MCP tool arguments.
 *
 * The repo deliberately has no ajv dependency (hand-rolled JSON-RPC server).
 * This covers the subset every tool schema in this project uses:
 *   - object root with `properties` + `required` + `additionalProperties: false`
 *   - property types: string / number / boolean / object / array
 *   - `enum` for closed sets
 *   - array `items.type` (and nested item `required` for object items)
 *
 * Errors are human-readable Chinese so they flow straight into the LLM.
 */

export function validateArgs(schema, args) {
  const errors = [];
  if (!schema || schema.type !== 'object') return errors;

  const arg = args && typeof args === 'object' && !Array.isArray(args) ? args : {};

  if (schema.additionalProperties === false) {
    for (const key of Object.keys(arg)) {
      if (schema.properties && key in schema.properties) continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      errors.push(`未知参数 ${key}`);
    }
  }

  for (const key of schema.required || []) {
    if (!(key in arg) || arg[key] === undefined || arg[key] === null) {
      errors.push(`缺少必填参数 ${key}`);
    }
  }

  for (const [key, def] of Object.entries(schema.properties || {})) {
    if (!(key in arg) || arg[key] === undefined || arg[key] === null) continue;
    const value = arg[key];
    const type = def.type;

    if (type === 'array') {
      if (!Array.isArray(value)) {
        errors.push(`参数 ${key} 应为数组`);
        continue;
      }
      if (!def.items) continue;
      for (const item of value) {
        if (def.items.type === 'object') {
          for (const field of def.items.required || []) {
            if (item?.[field] === undefined || item[field] === null) {
              errors.push(`参数 ${key} 的项缺少 ${field}`);
            }
          }
        } else if (typeof item !== def.items.type) {
          errors.push(`参数 ${key} 的项应为 ${def.items.type}`);
          break;
        }
      }
    } else if (type === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`参数 ${key} 应为对象`);
      }
    } else {
      const allowed = Array.isArray(type) ? type : [type];
      const ok = allowed.some(
        (t) => (t === 'null' ? value === null : typeof value === t),
      );
      if (!ok) errors.push(`参数 ${key} 应为 ${allowed.join(' 或 ')}`);
    }

    if (def.enum && !def.enum.includes(value)) {
      errors.push(`参数 ${key} 只能是 ${def.enum.join(' / ')}`);
    }
  }

  return errors;
}

/**
 * Throw a `bad_args`-reasoned error when validation fails.
 * The MCP route maps `reason: 'bad_args'` to JSON-RPC -32602 INVALID_PARAMS.
 */
export function failIfInvalid(schema, args) {
  const errors = validateArgs(schema, args);
  if (errors.length === 0) return;
  const error = new Error(errors.join('；'));
  error.reason = 'bad_args';
  throw error;
}