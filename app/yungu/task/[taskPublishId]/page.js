import { notFound } from 'next/navigation';
import TaskDetailClient from '@/components/yungu/TaskDetailClient';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const revalidate = 0;

export const metadata = {
  title: '作业详情',
  description: '云谷作业要求、附件与 Hermes 问答',
};

export default async function YunguTaskPage({ params }) {
  const { taskPublishId } = await params;
  if (!taskPublishId) notFound();
  return <TaskDetailClient taskPublishId={String(taskPublishId)} />;
}
