
import React from 'react';
import GitlabClient from '@/components/gitlab/GitlabClient';

export const metadata = {
  title: 'GitLab - WorkDash',
};

export default function GitlabPage() {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <GitlabClient />
    </div>
  );
}
