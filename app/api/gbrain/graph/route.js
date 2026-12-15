import { NextResponse } from 'next/server';
import { getMemoryGraph } from '@/lib/gbrain/graph';

export const dynamic = 'force-dynamic';

function boolParam(value) {
  return value === '1' || value === 'true' || value === 'yes';
}

/**
 * GET /api/gbrain/graph — bounded, read-only memory graph for the Files view.
 *
 * Query: focus, q, depth, layers, types, linkTypes, sources,
 *        includeStructural, limit, full.
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  try {
    const graph = await getMemoryGraph({
      focus: searchParams.get('focus') || '',
      q: searchParams.get('q') || '',
      depth: searchParams.get('depth') || undefined,
      layers: searchParams.get('layers') || undefined,
      types: searchParams.get('types') || undefined,
      linkTypes: searchParams.get('linkTypes') || undefined,
      sources: searchParams.get('sources') || undefined,
      includeStructural: boolParam(searchParams.get('includeStructural')),
      limit: searchParams.get('limit') || undefined,
      full: boolParam(searchParams.get('full')),
    });
    return NextResponse.json(graph, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    console.error('gbrain graph query failed:', error);
    return NextResponse.json(
      {
        nodes: [],
        edges: [],
        meta: {
          configured: true,
          error: error?.message || 'graph query failed',
          nodeCount: 0,
          edgeCount: 0,
        },
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}