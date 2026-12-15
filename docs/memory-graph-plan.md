# Memory Graph（GBrain 记忆关系图）Plan

Status: implementing v1
Owner: WorkDash / Files surface
Last updated: 2026-12-10

## Goal

Add a **Memory Graph** view next to `Vault Browse` / `Vault Search` that shows how pages in GBrain connect, not just person-to-person relations.

GBrain is a multi-layer memory store, not a contact graph:

| Layer | Page types |
|---|---|
| Entity | `person`, `project`, `concept`, `company` |
| Event | `event`, `conversation`, `meeting`, `task`, `lesson` |
| Evidence | `source`, `atom`, `media`, `note` |

Current link mix (2026-12-10):

| Link | Count | Meaning |
|---|---:|---|
| `mentions` | 5032 | a page mentions another page |
| empty `link_type` | 5029 | mostly structural `source → atom` / container → extracted memory |
| `relates_to` | 29 | person-to-person relation |
| `advises` | 3 | advising relation |

So the graph must support all layers, with evidence collapsed by default.

## UX

New tab in `components/files/FilesClient.js`:

`Exchange | Vault Browse | Vault Search | Memory Graph`

Layout:

- Left: view selector, layer toggles, relation toggles, depth, source filter.
- Center: force-directed SVG graph.
- Right: selected node / edge inspector.
- Mobile: graph full width, inspector below.

Views:

1. **All memory** (default): entity + event layers, evidence hidden, focus on `people/zhang-san`.
2. **People**: entity layer, `relates_to` + `advises` + `mentions`.
3. **Events**: event layer, focused overview anchored on a real meeting/event.

Controls:

- Layers: entity, event, evidence.
- Relations: `mentions`, `relates_to`, `advises`, structural (off by default).
- Depth: 1 or 2.
- Focus: default `people/zhang-san`; clearing focus picks a readable anchor.
- Search: focus a page by title/slug.
- Default BFS view: 250 nodes / 900 edges; truncate with a visible warning.
- Complete view: all pages and links, no cap; used for full-graph inspection.

Interactions:

- Hover highlights neighbours and dims the rest.
- Click node opens inspector; double-click refocuses.
- Click edge shows `context` and `link_source`.
- “Open note” reuses `NotePreviewDrawer`.
- “Focus here” re-centers the graph.
- Zoom buttons + wheel zoom; drag to pan.

## API

New `GET /api/gbrain/graph`.

Query params:

- `focus` — page slug, optional.
- `q` — title/slug search used when focus is absent.
- `depth` — `1` or `2`, default `1`.
- `layers` — comma list: `entity,event,evidence`.
- `types` — comma list; filters node types.
- `linkTypes` — comma list; default `relates_to,advises,mentions`.
- `sources` — comma list of `link_source`, optional.
- `includeStructural` — `1` to include empty/structural links.
- `limit` — max nodes for the bounded view, default `250`, max `400`.
- `full=1` — return every page and link in the selected layers, with no BFS or cap.

Response:

```json
{
  "nodes": [
    {
      "id": "people/zhang-dong",
      "slug": "people/zhang-dong",
      "title": "张东",
      "type": "person",
      "layer": "entity",
      "path": "people/zhang-dong.md",
      "summary": "张东，我的数学老师。",
      "role": "老师",
      "degree": 1
    }
  ],
  "edges": [
    {
      "id": "people/zhang-dong->people/zhang-san:relates_to",
      "from": "people/zhang-dong",
      "to": "people/zhang-san",
      "type": "relates_to",
      "kind": "semantic",
      "context": "老师（数学）",
      "source": "manual",
      "weight": 1
    }
  ],
  "meta": {
    "configured": true,
    "focus": "people/zhang-san",
    "anchor": null,
    "depth": 1,
    "truncated": false,
    "nodeCount": 42,
    "edgeCount": 42
  }
}
```

`kind` values:

- `semantic` — `relates_to`, `advises`
- `mention` — `mentions`
- `structural` — empty `link_type`

Mentions are aggregated by `from + to + type`; `weight` is the number of rows.

## Data access

`workdash_ro` has SELECT on `public.pages` and `public.content_chunks`; `links` has RLS enabled. Add a read-only view owned by the DB owner:

```sql
CREATE OR REPLACE VIEW public.memory_graph_edges AS
SELECT
  l.id AS link_id,
  f.slug AS from_slug,
  f.title AS from_title,
  f.type AS from_type,
  t.slug AS to_slug,
  t.title AS to_title,
  t.type AS to_type,
  l.link_type,
  l.context,
  l.link_source
FROM public.links l
JOIN public.pages f ON f.id = l.from_page_id
JOIN public.pages t ON t.id = l.to_page_id
WHERE f.deleted_at IS NULL
  AND t.deleted_at IS NULL;

GRANT SELECT ON public.memory_graph_edges TO workdash_ro;
```

WorkDash only reads this view + `pages`; no writes to GBrain.

## Implementation files

- `docs/memory-graph-plan.md` — this plan.
- `scripts/gbrain-memory-graph-view.sql` — idempotent read-only edge view + grant.
- `lib/gbrain/graph.js` — query + BFS + aggregation.
- `app/api/gbrain/graph/route.js` — HTTP route.
- `components/files/MemoryGraphBrowser.js` — bounded SVG force layout + complete canvas cluster view.
- `components/files/FilesClient.js` — add tab.

No new npm dependency in v1: use a small deterministic force simulation + SVG.

## Safety / performance

- Never load all 5000+ evidence nodes.
- Evidence layer default off.
- Structural edges default off.
- Bounded mode: max 250 nodes / 900 edges.
- Complete mode: no node/edge cap; rendered with a canvas and type-cluster layout.
- Abort stale fetches on rapid filter changes.
- DB errors degrade to an empty state with the reason, not a crash.
- No relation editing in v1.

## Acceptance

- `/files?tab=graph` loads.
- Default focus on `people/zhang-san` shows teachers, students, events, and projects.
- `张东` inspector shows `老师（数学）`.
- `孟春绮` shows `老师（寄宿部主任）`, no math.
- Toggling Evidence adds source/atom nodes only for the focused neighbourhood.
- Toggling Structural shows container edges in gray.
- Node cap/truncation is visible.
- GBrain unavailable shows a clear empty state.