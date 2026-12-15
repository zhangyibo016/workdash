import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import {
  normalizeCreateInput,
  normalizePatchInput,
  eventsDiffer,
} from '@/lib/caldav/payload';
import {
  createLocalEvent,
  localEventToJson,
  findLocalEventByUid,
  updateLocalEvent,
  deleteLocalEvent,
} from '@/lib/localCalendar';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

function errorResponse(message, status = 500) {
  return NextResponse.json({ error: message }, { status, headers: NO_STORE });
}

/* 日历上的事件来源其实有两类：
     - local：存在我们自己 Postgres 里的事件（Agent 建的、或者你在界面上建的）
     - DingTalk CalDAV：远端只读，Allow 头里根本没有 PUT/DELETE
   钉钉那边不能写，所以所有写操作都只允许作用在 local 事件上；
   这个路由是给界面用的 —— 界面上以前压根没有任何新建日程的入口，
   唯一能产生事件的是 Hermes 走 MCP 写操作闸门。
   入参刻意做成「表单友好」的形状（date + HH:mm 的时间选择器），
   内部再转成 CalDAV 那种严格的带时区偏移的时间戳。 */

function parseClock(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/** Form-shaped body → the strict shape normalizeCreateInput expects. */
function formToCreateBody(body) {
  const allDay = body?.allDay === true;
  const date = typeof body?.date === 'string' ? body.date : null;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { error: 'date must be YYYY-MM-DD' };
  }

  if (allDay) {
    return {
      summary: body.summary,
      allDay: true,
      start: date,
      // end 是排他的：一天的活动写当天+1 天，所以这里要加一天。
      end: body.endDate || addDaysToKey(date, 1),
      description: body.description,
      location: body.location,
    };
  }

  const startClock = parseClock(body.startTime) || { hour: 9, minute: 0 };
  const start = buildLocalStamp(date, startClock);
  if (!start) return { error: 'invalid start time' };

  let end;
  if (body.endDate || body.endTime) {
    const endDate =
      typeof body.endDate === 'string' && body.endDate ? body.endDate : date;
    const endClock = parseClock(body.endTime) || { hour: 10, minute: 0 };
    end = buildLocalStamp(endDate, endClock);
  }
  if (!end || new Date(end).getTime() <= new Date(start).getTime()) {
    // 结束时间早于开始时间时不要静默改写成 +1h —— 那是在替用户编数据，
    // 直接告诉用户哪里不对。
    return { error: 'end must be after start' };
  }

  return {
    summary: body.summary,
    allDay: false,
    start,
    end,
    description: body.description,
    location: body.location,
  };
}

/** Build an ISO timestamp with the server's local offset, no Z suffix. */
function buildLocalStamp(date, { hour, minute }) {
  const d = new Date(`${date}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  d.setHours(hour, minute, 0, 0);
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  const local = `${date}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`;
  return `${local}${sign}${hh}:${mm}`;
}

function addDaysToKey(dateKey, days) {
  const d = new Date(`${dateKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse('Invalid JSON body', 400);
  }

  const shaped = formToCreateBody(body);
  if (shaped.error) return errorResponse(shaped.error, 400);

  const normalized = normalizeCreateInput(shaped);
  if (normalized.error) return errorResponse(normalized.error, 400);

  try {
    const event = await createLocalEvent({
      uid: randomUUID(),
      origin: 'human',
      ...normalized.value,
    });
    return NextResponse.json(
      { event: localEventToJson(event) },
      { status: 201, headers: NO_STORE },
    );
  } catch (error) {
    console.error('[calendar/local-events] create', error);
    return errorResponse('Failed to create calendar event', 500);
  }
}

export async function PATCH(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse('Invalid JSON body', 400);
  }

  const uid = body?.uid;
  const current = await findLocalEventByUid(uid);
  if (!current) return errorResponse('Event not found', 404);

  // 表单形状 → 严格形状。只有真正改了字段才把它塞进 patch，
  // 否则 normalizePatchInput 会因为「没带可编辑字段」直接拒掉。
  const patch = {};
  if (body.summary !== undefined) patch.summary = body.summary;
  if (body.description !== undefined) patch.description = body.description;
  if (body.location !== undefined) patch.location = body.location;
  if (body.allDay !== undefined) patch.allDay = body.allDay;

  if (body.date !== undefined || body.startTime !== undefined) {
    const shaped = formToCreateBody({
      ...body,
      summary: body.summary ?? current.summary,
      allDay: body.allDay ?? current.allDay,
    });
    if (shaped.error) return errorResponse(shaped.error, 400);
    patch.start = shaped.start;
    patch.allDay = shaped.allDay;
    if (shaped.end) patch.end = shaped.end;
  }

  const merged = normalizePatchInput(patch, current);
  if (merged.error) return errorResponse(merged.error, 400);

  if (!eventsDiffer(current, merged.value)) {
    return NextResponse.json(
      { event: localEventToJson(current) },
      { headers: NO_STORE },
    );
  }

  try {
    const event = await updateLocalEvent(uid, merged.value);
    return NextResponse.json(
      { event: localEventToJson(event) },
      { headers: NO_STORE },
    );
  } catch (error) {
    console.error('[calendar/local-events] update', error);
    return errorResponse('Failed to update calendar event', 500);
  }
}

export async function DELETE(request) {
  const uid = request.nextUrl?.searchParams?.get('uid');
  if (!uid) return errorResponse('Missing required query param `uid`', 400);

  const current = await findLocalEventByUid(uid);
  if (!current) return errorResponse('Event not found', 404);

  try {
    await deleteLocalEvent(uid);
    return new NextResponse(null, { status: 204, headers: NO_STORE });
  } catch (error) {
    console.error('[calendar/local-events] delete', error);
    return errorResponse('Failed to delete calendar event', 500);
  }
}
