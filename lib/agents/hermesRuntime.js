/**
 * Hermes implementation of the WorkDash agent-runtime contract.
 *
 * The ONLY module in WorkDash that should name Hermes RPC methods.
 * Composes the existing Hermes building blocks rather than absorbing them:
 * transport (gatewayClient.js), REST (api.js), reconnect diagnostics
 * (reconnect.js). Owns bootstrap/token resolution and the gateway client
 * instance.
 *
 * Profiles/Bots select a runtime, not a session option:
 *
 *   const builder = createHermesRuntime({ profile: 'builder' });
 *   await builder.connect();
 *   await builder.sessions.create();
 */

import {
  clearHermesBootstrapCache,
  deleteSession,
  fetchHermesBootstrap,
  getLatestDescendant,
  getSession,
  getSessionMessages,
  listManagedFiles,
  listSessions,
  managedFileDownloadUrl,
  readManagedFile,
  renameSession,
  searchSessions,
} from '@/lib/hermes/api';
import { HermesGatewayClient } from '@/lib/hermes/gatewayClient';
import { formatCloseDiagnostic } from '@/lib/hermes/reconnect';

/**
 * Hermes v1.0 的 canonical `session.create` 把 `source` 收窄成封闭枚举
 * （cli/tui/gui/acp/tool/oneshot）：以前随手传的 `"personaldash"` 现在会
 * 被 4001 invalid_params 拒掉，连“新建会话”都开不出来。WorkDash 是网页
 * GUI，落到 `gui`；其他未知值也一并归一，避免以后再被同类校验挡住。
 */
const CANONICAL_SESSION_SOURCES = new Set([
  'cli',
  'tui',
  'gui',
  'acp',
  'tool',
  'oneshot',
]);

function canonicalSessionSource(source) {
  return CANONICAL_SESSION_SOURCES.has(source) ? source : 'gui';
}

/**
 * Normalize a `profiles.list` / `/api/profiles` payload to the picker shape.
 * Accepts either `{ profiles: [...] }` or a bare array.
 * @param {any} payload
 */
export function normalizeProfileRows(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.profiles)
      ? payload.profiles
      : [];
  return rows.map((row) => ({
    name: row.name ?? '',
    displayName: row.display_name || row.name || '',
    isDefault: Boolean(row.is_default),
    model: row.model ?? '',
    provider: row.provider ?? '',
    description: row.description ?? '',
  }));
}

/**
 * @param {{
 *   profile?: string,
 *   basePath?: string,
 *   bootstrapProvider?: { fetch: Function, clear?: Function },
 *   gatewayFactory?: () => object,
 * }} [options]
 */
