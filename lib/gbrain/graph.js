/**
 * lib/gbrain/graph.js — read-only memory-graph queries over GBrain.
 *
 * A "memory graph" is not just person ↔ person relations. GBrain links
 * entities (people, projects, concepts), events (meetings, conversations,
 * tasks, lessons), and evidence (sources, atoms, notes). This module walks
 * those links with a bounded BFS so the UI never has to load the full graph.
 *
 * Access is SELECT-only through lib/gbrain/db.js against public.pages and the
 * read-only public.memory_graph_edges view. No writes, no CLI calls.
 */

import { gbrainQuery, isGbrainSearchConfigured } from '@/lib/gbrain/db';

export const GRAPH_LAYER_TYPES = {
  entity: ['person', 'project', 'concept', 'company'],
  event: ['event', 'conversation', 'meeting', 'task', 'lesson'],
  evidence: ['source', 'atom', 'media', 'note'],
};

export const GRAPH_LAYERS = Object.keys(GRAPH_LAYER_TYPES);
export const DEFAULT_GRAPH_LAYERS = ['entity', 'event'];
export const DEFAULT_GRAPH_LINK_TYPES = [
  'relates_to',
  'advises',
  'mentions',
];

const MAX_NODES = 400;
const DEFAULT_NODES = 250;
const MAX_EDGES = 900;
const MAX_DEPTH = 3;
const DEFAULT_DEPTH = 1;
const OVERVIEW_SEED_MAX = 240;

const EDGE_COLUMNS = `link_id, from_slug, from_title, from_type,
  to_slug, to_title, to_type, link_type, context, link_source`;

const NODE_COLUMNS = `slug, title, type, source_path, updated_at,
  frontmatter->>'summary' AS summary,
  frontmatter->>'role' AS role,
  frontmatter->>'subject' AS subject`;

