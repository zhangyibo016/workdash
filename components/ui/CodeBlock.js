'use client';

/* 代码块的统一外壳：语言标签 + 复制。
 *
 * Markdown.js 只覆盖 <pre>，所以行内 `code` 不受影响。`plot` / `diagram`
 * 语言不走代码样式，直接渲染成图；其余语言保持原来的等宽排版。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import PlotBlock from '@/components/ui/PlotBlock';
import DiagramBlock from '@/components/ui/DiagramBlock';

const LANGUAGE_LABELS = {
  js: 'JavaScript',
  jsx: 'JSX',
  ts: 'TypeScript',
  tsx: 'TSX',
  py: 'Python',
  python: 'Python',
  sh: 'Shell',
  bash: 'Bash',
  zsh: 'Shell',
  json: 'JSON',
  yaml: 'YAML',
  yml: 'YAML',
  sql: 'SQL',
  css: 'CSS',
  html: 'HTML',
  md: 'Markdown',
  text: 'Text',
};

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // http 局域网 / 旧浏览器没有 clipboard API，退回到 execCommand
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }
}

export default function CodeBlock({ language = '', code = '' }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = useCallback(async () => {
    const ok = await writeClipboard(code);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1600);
  }, [code]);

  if (language === 'plot') {
    return <PlotBlock source={code} />;
  }

  if (language === 'diagram') {
    return <DiagramBlock source={code} />;
  }

  const label = LANGUAGE_LABELS[language] || language || '代码';

  return (
    <div className="md-code">
      <div className="md-code-head">
        <span className="md-code-lang">{label}</span>
        <button
          type="button"
          className="md-code-copy"
          onClick={handleCopy}
          title="复制代码"
          aria-label="复制代码"
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      </div>
      <pre className="md-code-body">
        <code>{code}</code>
      </pre>
    </div>
  );
}
