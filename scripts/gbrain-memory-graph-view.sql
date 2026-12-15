-- Read-only edge view used by WorkDash's Memory Graph.
-- Run as the GBrain database owner, then grant SELECT to the WorkDash role.
--
--   psql "$GBRAIN_OWNER_URL" -f scripts/gbrain-memory-graph-view.sql
--
-- WorkDash never writes to GBrain; it only reads pages and this view.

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