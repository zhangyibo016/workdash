#!/usr/bin/env node
/**
 * Dev verification proxy: /hermes/* (+WS) -> host gateway :9119, else -> next dev :3103.
 * Lets faultinject exercise unmerged code without rebuilding the production container.
 * Usage: node scripts/perf/devproxy.mjs [listenPort=3104]
 */
import http from 'node:http';
import { request as httpRequest } from 'node:http';

const PORT = Number(process.argv[2] || 3104);
const DEV = '127.0.0.1';
const DEV_PORT = 3103;
const GW_PORT = 9119;

const server = http.createServer((req, res) => {
  const toGateway = req.url.startsWith('/hermes/');
  const target = toGateway ? { host: DEV, port: GW_PORT, path: req.url.replace(/^\/hermes/, '') } : { host: DEV, port: DEV_PORT, path: req.url };
  const proxied = httpRequest({ host: target.host, port: target.port, path: target.path, method: req.method, headers: { ...req.headers, host: `${target.host}:${target.port}` } }, (up) => {
    res.writeHead(up.statusCode, up.headers);
    up.pipe(res);
  });
  proxied.on('error', () => { try { res.writeHead(502); res.end('proxy error'); } catch {} });
  // 客户端断开要传播给上游，否则 Next dev 的编译锁会被挂起请求占死。
  res.on('close', () => { try { proxied.destroy(); } catch {} });
  req.on('error', () => { try { proxied.destroy(); } catch {} });
  req.pipe(proxied);
});

server.on('upgrade', (req, socket, head) => {
  if (!req.url.startsWith('/hermes/')) { socket.destroy(); return; }
  const proxied = httpRequest({
    host: DEV,
    port: GW_PORT,
    path: req.url.replace(/^\/hermes/, ''),
    method: req.method,
    headers: { ...req.headers, host: `${DEV}:${GW_PORT}` },
  });
  proxied.on('upgrade', (upRes, upSocket, upHead) => {
    const lines = [`HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}`];
    for (const [k, v] of Object.entries(upRes.headers)) lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (upHead?.length) socket.write(upHead);
    upSocket.pipe(socket);
    socket.pipe(upSocket);
    const kill = () => { try { upSocket.destroy(); } catch {} try { socket.destroy(); } catch {} };
    upSocket.on('error', kill);
    socket.on('error', kill);
  });
  proxied.on('error', () => { try { socket.destroy(); } catch {} });
  proxied.end(head);
});

server.listen(PORT, '127.0.0.1', () => console.log(`devproxy :${PORT} -> dev:${DEV_PORT} / gateway:${GW_PORT}`));
