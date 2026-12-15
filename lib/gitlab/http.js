/**
 * lib/gitlab/http.js — tiny response helpers shared by the /api/gitlab routes.
 */

import { NextResponse } from 'next/server';

export const NO_STORE = { 'Cache-Control': 'no-store' };

export function jsonOk(data) {
  return NextResponse.json(data, { headers: NO_STORE });
}

export function jsonError(message, status = 500) {
  return NextResponse.json({ error: message }, { status, headers: NO_STORE });
}

/** Wrap a handler so an unexpected throw becomes a JSON 500, not an HTML page. */
export function handle(handler) {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      console.error('[gitlab] route error:', error?.message || error);
      return jsonError(error?.message || 'GitLab request failed', 500);
    }
  };
}
