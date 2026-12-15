# WorkDash — DingTalk bridge

How DingTalk chat gets into `/chat` and DingTalk 听记 gets into `/meetings`, plus
the things that are easy to get wrong.

## Topology

```
dws CLI (~/.dws login state, host-owned)
   │  same binary + same config dir bind-mounted into all four containers
   ├──▶ app (workdash)                 /api/dingtalk/* reads & writes Postgres
   ├──▶ dingtalk-bridge                collector.js  — live poll (~30s window)
   ├──▶ dingtalk-backfill              backfill.js   — deep rescan every 6h
   │            │
   │            ▼
   │   Postgres: dingtalk_conversations / dingtalk_messages
   │
   └──▶ dingtalk-minutes               importer.js  — 听记产物 → vault Markdown
                │
                ▼
   vault: meetings/dingtalk/*.md  →(lib/indexer.js)→  notes / meetings
```

All three services are defined in `compose.override.yml` (local layer — nothing
is baked into the image). They run the same image as `app`, mount their own
`services/<name>` directory read-only, so **editing any of these scripts on
the host only needs `docker compose up -d --force-recreate <service>`**,
no rebuild.

| Service | Runs | Tunables (`.env`) |
| --- | --- | --- |
| `dingtalk-bridge` | `collector.js` — polls `dws chat message list-all` for the last window, upserts, and reconciles recalls | `DINGTALK_POLL_INTERVAL_MS` (30000), `DINGTALK_LOOKBACK_WINDOW_MS` (60000) |
| `dingtalk-backfill` | `backfill.js` on a loop — re-pulls `DAYS_BACK` days so missed conversations and gaps heal; upserts are idempotent | `DINGTALK_BACKFILL_DAYS` (90), `DINGTALK_BACKFILL_INTERVAL_S` (21600) |
| `dingtalk-minutes` | `importer.js` on a loop — renders DingTalk 听记 artifacts as vault meeting notes (see below) | `DINGTALK_MINUTES_INTERVAL_S` (1800), `DINGTALK_MINUTES_MAX_PER_CYCLE` (10), `DINGTALK_MINUTES_INCLUDE_TRANSCRIPT` (1), `DINGTALK_MINUTES_UPDATE_MODE` (skip) |

## Login (one time, and again when it lapses)

Credentials live on the **host**, not in the image:

- `~/.dws/` — profile, `token.json`, `identity.json`
- `~/.local/share/dws-cli/` — encrypted access/refresh tokens + DEK

`app`, `dingtalk-bridge` and `dingtalk-backfill` all mount those two paths at
`/home/nextjs/…` and run as the host uid, so one login covers all three.

Headless login (device flow — no browser on this box):

```bash
dws auth login --device --format json     # prints user_code + verify URL
dws auth status                            # confirm corp / user / expiry
```

The device code lives roughly **10 minutes**; if it lapses the CLI rotates to a
fresh code, so re-read the log rather than assuming the first code is valid.
Access tokens are short-lived and refresh automatically (check
`expires_at` / `refresh_expires_at` in `dws auth status`); when the *refresh*
window closes, re-run the device login.

`dws` has no notion of "which machines are authorized" — `auth logout` only
clears the local state, and there is no server-side per-device listing. The
authorization itself is managed in DingTalk (工作台上授权的第三方应用), not here.

## Identity

`/api/dingtalk/self` feeds the client the "this is me" signals used to
right-align your own bubbles (`components/dingtalk/DingTalkThread.js#isOwnMessage`).
Values come from settings, whose deployment defaults are env vars in `.env`:

```
DINGTALK_SELF_OPEN_ID=…   # senderOpenDingTalkId of your own messages
DINGTALK_SELF_USER_ID=…   # userId from `dws auth status`
DINGTALK_SELF_NAME=…      # must match the senderName dws reports
DINGTALK_SELF_ALIASES=…   # counted as "you" in @mentions
```

`dws` never returns your `openDingTalkId` directly, so `DINGTALK_SELF_OPEN_ID`
is best read back out of collected data:

```sql
SELECT DISTINCT sender_name, sender_open_dingtalk_id
  FROM dingtalk_messages WHERE sender_name = '<your name>';
```

## Trap 1 — the timestamp frame

