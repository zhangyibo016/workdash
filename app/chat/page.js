import { Suspense } from 'react';
import HermesChatClient from '@/components/hermes/HermesChatClient';

export const metadata = {
  title: 'Chat - WorkDash',
};

export default function ChatPage() {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <Suspense fallback={null}>
        <HermesChatClient />
      </Suspense>
    </div>
  );
}
