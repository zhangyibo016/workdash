import BrowserClient from '@/components/browser/BrowserClient';
import config from '@/lib/config';

export const metadata = {
  title: 'Browser - WorkDash',
};

/**
 * The proxy is the whole feature, so when it is switched off the page explains
 * itself instead of showing a toolbar whose every request 403s. Kept on the
 * server side because `browserEnabled` is a runtime variable the client bundle
 * cannot read.
 */
export default function BrowserPage() {
  if (!config.browserEnabled) {
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-2 p-8 text-center">
        <h1 className="text-lg font-semibold">Embedded browser is disabled</h1>
        <p className="max-w-md text-sm text-[var(--text-secondary)]">
          This deployment runs with <code>BROWSER_ENABLED=false</code>, so no page can be fetched
          through the dashboard. Remove the variable to enable the Browser tab.
        </p>
      </div>
    );
  }

  return <BrowserClient />;
}
