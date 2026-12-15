import { NextResponse } from 'next/server';
import { fileExists, writeNote } from '@/lib/vault';
import { triggerGbrainSync } from '@/lib/gbrainSync';
import { loadPeopleDirectory } from '@/lib/meetings/peopleDirectory';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function slugify(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function yamlString(value) {
  return JSON.stringify(String(value ?? ''));
}

function personMarkdown(displayName) {
  return `---\ntype: person\ntitle: ${yamlString(displayName)}\nstatus: stub\naliases:\n  - ${yamlString(displayName)}\nneeds_verification: true\ntags:\n  - person\n---\n\n# ${displayName}\n\n- 备注：由人物选择器新建，待补充。\n`;
}

/**
 * GET /api/meetings/people?q=<text>&limit=<n>
 *
 * Canonical people-note names, used by the meeting prefill card. The UI only
 * lets users pick from this list; it never writes a free-text attendee name.
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const query = (searchParams.get('q') || '').trim().toLowerCase();
  const limit = Math.min(
    Math.max(Number(searchParams.get('limit')) || 30, 1),
    100,
  );

  try {
    const directory = await loadPeopleDirectory();
    const filtered = query
      ? directory.people.filter(
          (person) =>
            person.name.toLowerCase().includes(query) ||
            person.displayName.toLowerCase().includes(query) ||
            person.aliases.some((alias) => alias.includes(query)),
        )
      : directory.people;
    const sorted = [...filtered].sort((a, b) => {
      const aStarts =
        query &&
        (a.displayName.toLowerCase().startsWith(query) ||
          a.name.toLowerCase().startsWith(query));
      const bStarts =
        query &&
        (b.displayName.toLowerCase().startsWith(query) ||
          b.name.toLowerCase().startsWith(query));
      if (aStarts !== bStarts) return aStarts ? -1 : 1;
      return a.displayName.localeCompare(b.displayName, 'zh-CN');
    });

    return NextResponse.json(
      {
        query,
        total: sorted.length,
        people: sorted.slice(0, limit),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    console.error('[meeting-people] load failed', error);
    return NextResponse.json(
      {
        query,
        total: 0,
        people: [],
        error: '人物库暂时读不到',
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }
}

/**
 * POST /api/meetings/people
 * Body: { displayName: string, slug?: string }
 *
 * Creates a minimal person stub so an external speaker can be selected without
 * inventing a temporary name inside the meeting card. The card follows up by
 * adding the returned display name to the attendee list.
 */
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const displayName = String(body?.displayName || '').trim();
  const requestedSlug = String(body?.slug || '').trim();
  if (!displayName) {
    return NextResponse.json({ error: '请填写姓名' }, { status: 400 });
  }
  if (displayName.length > 80) {
    return NextResponse.json({ error: '姓名太长' }, { status: 400 });
  }

  const slug = slugify(requestedSlug || displayName);
  if (!slug) {
    return NextResponse.json(
      { error: '请填写英文名或文件名（用于生成人物页路径）' },
      { status: 400 },
    );
  }

  try {
    const directory = await loadPeopleDirectory({ force: true });
    const existing = directory.people.find(
      (person) =>
        person.displayName.toLowerCase() === displayName.toLowerCase() ||
        person.name.toLowerCase() === slug ||
        person.aliases.includes(displayName.toLowerCase()),
    );
    if (existing) {
      return NextResponse.json({
        created: false,
        person: {
          name: existing.name,
          displayName: existing.displayName,
          aliases: existing.aliases,
        },
      });
    }

    const path = `people/${slug}.md`;
    if (await fileExists(path)) {
      return NextResponse.json(
        { error: `人物页已存在：people/${slug}.md` },
        { status: 409 },
      );
    }

    await writeNote(path, personMarkdown(displayName), { atomic: true });
    triggerGbrainSync('meeting-prefill-new-person');
    await loadPeopleDirectory({ force: true }).catch(() => {});

    return NextResponse.json(
      {
        created: true,
        person: { name: slug, displayName, aliases: [] },
      },
      { status: 201 },
    );
  } catch (error) {
    console.error('[meeting-people] create failed', error);
    return NextResponse.json({ error: '新建人物失败' }, { status: 500 });
  }
}