Every DingTalk column is `timestamp without time zone`, and by convention it
holds **Asia/Shanghai wall clock** (`created_at`, and therefore `last_message_at`
too). The containers run `TZ=Asia/Shanghai`, but the Postgres session runs
`UTC`.

node-pg serializes a JS `Date` with its offset (`2026-10-13T11:28:04.000+08:00`).
Sent straight into a naive column Postgres drops the offset and keeps `11:28:04`
— correct. But inside `COALESCE($4, NOW())` the whole expression is typed
`timestamptz` (because `NOW()` is), so the value is converted into the UTC
session zone and lands as `03:28:04`: **8 hours early**, silently.

Hence the explicit cast in both upserts:

```sql
VALUES ($1, $2, $3, COALESCE($4::timestamp, LOCALTIMESTAMP), NOW())
```

`LOCALTIMESTAMP` (not `NOW()`) for the fallback, for the same reason. If you add
a timestamp param, keep it out of any expression that mixes with
`timestamptz`.

Symptom if it regresses: sidebar sorts/preview times lag by 8h while the message
bubbles look right. Check with:

```sql
SELECT count(*) FROM dingtalk_conversations c
  LEFT JOIN (SELECT conversation_id, max(created_at) mx
               FROM dingtalk_messages GROUP BY conversation_id) s
    ON s.conversation_id = c.id
 WHERE c.last_message_at IS DISTINCT FROM s.mx;   -- expect 0
```

## Trap 2 — conversation metadata lives on the conversation, not the message

`dws chat message list-all` returns, per conversation:

```json
{ "openConversationId": "…", "singleChat": false, "title": "栖云 G10",
  "messages": [ { "createTime": "…", "sender": "…",
                  "senderOpenDingTalkId": "…", "content": "…" } ] }
```

There is **no** `conversationTitle` / `conversationType` on the message objects,
and no `messageType`/`senderId` either — reading those (as the first version of
the bridge did) gives a sidebar full of unnamed "single" chats. Map
`conv.singleChat === false ? 'group' : 'single'` and `conv.title`, and fall back
to `senderOpenDingTalkId` for `sender_id`.

## Media

`dws` inlines attachments as text: `[图片消息](mediaId=$iwEcAq…)` (newer ids
start with `$`, older ones with `@`) and `[文件] name.docx fileId: …`.
`lib/dingtalk/mediaContent.js` parses those into segments, `/api/dingtalk/media`
resolves the conversation from the message row and shells out to
`dws chat message download-media`, caching under `DINGTALK_MEDIA_DIR`
(default `/data/dingtalk-media` inside the container).

Two regexes have to accept the `$` prefix, and both are easy to miss because the
ids used to be `@`-prefixed:

1. `lib/dingtalk/mediaContent.js` — segment regex. Otherwise the thread renders
   the raw `[图片消息](mediaId=…)` text and never asks for the image.
2. `app/api/dingtalk/media/route.js` — `RESOURCE_RE`. Otherwise the endpoint
   answers `400 Invalid parameters` even for a correctly parsed segment. Keep it
   equal to `lib/dingtalk/media.js#RESOURCE_RE`, which the MCP attachment
   reader uses; that file is also what `cacheKey()` must match, or the same
   mediaId gets cached under two keys.

**Cache dir ownership.** Docker creates a missing bind-mount source as
`root:root`, so the original `./data/dingtalk-media` mount made every download
fail with `EACCES: permission denied, mkdir …` for the container's uid. The
override mounts `~/workdash/dingtalk-media` (created by the host user) at
the same target instead — Compose merges `volumes` by target, so the base file's
entry is replaced, not duplicated. If you re-point it, create the host directory
*before* the first `up`, then check:

```bash
docker compose run --rm --no-deps app sh -lc 'touch /data/dingtalk-media/.w && echo writable'
```

## AI 听记 → `/meetings`

`dingtalk-minutes` runs `services/dingtalk-minutes/importer.js`. A 听记 already
carries what the upload pipeline pays to obtain — verbatim transcript, AI summary,
keywords, action items — so this path skips transcode/ASR/LLM entirely and renders
`dws minutes +detail` into the vault's meeting-note format. `lib/indexer.js`
watches the vault and turns the file into `notes` + `meetings` rows, which is
exactly how a pipeline-generated note arrives; nothing in `app/` or `lib/` needed
changing.

