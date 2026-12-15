import http from 'node:http';
import net from 'node:net';
import { execFileSync } from 'node:child_process';

const LISTEN_PORT = Number(process.env.PROXY_PORT || 3003);
const FIXED_HERMES_PORT = process.env.HERMES_PORT ? Number(process.env.HERMES_PORT) : null;
const APP_PORT = Number(process.env.APP_PORT || 3004);

let hermesPort = FIXED_HERMES_PORT ?? 57599;
let lastDetect = 0;
function detectHermesPort() {
  if (FIXED_HERMES_PORT) return;
  if (Date.now() - lastDetect < 5000) return;
  lastDetect = Date.now();
  try {
    const pid = execFileSync('pgrep', ['-f', 'hermes_cli.main serve'], { encoding: 'utf8' }).trim().split('\n')[0];
    if (!pid) return;
    const out = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', pid], { encoding: 'utf8' });
    const m = out.match(/:(\d+)\s*\(LISTEN\)/);
    if (m) hermesPort = Number(m[1]);
  } catch {
    /* hermes not running */
  }
}
detectHermesPort();

function forward(req, res, port) {
  const options = {
    host: '127.0.0.1',
    port,
    method: req.method,
    path: req.url,
    headers: { ...req.headers, host: `127.0.0.1:${port}` },
  };
  const upstream = http.request(options, (ur) => {
    res.writeHead(ur.statusCode ?? 502, ur.headers);
    ur.pipe(res);
  });
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502).end('bad gateway');
    else res.destroy();
  });

  // Propagate client disconnects upstream. Without this, a browser that
  // navigates away mid-download leaves the upstream request running to
  // completion: the socket, the request buffers and the server-side work all
  // stay alive for a response nobody will read. The upgrade handler already
  // did this via its `bye` hook; plain HTTP did not.
  const abandon = () => {
    if (!upstream.destroyed) upstream.destroy();
  };
  req.on('aborted', abandon);
  req.on('error', abandon);
  res.on('close', () => {
    // 'close' also fires on a normal finish, so only tear down if the response
    // never completed.
    if (!res.writableEnded) abandon();
  });

  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  detectHermesPort();
  if (req.url === '/hermes' || req.url.startsWith('/hermes/')) {
    req.url = req.url.slice('/hermes'.length) || '/';
    return forward(req, res, hermesPort);
  }
  forward(req, res, APP_PORT);
});

server.on('upgrade', (req, socket, head) => {
  detectHermesPort();
  const isHermes = req.url === "/hermes" || req.url.startsWith("/hermes/");
  const port = isHermes ? hermesPort : APP_PORT;
  if (isHermes) req.url = req.url.slice('/hermes'.length) || '/';
  const upstream = net.connect(port, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      let value = req.rawHeaders[i + 1];
      if (name.toLowerCase() === 'host') value = `127.0.0.1:${port}`;
      lines.push(`${name}: ${value}`);
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head?.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  const bye = () => socket.destroy();
  upstream.on('error', bye);
  socket.on('error', () => upstream.destroy());
  upstream.on('close', bye);
});

server.listen(LISTEN_PORT, '127.0.0.1', () => {
  console.log(`hermes-proxy :${LISTEN_PORT} -> /hermes/*: dyn, *: ${APP_PORT}`);
});

server.on('clientError', (err, socket) => socket.destroy());
process.on('uncaughtException', (err) => {
  console.error('uncaught:', err.message);
});
process.on('unhandledRejection', (err) => {
  console.error('unhandled:', err?.message ?? err);
});
