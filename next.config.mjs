import withSerwist from '@serwist/next';

// Cap the number of static-generation workers on memory-constrained hosts.
// Unset/0 keeps Next's default; set NEXT_BUILD_CPUS=2 for a low-load build.
const buildCpus = Number.parseInt(process.env.NEXT_BUILD_CPUS || '', 10);

/** @type {import('next').NextConfig} */
const nextConfig = {
  ...(buildCpus > 0 ? { experimental: { cpus: buildCpus } } : {}),
  output: 'standalone',
  // Next 16 expects an object keyed by route. The old array form made Next glob
  // the whole project (including root-owned runtime dirs like chatgpt-profile/),
  // which fails the build with EACCES when running outside Docker.
  outputFileTracingIncludes: {
    '/*': [
      './node_modules/pdfjs-dist/legacy/build/pdf.mjs',
      './node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs',
    ],
  },
  serverExternalPackages: [
    'chokidar',
    'gray-matter',
    '@prisma/client',
    '@prisma/adapter-pg',
    'pdfjs-dist',
    'imapflow',
    'mailparser',
    'nodemailer',
    'cheerio',
    'jsdom',
    '@mozilla/readability',
    'turndown',
    'undici',
  ],
  async rewrites() {
    return [
      {
        source: '/grafana/:path*',
        destination: 'http://grafana:3000/grafana/:path*',
      },
      {
        source: '/english-app/:path*',
        destination: 'http://english-center:3030/:path*',
      },
      // 声纹 UI（/voiceprint）的录入/验证请求转到 local-asr 侧车。
      // 同源转发，浏览器不用直连 8000，也不用处理 CORS。
      {
        source: '/voiceprint-api/:path*',
        destination: 'http://local-asr:8000/:path*',
      },
    ];
  },
  async headers() {
    return [
      {
        source: '/manifest.webmanifest',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'GET' },
        ],
      },
      {
        source: '/sw.js',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'GET' },
        ],
      },
      {
        source: '/icons/:path*',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'GET' },
        ],
      },
    ];
  },
};

// Serwist uses webpack, which conflicts with Turbopack (Next.js 16 default).
// In dev we skip it; in production we build with --webpack.
const isProd = process.env.NODE_ENV === 'production';

export default isProd
  ? withSerwist({
      swSrc: 'sw/service-worker.js',
      swDest: 'public/sw.js',
      cacheOnNavigation: true,
      reloadOnOnline: true,
    })(nextConfig)
  : nextConfig;
