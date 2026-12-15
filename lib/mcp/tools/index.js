/**
 * lib/mcp/tools/index.js — Tiny builder for agent tools so every tool set in
 * this directory produces the uniform shape the MCP route consumes:
 *   { name, description, inputSchema, handler }
 * `inputSchema` is a JSON Schema (object root, `additionalProperties: false`).
 */

export function defineTool({ name, description, inputSchema, handler }) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: (inputSchema?.properties || {}),
      required: inputSchema?.required || [],
    },
    handler,
  };
}