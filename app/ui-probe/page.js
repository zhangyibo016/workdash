import { notFound } from 'next/navigation';
import ProbeClient from './ProbeClient';

/**
 * 浮层回归探针：仅在开发环境可访问，生产构建直接 404。
 * 用 `pnpm ui:overlay` 跑行为断言（top layer / Esc / 焦点归还）。
 */
export default function OverlayProbePage() {
  if (process.env.NODE_ENV === 'production') notFound();
  return <ProbeClient />;
}
