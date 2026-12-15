
import React from 'react';
import FtClient from '@/components/fine-tune/FtClient';

export const metadata = {
  title: '微调训练场 - WorkDash',
};

export default function FineTunePage() {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <FtClient />
    </div>
  );
}