- **Where**: `meetings/dingtalk/<YYYY-MM-DD> - <Type> - <title>.md`. The indexer
  derives the meeting title from the basename, so the filename is the display
  name. `Subtype` is validated against `MEETING_TYPES` (mirrored from
  `lib/domain.js`) so a later drawer edit can't fail on an unknown type.
- **Title rules**: DingTalk titles carry their own date (`10-10 乡土中国…`,
  `…语音通话_0915`); that prefix/suffix is stripped because the filename has the
  real date. A `与X的语音通话` title becomes a `1:1` and yields attendee `X` —
  听记 only labels speakers `发言人 1..n`, so class recordings import with no
  attendees rather than with fake people.
- **Provenance**: `Source`, `source_id` (taskUuid), `source_url`, `source_hash`,
  `meeting_start`/`meeting_end`, `duration_minutes`, `speakers`,
  `transcript_paragraphs`. Dedupe reads these off disk instead of a state file, so
  a lost container volume can't cause duplicates.
- **Manual edits are safe by default**: `UPDATE_MODE=skip` never touches a note
  that exists. `overwrite` rewrites the same path in place (never a `-2` copy,
  because the basename is the note's identity) and only after `source_hash`
  differs — hash covers everything rendered, so a speaker rename or regenerated
  summary is what triggers a refresh.
- **Short calls have no transcript**: `+detail` exits non-zero when *any* artifact
  fails, and 30-second calls return `no result.paragraphList`. The importer retries
  with `--artifacts basic,summary,keywords,todos` and keeps a `## Transcript`
  heading that says why the record is missing, so a minutes entry never silently
  disappears.

Date handling here is the mirror image of Trap 1, and correct as-is: frontmatter
carries an explicit `+08:00`, Prisma serializes that instant into the naive
`meeting_date` (looks 8h early in `psql`), and the client adds the browser offset
back. Writing a `…Z` timestamp would break that round trip; a naive Shanghai clock
would double-shift it.

## Verifying an installation

```bash
dws auth status | head                       # authenticated? not expired?
# this deployment is a two-file compose project, so pass both layers
docker compose -f docker-compose.yml -f compose.override.yml ps --format '{{.Service}} {{.State}}' | grep dingtalk
docker logs --tail 20 workdash-dingtalk-bridge    # "✓ <title>: N messages"
docker logs --tail 20 workdash-dingtalk-minutes   # "N minutes on DingTalk, M already in vault"
curl -s localhost:3003/api/dingtalk/self
curl -s 'localhost:3003/api/dingtalk/conversations?limit=5'
curl -s localhost:3003/api/dingtalk/search --get --data-urlencode 'q=<a phrase>'
curl -s localhost:3003/api/meetings | head -c 400
docker exec workdash-db psql -U workdash -d workdash -c \
  "select title, meeting_date, meeting_type, attendees from meetings order by meeting_date desc limit 5;"
```

Then open `/chat` and pick the DingTalk tab, and `/meetings` for the 听记 notes.

## Agent side

`lib/mcp/tools/dingtalk.js` exposes `dingtalk_list_conversations`,
`dingtalk_search_messages`, `dingtalk_get_messages`, `dingtalk_read_attachment`
(read-only, served from Postgres) and `lib/mcp/actions.js` defines a
`dingtalk.send` **pending action**, so sending through the agent requires
explicit confirmation rather than happening on a tool call.

## Notes

- Compose-level changes here (`compose.override.yml` mounts/env) only apply on
  the next `docker compose up -d <service>`; bridge/backfill scripts are
  bind-mounted, so they need just a `--force-recreate` of that service, while
  anything under `app/`, `components/`, `lib/`, `hooks/` needs an image rebuild
  *and* a recreate.
- Sending is real: `dws chat message send` writes to the actual conversation and
  refuses to be used as a probe. Use `--dry-run` (`executed: false`) to check
  argument wiring.
- The live send route posts via `dws` and returns; your own message shows up in
  the thread on the next poll (~30s). The upstream variant additionally reads
  the message back and persists it inline.
- There is no tombstone: dedupe reads the vault, so deleting an imported note just
  means "not imported yet" and the next cycle writes it back. Retire a 听记 on the
  DingTalk side if you want it gone for good.
- `collector.js` is ESM but `package.json` has no `"type": "module"`; Node 22
  detects it and prints a `MODULE_TYPELESS_PACKAGE_JSON` warning. Harmless.
