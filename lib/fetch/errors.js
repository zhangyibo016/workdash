/**
 * lib/fetch/errors.js — error type shared by the capture sources.
 *
 * The API route maps `status` onto the HTTP response, so a bad URL returns 400
 * and an upstream failure returns 502 instead of everything collapsing into a
 * generic 500.
 */

export class CaptureError extends Error {
  /**
   * @param {string} message - Message safe to show the user.
   * @param {{status?: number, cause?: unknown, noop?: boolean}} [options]
   *   `noop` marks "there was nothing to do" — a quiet outcome a click should show
   *   and an automatic cycle should log as a plain line, not as a failure.
   */
  constructor(message, { status = 400, cause, noop = false } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CaptureError';
    this.status = status;
    this.noop = noop;
  }
}