export function createHermesRuntime({
  profile = '',
  basePath = '',
  bootstrapProvider = {
    fetch: fetchHermesBootstrap,
    clear: clearHermesBootstrapCache,
  },
  gatewayFactory = () => new HermesGatewayClient(),
} = {}) {
  const descriptor = {
    id: profile ? `hermes:${profile}` : 'hermes',
    provider: 'hermes',
    ...(profile ? { profile } : {}),
    ...(basePath ? { endpoint: basePath } : {}),
  };

  let client = null;

  // descriptor.profile is the single source of truth for which Hermes profile
  // this runtime addresses. It is injected into every WS/REST call so the
  // public contract never carries a caller-supplied profile (one runtime =
  // one profile). Empty string means the default profile → param omitted.
  function profileParams() {
    return descriptor.profile ? { profile: descriptor.profile } : {};
  }

  function ensureClient() {
    if (!client) client = gatewayFactory();
    return client;
  }

  /**
   * The next request id for a canonical mutation. The gateway only treats an
   * exact retry (same request id + same digest) as idempotent, so a fresh id
   * per user action is the correct default.
   */
  function newMutationRequestId() {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return uuid;
    return `mut-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /**
   * Read the CAS tuple (`revision` + `execution_generation`) a canonical
   * mutation must present. `session.resume` is the same source the native TUI
   * reads before `session.mutate`; it also re-attaches this viewer, which is
   * harmless (and required after a rewind evicted the resident agent).
   */
  async function readCasTuple(sessionId) {
    const snapshot = await ensureClient().request('session.resume', {
      session_id: sessionId,
      omit_messages: true,
      ...profileParams(),
    });
    if (
      !Number.isSafeInteger(snapshot?.revision) ||
      !Number.isSafeInteger(snapshot?.execution_generation)
    ) {
      throw new Error(
        'Hermes 会话状态不可用（缺少 revision / execution_generation），无法执行该操作',
      );
    }
    return snapshot;
  }

  /**
   * Canonical `session.mutate` (rewind / reset / branch / rename / …).
   * Presenting a stale revision or generation is refused by the gateway
   * (`revision_conflict` / `stale_generation`), never silently applied.
   */
  async function mutateSession(sessionId, operation, payload = {}, opts = {}) {
    const snapshot = opts.snapshot || (await readCasTuple(sessionId));
    return ensureClient().request('session.mutate', {
      session_id: sessionId,
      request_id: opts.requestId || newMutationRequestId(),
      expected_revision: snapshot.revision,
      // `rename` is metadata: the store does not fence it by generation.
      ...(operation === 'rename'
        ? {}
        : { expected_generation: snapshot.execution_generation }),
      operation,
      payload,
    });
  }

  async function connect() {
    const gateway = ensureClient();
    if (gateway.connectionState === 'open') return gateway;

    // Always re-resolve credentials before (re)connecting so a rotated
    // dashboard token is picked up without a page reload.
    bootstrapProvider.clear?.();
    const bootstrap = await bootstrapProvider.fetch({ force: true });

    if (gateway.connectionState !== 'open') {
      await gateway.connectWithToken({
        token: bootstrap.token,
        basePath: basePath || bootstrap.basePath,
      });
    }
    return gateway;
  }

  function disconnect() {
    client?.close();
  }

  const runtime = {
    descriptor,

    connect,
    disconnect,

    get connectionState() {
      return client?.connectionState ?? 'idle';
    },

    onConnectionState(handler) {
      return ensureClient().onState(handler);
    },

    onEvent(handler) {
      return ensureClient().onAny(handler);
    },

    /**
     * Subscribe to server→client JSON-RPC requests (protocol v7 blocking
     * prompts: `approval`, `clarify`, `sudo`, `secret`, …). The handler
     * receives `{id, method, params}` and answers by returning a result
     * object (awaited); returning `undefined` leaves the request for another
     * handler, and with no handler at all the client replies -32601.
     * @param {(request: {id: string, method: string, params: object}) => (object|Promise<object|undefined>|undefined)} handler
     */
    onServerRequest(handler) {
      return ensureClient().onServerRequest(handler);
    },

    /**
     * Answer an open server→client request outside the dispatch (the user
     * acted on the card). Returns false when the socket can't carry it.
     * @param {string} requestId
     * @param {object} result
     */
    answerServerRequest(requestId, result) {
      return ensureClient().answerServerRequest(requestId, result);
    },

    /** @returns {string} formatted close code/reason for diagnostics */
    lastCloseDiagnostic() {
      return formatCloseDiagnostic(client?.lastCloseInfo);
    },

    sessions: {
      /**
       * @param {{ source?: string, model?: string, provider?: string }} [opts]
       *   `model`/`provider` pin a per-session override at creation (used to
       *   apply a pending composer model once the first session lands).
       * @returns {Promise<{ session_id: string, stored_session_id?: string, info?: object }>}
       */
      async create(opts = {}) {
        const { source, model, provider } = opts;
        return ensureClient().request('session.create', {
          source: canonicalSessionSource(source),
          ...(model ? { model } : {}),
          ...(model && provider ? { provider } : {}),
          ...profileParams(),
        });
      },

      /**
       * Bind a live session over WS. The RPC history projection lacks DB ids,
       * so callers reconcile via sessions.getMessages() —— 也就是说 resume
       * 响应里的 messages 我们从来不用。曾经默认让网关把整份历史（含
       * base64 内联图片）塞进响应再整个丢掉：大会话一次就是 MB 级 JSON，
       * 在网关事件循环里序列化本身就是一次可感知的卡顿。
       * omit_messages 让网关不构造历史；不要再附带 `inline_images` ——
       * 网关 v1.0 的 canonical `session.resume` 契约是封闭键集合，多一个
       * 未知键就直接 4001 invalid_params（切换会话失败的根因）。
       */
      resume(sessionId) {
        return ensureClient().request('session.resume', {
          session_id: sessionId,
          omit_messages: true,
          ...profileParams(),
        });
      },

      interrupt(sessionId) {
        return ensureClient().request('session.interrupt', {
          session_id: sessionId,
          ...profileParams(),
        });
      },

      /** Steer the active turn without interrupting it. */
      steer(sessionId, text) {
        return ensureClient().request('session.steer', {
          session_id: sessionId,
          text,
          ...profileParams(),
        });
      },

      /**
       * One-shot usage snapshot (live or last-turn totals for a reattached
       * agent). The ~1/s `session.usage` events only run mid-turn; this fills
       * the gap on resume. Returns the snapshot object directly.
       */
      usage(sessionId) {
        return ensureClient().request('session.usage', {
          session_id: sessionId,
          ...profileParams(),
        });
      },

      list(opts) {
        return listSessions({ ...opts, ...profileParams() });
      },

      search(query) {
        return searchSessions(query, profileParams());
      },

      get(sessionId) {
        return getSession(sessionId, profileParams());
      },

      /** Compression continuations branch the session id; resolve the tip. */
      getLatestDescendant(sessionId) {
        return getLatestDescendant(sessionId, profileParams());
      },

      getMessages(sessionId, opts) {
        return getSessionMessages(sessionId, { ...opts, ...profileParams() });
      },

      rename(sessionId, title) {
        return renameSession(sessionId, { title }, profileParams());
      },

      delete(sessionId) {
        return deleteSession(sessionId, profileParams());
      },

      /**
       * Revision-fenced canonical mutation. See mutateSession() above for the
       * CAS tuple and the supported operations (`rewind`, `reset`, `branch`,
       * `rename`, `compress`, `model`, …).
       */
      mutate(sessionId, operation, payload, opts) {
        return mutateSession(sessionId, operation, payload, opts);
      },

      /**
       * Take back the transcript at a user turn.
       *
       * The dashboard `/api/ws` serves the legacy TUI surface, where the
       * canonical `session.mutate` (rewind) namespace is not available. The
       * legacy equivalent is `session.undo`: it drops the last user turn and
       * everything after it. Call it once per user turn from the target to the
       * end (`turns`), so an older rollback takes back exactly the tail the
       * client shows. Stops early when the server reports nothing left.
       *
       * @param {string} sessionId
       * @param {number} targetMessageId durable (REST message) row id
       * @param {{ turns?: number }} [opts] user turns to drop (default 1)
       */
      async rewind(sessionId, targetMessageId, opts = {}) {
        const turns = Math.max(1, Math.floor(Number(opts.turns) || 1));
        const receipts = [];
        let removed = 0;
        let successful = 0;
        for (let i = 0; i < turns; i += 1) {
          const receipt = await ensureClient().request('session.undo', {
            session_id: sessionId,
            intent: 'undo',
            ...profileParams(),
          });
          receipts.push(receipt);
          const count = Number(receipt?.removed ?? 0);
          removed += Number.isFinite(count) ? count : 0;
          if (!(count > 0)) break;
          successful += 1;
        }
        return {
          rewound_count: successful,
          removed_count: removed,
          target_message_id: targetMessageId,
          undo_hint: receipts[receipts.length - 1]?.undo_hint || null,
        };
      },
    },

    prompt: {
      submit(sessionId, text, extras = {}) {
        return ensureClient().request('prompt.submit', {
          session_id: sessionId,
          text,
          ...extras,
        });
      },

      /**
       * Attach an image from raw base64 bytes. Only for small images: the
       * payload rides a single WebSocket JSON-RPC frame (~1.33x file size),
       * which stalls or drops once the frame grows past a few MB.
       * @param {string} sessionId
       * @param {{ content_base64: string, filename: string }} image
       */
      attachImage(sessionId, { content_base64, filename }) {
        return ensureClient().request('image.attach_bytes', {
          session_id: sessionId,
          content_base64,
          filename,
        });
      },

      /**
       * Attach an already-uploaded image by gateway-visible path (the
       * dashboard `/api/chat/image-upload` returns one). The RPC frame stays
       * tiny regardless of file size, mirroring the meetings chunked-upload
       * fix: bytes travel over HTTP, control goes over the socket.
       * @param {string} sessionId
       * @param {string} path absolute path under the Hermes home
       * @param {string} [_filename] unused: image.attach derives the display
       *   name from `path`. Its Params model is extra="forbid", so sending a
       *   `filename` key fails with "invalid params … Extra inputs are not
       *   permitted". Keep base64 uploads' `filename` on image.attach_bytes,
       *   whose contract does accept it.
       */
      attachImagePath(sessionId, path, _filename) {
        return ensureClient().request('image.attach', {
          session_id: sessionId,
          path,
        });
      },

      /**
       * Attach a non-image file by staging it into the session workspace.
       * `staged_upload` is the receipt from `/api/chat/file-upload`; when it is
       * present the gateway copies those exact bytes (path provenance checked),
       * otherwise it can fall back to the uploaded path.
       * @param {string} sessionId
       * @param {{ name: string, path?: string, staged_upload?: object }} file
       * @returns {Promise<{ attached: boolean, ref_text?: string, path?: string }>}
       */
      attachFile(sessionId, { name, path, staged_upload }) {
        return ensureClient().request('file.attach', {
          session_id: sessionId,
          name,
          /* The dashboard's file.attach handler reads `path`; the gateway
             authority handler prefers the `staged_upload` receipt. Send both
             so the same call works on either surface. */
          ...(path ? { path } : {}),
          ...(staged_upload ? { staged_upload } : {}),
        });
      },

      respondApproval(sessionId, choice) {
        return ensureClient().request('approval.respond', {
          session_id: sessionId,
          choice,
        });
      },

      /**
       * Answer a clarify prompt. Batch (multi-question) clarify resolves one
       * question per call — pass `questionId` so the gateway locks that
       * answer in-place until every question is answered.
       * @param {string} sessionId
       * @param {string} requestId
       * @param {string} answer
       * @param {string} [questionId] batch clarify question id (qid)
       */
      respondClarify(sessionId, requestId, answer, questionId) {
        return ensureClient().request('clarify.respond', {
          session_id: sessionId,
          request_id: requestId,
          answer,
          ...(questionId ? { question_id: questionId } : {}),
        });
      },

      /**
       * @param {'sudo'|'secret'} kind
       */
      respondSecret(sessionId, kind, requestId, value) {
        const gateway = ensureClient();
        if (kind === 'sudo') {
          return gateway.request('sudo.respond', {
            session_id: sessionId,
            request_id: requestId,
            password: value,
          });
        }
        return gateway.request('secret.respond', {
          session_id: sessionId,
          request_id: requestId,
          value,
        });
      },
    },

    commands: {
      /** Full slash-command catalog for autocomplete. */
      catalog() {
        return ensureClient().request('commands.catalog', {});
      },

      /** Parse/validate a command string without executing it. */
      resolve(command) {
        return ensureClient().request('command.resolve', { command });
      },

      /**
       * Execute a slash command in a session and mirror its side effects on the
       * live agent, e.g. exec({ sessionId, command: '/model claude-sonnet-4' }).
       * This is the path `/model` (and other side-effecting slashes) take: the
       * gateway runs it and re-emits `session.info`, so the client's canonical
       * model reflects the change. Model switching is a command in Hermes, not a
       * dedicated RPC.
       */
      exec({ sessionId, command }) {
        return ensureClient().request('slash.exec', {
          session_id: sessionId,
          command,
        });
      },

      /**
       * Dispatch a quick/plugin/bundle/skill command by name+arg.
       * (Side-effecting built-ins like `/model` go through exec(), not this.)
       */
      dispatch({ sessionId, command }) {
        return ensureClient().request('command.dispatch', {
          session_id: sessionId,
          command,
        });
      },
    },

    models: {
      /** Available models for the picker (profile-scoped on the server). */
      options(opts = {}) {
        return ensureClient().request('model.options', {
          refresh: Boolean(opts.refresh),
          ...profileParams(),
        });
      },
    },

    profiles: {
      /**
       * Enumerate Hermes profiles this deployment exposes. Returns the launch
       * "default" profile even when no named profiles exist.
       * @returns {Promise<Array<{
       *   name: string, displayName: string, isDefault: boolean,
       *   model: string, provider: string, description: string,
       * }>>}
       */
      async list() {
        const result = await ensureClient().request('profiles.list', {});
        return normalizeProfileRows(result);
      },
    },

    files: {
      list(path) {
        return listManagedFiles(path);
      },

      read(path) {
        return readManagedFile(path);
      },

      downloadUrl(path) {
        return managedFileDownloadUrl(path);
      },
    },
  };

  return runtime;
}
