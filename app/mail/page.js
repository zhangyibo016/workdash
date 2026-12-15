
import React from 'react';
import MailClient from '@/components/mail/MailClient';

export const metadata = {
  title: 'Mail - WorkDash',
};

export default function MailPage() {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <MailClient />
    </div>
  );
}
