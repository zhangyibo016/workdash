/**
 * app/layout.js — Root layout with sidebar + header shell.
 * Wraps all pages with the persistent navigation and top bar.
 */

import './fonts.css';
import './globals.css';
import './overlay.css';
// /chat 消息内容渲染锁（冻结区），必须排在 globals.css 之后。
import './chat-content-lock.css';
import Sidebar from '@/components/layout/Sidebar';
import Header from '@/components/layout/Header';
import AppShell from '@/components/layout/AppShell';
import RouteTransition from '@/components/layout/RouteTransition';
import { MobileNavProvider } from '@/components/layout/MobileNavContext';
import OfflineBanner from '@/components/layout/OfflineBanner';
import PushPermissionPrompt from '@/components/layout/PushPermissionPrompt';
import { ToastProvider } from '@/components/ui/Toast';
import SubmitConfirmationDialog from '@/components/yungu/SubmitConfirmationDialog';
import UploadProgressToast from '@/components/meetings/UploadProgressToast';
import RecordingIndicator from '@/components/meetings/RecordingIndicator';
import ActionAutoRun from '@/components/ActionAutoRun';
import StarField from '@/components/visual/StarField';

export const metadata = {
  title: process.env.APP_NAME || 'WorkDash',
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: process.env.APP_NAME || 'WorkDash',
  },
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f6f4ee' },
    { media: '(prefers-color-scheme: dark)', color: '#0a0a0a' },
  ],
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" data-v3theme="light">
      <head>
        <link rel="apple-touch-icon" href="/icons/icon-192x192.png" />
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){try{localStorage.removeItem('wd-ui');localStorage.removeItem('wd-theme');document.cookie='wd-ui=; path=/; max-age=0; samesite=lax';document.documentElement.dataset.v3theme=(localStorage.getItem('wd-v3-theme')==='dark')?'dark':'light'}catch(e){document.documentElement.dataset.v3theme='light'}})();",
          }}
        />
      </head>
      <body className="bg-[var(--background)] text-[var(--foreground)] min-h-screen">
        {/* Apple Music 式流动环境光：仅桌面端渲染（≥768px），手机端
            display:none 完全不建层、零开销；prefers-reduced-motion 也关闭。
            色斑只动画 transform，不触发重绘。 */}
        <div className="ambient-flow" aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
        {/* 整页固定星场：仅深空配色渲染。 */}
        <StarField />
        {/* 全站 toast 上下文。之前 ToastProvider 从未挂载，/yungu/messages
        等调用 useToast() 的页面一打开就抛错——只是没人访问 + force-dynamic
        跳过构建期渲染，问题一直被掩盖。挂在根布局符合组件设计意图。 */}
        <ToastProvider>
          <MobileNavProvider>
            <AppShell>
              <Sidebar />
              <div className="app-main">
                <Header />
                <RouteTransition>{children}</RouteTransition>
              </div>
            </AppShell>
          </MobileNavProvider>
          <OfflineBanner />
          <PushPermissionPrompt />
          <SubmitConfirmationDialog />
          <UploadProgressToast />
          <RecordingIndicator />
          <ActionAutoRun />
        </ToastProvider>
      </body>
    </html>
  );
}