function parseList(value, allowed = null) {
  if (Array.isArray(value)) {
    const list = value.map((v) => String(v || '').trim()).filter(Boolean);
    return allowed ? list.filter((v) => allowed.includes(v)) : list;
  }
  const list = String(value || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  return allowed ? list.filter((v) => allowed.includes(v)) : list;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function layerForType(type) {
  for (const layer of GRAPH_LAYERS) {
    if (GRAPH_LAYER_TYPES[layer].includes(type)) return layer;
  }
  return 'evidence';
}

function typeKind(linkType) {
  if (!linkType) return 'structural';
  if (linkType === 'mentions') return 'mention';
  return 'semantic';
}

function vaultPath(row) {
  const raw = row?.source_path;
  if (!raw) return null;
  return /\.(md|markdown)$/i.test(raw) ? raw : `${raw}.md`;
}

function edgeKey(row) {
  return `${row.from_slug}|${row.to_slug}|${row.link_type || ''}`;
}

function addEdge(edges, row) {
  const key = edgeKey(row);
  let edge = edges.get(key);
  if (!edge) {
    edge = {
      id: key,
      from: row.from_slug,
      to: row.to_slug,
      type: row.link_type || '',
      kind: typeKind(row.link_type || ''),
      context: '',
      source: '',
      weight: 0,
      _contexts: new Set(),
      _sources: new Set(),
    };
    edges.set(key, edge);
  }
  edge.weight += 1;
  const context = String(row.context || '').trim();
  if (context) edge._contexts.add(context);
  const source = String(row.link_source || '');
  if (source) edge._sources.add(source);
}

function finalizeEdges(edges) {
  return [...edges.values()].map((edge) => {
    const contexts = [...edge._contexts];
    const sources = [...edge._sources];
    return {
      id: edge.id,
      from: edge.from,
      to: edge.to,
      type: edge.type,
      kind: edge.kind,
      context: contexts.slice(0, 2).join('；'),
      source: sources.join(','),
      weight: edge.weight,
    };
  });
}

function edgeFilterSql(typesParam, linkTypesParam, includeStructural, sourcesParam) {
  return `from_type = ANY($${typesParam}::text[])
    AND to_type = ANY($${typesParam}::text[])
    AND (link_type = ANY($${linkTypesParam}::text[])
      OR ($${includeStructural} AND link_type = ''))
    AND ($${sourcesParam}::text[] IS NULL
      OR link_source = ANY($${sourcesParam}::text[]))`;
}

async function fetchFocusPage({ focus, q }) {
  if (focus) {
    const { rows } = await gbrainQuery(
      `SELECT ${NODE_COLUMNS} FROM pages
       WHERE deleted_at IS NULL AND slug = $1
       LIMIT 1`,
      [focus],
    );
    if (rows[0]) return rows[0];
  }
  if (q) {
    const { rows } = await gbrainQuery(
      `SELECT ${NODE_COLUMNS} FROM pages
       WHERE deleted_at IS NULL
         AND (title ILIKE $1 OR slug ILIKE $1)
       ORDER BY updated_at DESC NULLS LAST
       LIMIT 1`,
      [`%${q}%`],
    );
    if (rows[0]) return rows[0];
  }
  return null;
}

async function fetchEdgesForFrontier({
  frontier,
  types,
  linkTypes,
  sources,
  includeStructural,
  limit,
}) {
  const sql = `SELECT ${EDGE_COLUMNS}
    FROM memory_graph_edges
    WHERE (from_slug = ANY($1::text[]) OR to_slug = ANY($1::text[]))
      AND ${edgeFilterSql(2, 3, 4, 5)}
    ORDER BY link_id
    LIMIT $6`;
  const { rows } = await gbrainQuery(sql, [
    frontier,
    types,
    linkTypes,
    includeStructural,
    sources.length ? sources : null,
    limit,
  ]);
  return rows;
}

async function fetchOverviewSeeds({
  types,
  linkTypes,
  sources,
  includeStructural,
  seedLimit,
}) {
  const filter = `(${edgeFilterSql(2, 3, 4, 5)})`;
  const sql = `SELECT slug, title, type, count(*)::int AS degree
    FROM (
      SELECT from_slug AS slug, from_title AS title, from_type AS type
      FROM memory_graph_edges
      WHERE to_type = ANY($1::text[]) AND ${filter}
      UNION ALL
      SELECT to_slug AS slug, to_title AS title, to_type AS type
      FROM memory_graph_edges
      WHERE from_type = ANY($1::text[]) AND ${filter}
    ) connected
    WHERE type = ANY($1::text[])
    GROUP BY slug, title, type
    ORDER BY degree DESC, title
    LIMIT $6`;
  const { rows } = await gbrainQuery(sql, [
    types,
    types,
    linkTypes,
    includeStructural,
    sources.length ? sources : null,
    seedLimit,
  ]);
  return rows;
}

async function fetchNodeMeta(slugs) {
  if (!slugs.length) return new Map();
  const { rows } = await gbrainQuery(
    `SELECT ${NODE_COLUMNS} FROM pages
     WHERE deleted_at IS NULL AND slug = ANY($1::text[])`,
    [slugs],
  );
  return new Map(rows.map((row) => [row.slug, row]));
}

async function fetchAllNodes(types) {
  const { rows } = await gbrainQuery(
    `SELECT ${NODE_COLUMNS} FROM pages
     WHERE deleted_at IS NULL AND type = ANY($1::text[])
     ORDER BY type, slug`,
    [types],
  );
  return new Map(rows.map((row) => [row.slug, row]));
}

async function fetchAllEdges({
  types,
  linkTypes,
  sources,
  includeStructural,
}) {
  const sql = `SELECT ${EDGE_COLUMNS}
    FROM memory_graph_edges
    WHERE ${edgeFilterSql(1, 2, 3, 4)}
    ORDER BY link_id`;
  const { rows } = await gbrainQuery(sql, [
    types,
    linkTypes,
    includeStructural,
    sources.length ? sources : null,
  ]);
  return rows;
}

function toNode(row, degree = 0) {
  return {
    id: row.slug,
    slug: row.slug,
    title: row.title || row.slug,
    type: row.type || 'unknown',
    layer: layerForType(row.type),
    path: vaultPath(row),
    summary: row.summary || '',
    role: row.role || '',
    subject: row.subject || '',
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    degree,
  };
}

/**
 * Read a bounded memory graph.
 *
 * @param {object} [options]
 * @param {string} [options.focus] page slug
 * @param {string} [options.q] title/slug search used when focus is absent
 * @param {number} [options.depth]
 * @param {string[]|string} [options.layers]
 * @param {string[]|string} [options.types]
 * @param {string[]|string} [options.linkTypes]
 * @param {string[]|string} [options.sources]
 * @param {boolean} [options.includeStructural]
 * @param {number} [options.limit]
 * @param {boolean} [options.full] return every page and link, with no BFS/limit
 */
export async function getMemoryGraph({
  focus = '',
  q = '',
  depth = DEFAULT_DEPTH,
  layers = DEFAULT_GRAPH_LAYERS,
  types = null,
  linkTypes = DEFAULT_GRAPH_LINK_TYPES,
  sources = null,
  includeStructural = false,
  limit = DEFAULT_NODES,
  full = false,
} = {}) {
  const effectiveLayers = parseList(layers, GRAPH_LAYERS);
  const layerList = effectiveLayers.length ? effectiveLayers : DEFAULT_GRAPH_LAYERS;
  const layerTypes = layerList.flatMap((layer) => GRAPH_LAYER_TYPES[layer] || []);
  const explicitTypes = types ? parseList(types) : [];
  const effectiveTypes = explicitTypes.length
    ? explicitTypes.filter((type) => layerTypes.includes(type))
    : layerTypes;
  const effectiveLinkTypes = parseList(linkTypes);
  const sourceList = sources ? parseList(sources) : [];
  const isFull = Boolean(full);
  const maxNodes = isFull
    ? Number.MAX_SAFE_INTEGER
    : clampInt(limit, 1, MAX_NODES, DEFAULT_NODES);
  const maxDepth = clampInt(depth, 1, MAX_DEPTH, DEFAULT_DEPTH);
  const maxEdges = isFull
    ? Number.MAX_SAFE_INTEGER
    : Math.min(MAX_EDGES, Math.max(100, maxNodes * 3));

  const meta = {
    configured: isGbrainSearchConfigured(),
    full: isFull,
    focus: isFull ? null : String(focus || '').trim() || null,
    query: isFull ? null : String(q || '').trim() || null,
    depth: isFull ? null : maxDepth,
    layers: layerList,
    types: effectiveTypes,
    linkTypes: effectiveLinkTypes,
    includeStructural: Boolean(includeStructural),
    truncated: false,
    focusIgnored: false,
    anchor: null,
    nodeCount: 0,
    edgeCount: 0,
  };

  if (!meta.configured) {
    return { nodes: [], edges: [], meta };
  }

  if (!effectiveTypes.length || !effectiveLinkTypes.length) {
    return { nodes: [], edges: [], meta };
  }

  const edges = new Map();
  const nodeIds = new Set();
  let truncated = false;
  let preloadedNodeRows = null;

  if (isFull) {
    // The "complete" view deliberately skips focus/BFS/caps. It is meant for
    // inspection, so every page in the selected layers is included even when
    // it has no visible link.
    preloadedNodeRows = await fetchAllNodes(effectiveTypes);
    for (const slug of preloadedNodeRows.keys()) nodeIds.add(slug);
    const rows = await fetchAllEdges({
      types: effectiveTypes,
      linkTypes: effectiveLinkTypes,
      sources: sourceList,
      includeStructural,
    });
    for (const row of rows) addEdge(edges, row);
  } else {
    const focusRow = await fetchFocusPage({ focus: meta.focus, q: meta.query });
    const focusAllowed = focusRow && effectiveTypes.includes(focusRow.type);
    if (focusRow && !focusAllowed) {
      meta.focusIgnored = true;
      meta.focus = null;
    } else if (focusRow) {
      meta.focus = focusRow.slug;
    } else if (meta.focus || meta.query) {
      meta.focusMissing = true;
    }

    let rootSlug = focusAllowed ? focusRow.slug : null;

    if (!rootSlug) {
      // An unfocused graph is a set of disconnected dots if we just take the
      // highest-degree pages. Pick a readable anchor instead: a person for the
      // entity view, a real event for the event view, and only then fall back
      // to conversations/concepts. BFS from that anchor keeps the overview
      // connected.
      const seeds = await fetchOverviewSeeds({
        types: effectiveTypes,
        linkTypes: effectiveLinkTypes,
        sources: sourceList,
        includeStructural,
        seedLimit: OVERVIEW_SEED_MAX,
      });
      const priority = (type) => {
        if (type === 'person') return 0;
        if (type === 'project' || type === 'company') return 1;
        if (['meeting', 'event', 'task', 'lesson'].includes(type)) return 2;
        if (type === 'concept') return 3;
        return 4;
      };
      seeds.sort(
        (a, b) =>
          priority(a.type) - priority(b.type) || (b.degree || 0) - (a.degree || 0),
      );
      if (seeds[0]) {
        rootSlug = seeds[0].slug;
        meta.anchor = rootSlug;
      }
    }

    if (rootSlug) {
      nodeIds.add(rootSlug);
      let frontier = [rootSlug];

      for (let level = 0; level < maxDepth && frontier.length; level += 1) {
        const rows = await fetchEdgesForFrontier({
          frontier,
          types: effectiveTypes,
          linkTypes: effectiveLinkTypes,
          sources: sourceList,
          includeStructural,
          limit: maxEdges - edges.size,
        });
        if (rows.length >= Math.max(1, maxEdges - edges.size)) truncated = true;
        const next = [];
        for (const row of rows) {
          addEdge(edges, row);
          for (const slug of [row.from_slug, row.to_slug]) {
            if (nodeIds.has(slug)) continue;
            if (nodeIds.size >= maxNodes) {
              truncated = true;
              continue;
            }
            nodeIds.add(slug);
            next.push(slug);
          }
          if (edges.size >= maxEdges) {
            truncated = true;
            break;
          }
        }
        frontier = next;
        if (nodeIds.size >= maxNodes || edges.size >= maxEdges) break;
      }
    }
  }

  const edgeList = finalizeEdges(edges);
  const degree = new Map();
  for (const edge of edgeList) {
    degree.set(edge.from, (degree.get(edge.from) || 0) + edge.weight);
    degree.set(edge.to, (degree.get(edge.to) || 0) + edge.weight);
  }

  const nodeRows = preloadedNodeRows || (await fetchNodeMeta([...nodeIds]));
  const nodes = [...nodeIds]
    .map((slug) => nodeRows.get(slug))
    .filter(Boolean)
    .map((row) => toNode(row, degree.get(row.slug) || 0));

  const present = new Set(nodes.map((node) => node.slug));
  const visibleEdges = edgeList.filter(
    (edge) => present.has(edge.from) && present.has(edge.to),
  );

  meta.truncated = isFull ? false : truncated || nodes.length >= maxNodes;
  meta.nodeCount = nodes.length;
  meta.edgeCount = visibleEdges.length;

  return { nodes, edges: visibleEdges, meta };
}

export const GRAPH_LIMITS = {
  maxNodes: MAX_NODES,
  defaultNodes: DEFAULT_NODES,
  maxEdges: MAX_EDGES,
  maxDepth: MAX_DEPTH,
};