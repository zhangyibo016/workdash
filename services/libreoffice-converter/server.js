import express from 'express';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';

const PORT = Number(process.env.PORT) || 8080;
const DOWNLOAD_TIMEOUT_MS = Number(process.env.DOWNLOAD_TIMEOUT_MS) || 60000;
const CONVERT_TIMEOUT_MS = Number(process.env.CONVERT_TIMEOUT_MS) || 120000;

const app = express();
app.use(express.json({ limit: '1mb' }));

const SPREADSHEET_EXTENSIONS = new Set(['.xls', '.xlsx', '.ods']);
const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.html',
  '.htm',
  '.csv',
  '.json',
]);

async function downloadFile(url, destPath) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(
        `Download failed: ${response.status} ${response.statusText}`,
      );
    }
    await pipeline(
      response.body,
      (await import('node:fs')).createWriteStream(destPath),
    );
  } finally {
    clearTimeout(timeout);
  }
}

// soffice 串行队列：即使每个调用有独立 profile，多个 soffice 同时冷启动
// 仍会偶发 exit 1（字体配置/引导竞争）。转换本身暖机后 1-2 秒，排队串行
// 最稳，也顺便避免了资源竞争。
let sofficeQueue = Promise.resolve();

/** 把 fn 排入全局 soffice 队列，保证同一时刻最多一个 soffice 进程。 */
function enqueueSoffice(fn) {
  const run = sofficeQueue.then(fn, fn);
  // 队列尾巴吞掉错误，保证后续任务不受前一个失败影响
  sofficeQueue = run.catch(() => {});
  return run;
}

async function convertWithLibreOffice(
  inputPath,
  outputDir,
  // 必须用带编码的过滤器：容器 LANG 为空（POSIX/C），默认 `txt:Text` 会把
  // 所有非 ASCII 字符写成 "?"（中文作业/讲义全变问号）。UTF8 过滤器不依赖
  // 进程 locale，输出带 BOM，调用方 trim() 时会去掉。
  filter = 'txt:Text (encoded):UTF8',
) {
  // 每次调用一个独立 UserInstallation profile：soffice 默认共享
  // ~/.config/libreoffice，并发调用时后来的进程会委托给已运行的实例然后
  // exit 0 —— 但什么都没转换，读输出文件时才以 ENOENT 暴露（曾导致
  // dingtalk_read_attachment / yungu 附件提取随机失败）。
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lo-profile-'));
  try {
    return await enqueueSoffice(
      () =>
        new Promise((resolve, reject) => {
          const proc = spawn(
            'soffice',
            [
              `-env:UserInstallation=file://${profileDir}`,
              '--headless',
              '--nologo',
              '--nofirststartwizard',
              '--convert-to',
              filter,
              '--outdir',
              outputDir,
              inputPath,
            ],
            {
              timeout: CONVERT_TIMEOUT_MS,
              // 容器以 nobody 运行，HOME=/nonexistent 不可写：fontconfig
              // 起不来，soffice 静默 exit 0 且不产出任何文件（docx/xlsx/pptx
              // 转换全部空转）。给它一个可写的 HOME。
              env: { ...process.env, HOME: '/tmp/lo-home', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
            },
          );

          let stderr = '';
          proc.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
          });

          proc.on('error', reject);
          proc.on('close', (code) => {
            if (code !== 0) {
              reject(
                new Error(`LibreOffice exited ${code}: ${stderr.slice(0, 500)}`),
              );
              return;
            }
            resolve();
          });
        }),
    );
  } finally {
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function extractFromPath(inputPath, originalName, workDir) {
  const ext = path.extname(originalName).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext)) {
    const text = await fs.readFile(inputPath, 'utf-8');
    return { text, format: ext === '.html' || ext === '.htm' ? 'html' : 'text' };
  }

  const baseName = path.basename(originalName, ext);
  if (SPREADSHEET_EXTENSIONS.has(ext)) {
    await convertWithLibreOffice(inputPath, workDir, 'html:HTML (StarCalc)');
    const html = await fs.readFile(path.join(workDir, `${baseName}.html`), 'utf-8');
    return { text: html, format: 'html' };
  }

  await convertWithLibreOffice(inputPath, workDir);
  const outPath = path.join(workDir, `${baseName}.txt`);
  try {
    const text = await fs.readFile(outPath, 'utf-8');
    return { text, format: 'text' };
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    const files = await fs
      .readdir(workDir)
      .catch(() => []);
    throw new Error(
      `LibreOffice 未生成 ${baseName}.txt（工作目录内容：${files.join(', ') || '空'}）`,
    );
  }
}

async function extractText(url) {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lo-convert-'));
  try {
    const originalName = path.basename(new URL(url).pathname) || 'document';
    const inputPath = path.join(workDir, originalName);
    await downloadFile(url, inputPath);
    const result = await extractFromPath(inputPath, originalName, workDir);
    return { ...result, success: true };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

app.get('/health', (_req, res) => {
  res.json({ healthy: true });
});

app.post(
  '/convert-upload',
  express.raw({ type: () => true, limit: '100mb' }),
  async (req, res) => {
    let filename = 'document.bin';
    try {
      filename = path.basename(
        decodeURIComponent(String(req.headers['x-filename'] || 'document.bin')),
      );
    } catch {
      filename = 'document.bin';
    }
    if (!Buffer.isBuffer(req.body) || req.body.byteLength === 0) {
      res.status(400).json({ success: false, error: 'Missing request body' });
      return;
    }

    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lo-upload-'));
    try {
      const inputPath = path.join(workDir, filename);
      await fs.writeFile(inputPath, req.body);
      const result = await extractFromPath(inputPath, filename, workDir);
      res.json({ ...result, success: true });
    } catch (error) {
      console.error('[libreoffice-converter] upload conversion failed', error);
      res.status(500).json({ success: false, error: error.message });
    } finally {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  },
);

app.post('/convert', async (req, res) => {
  const { url } = req.body || {};
  if (!url || typeof url !== 'string') {
    res.status(400).json({ success: false, error: 'Missing url field' });
    return;
  }

  try {
    const result = await extractText(url);
    res.json(result);
  } catch (error) {
    console.error('[libreoffice-converter] conversion failed', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  // soffice 需要可写的 HOME（fontconfig 缓存等），启动时先建好。
  fs.mkdir('/tmp/lo-home', { recursive: true }).catch(() => {});
  console.log(`LibreOffice converter listening on 0.0.0.0:${PORT}`);
});
