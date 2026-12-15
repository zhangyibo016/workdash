import { NextResponse } from 'next/server';
import { isPushConfigured, sendToAllSubscriptions } from '@/lib/push';

export async function POST(request) {
  if (!isPushConfigured()) {
    return NextResponse.json(
      {
        error: 'Push notifications not configured',
        hint: '在 .env 配置 VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY 后重启 app',
      },
      { status: 503 },
    );
  }

  try {
    let payload;
    try {
      payload = await request.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON body' },
        { status: 400 },
      );
    }

    const { title, body, url } = payload || {};

    if (!title && !body) {
      return NextResponse.json(
        { error: 'title or body is required' },
        { status: 400 },
      );
    }

    const result = await sendToAllSubscriptions({ title, body, url });

    if (result.failed > 0) {
      console.warn(
        `[push/send] ${result.failed}/${result.total} 个终端发送失败`,
      );
    }

    return NextResponse.json(result);
  } catch (error) {
    console.error('Error sending push notifications:', error);
    return NextResponse.json(
      { error: 'Failed to send notifications' },
      { status: 500 },
    );
  }
}