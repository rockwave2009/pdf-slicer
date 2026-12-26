#!/usr/bin/env node
/**
 * PDF 页面截取器 —— 本地静态服务
 *
 * 只用 Node 内置模块：把 public/ 目录通过 http://127.0.0.1:<端口> 提供给浏览器。
 * PDF 的解析、预览和截取全部在浏览器里完成，服务端不接收、也不保存任何 PDF。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 默认服务 public/；构建混淆发布版或桌面 App 时可用环境变量 / 参数指向 dist/
let PUBLIC_ROOT = path.resolve(process.env.PDF_SLICER_PUBLIC_DIR || path.join(__dirname, 'public'));
const RUN_DIR = path.join(__dirname, '.run');
const PID_FILE = path.join(RUN_DIR, 'server.pid');
const HOST = '127.0.0.1';
const BASE_PORT = Number.parseInt(process.env.PDF_SLICER_PORT || process.env.PORT || '4380', 10) || 4380;
const MAX_PORT_TRIES = 100;
const APP_NAME = 'PDF 页面截取器';
const APP_VERSION = '1.3.0';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "connect-src 'self' blob: data:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
  ].join('; '),
};

let activeServer = null;
let listeningPort = null;

/* ------------------------------------------------------------------ */
/* PID 文件                                                            */
/* ------------------------------------------------------------------ */

function writePidFile(port) {
  fs.mkdirSync(RUN_DIR, { recursive: true });
  fs.writeFileSync(PID_FILE, `${process.pid}\n${port}\n`, 'utf8');
}

function removeOwnPidFile() {
  try {
    const firstLine = fs.readFileSync(PID_FILE, 'utf8').split(/\r?\n/)[0].trim();
    if (Number(firstLine) === process.pid) fs.unlinkSync(PID_FILE);
  } catch {
    /* 文件不存在或已被删除，无需处理 */
  }
}

/* ------------------------------------------------------------------ */
/* 静态文件                                                            */
/* ------------------------------------------------------------------ */

function resolvePublicPath(rawUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(rawUrl, `http://${HOST}`).pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\0')) return null;

  const relative = pathname.replace(/^\/+/, '');
  const candidate = path.resolve(PUBLIC_ROOT, relative === '' ? 'index.html' : relative);
  if (candidate !== PUBLIC_ROOT && !candidate.startsWith(PUBLIC_ROOT + path.sep)) return null;
  return candidate;
}

function sendText(res, status, text) {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function handleRequest(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    sendText(res, 405, '只支持 GET / HEAD 请求');
    return;
  }

  let pathname;
  try {
    pathname = new URL(req.url, `http://${HOST}`).pathname;
  } catch {
    sendText(res, 400, '请求地址无效');
    return;
  }

  if (pathname === '/api/health') {
    sendJson(res, 200, { ok: true, name: APP_NAME, version: APP_VERSION });
    return;
  }

  const filePath = resolvePublicPath(req.url);
  if (!filePath) {
    sendText(res, 403, '禁止访问');
    return;
  }

  let realPath;
  let stat;
  try {
    realPath = fs.realpathSync(filePath);
    if (realPath !== PUBLIC_ROOT && !realPath.startsWith(PUBLIC_ROOT + path.sep)) {
      sendText(res, 403, '禁止访问');
      return;
    }
    stat = fs.statSync(realPath);
    if (stat.isDirectory()) {
      realPath = path.join(realPath, 'index.html');
      stat = fs.statSync(realPath);
    }
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    sendText(res, 404, '页面不存在');
    return;
  }

  const ext = path.extname(realPath).toLowerCase();
  const isVendor = realPath.startsWith(path.join(PUBLIC_ROOT, 'vendor') + path.sep);
  const isCmapOrFont = isVendor && /[\\/](cmaps|standard_fonts)[\\/]/.test(realPath);
  const cacheControl = isCmapOrFont
    ? 'public, max-age=604800'
    : isVendor
      ? 'public, max-age=3600'
      : 'no-cache';

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': cacheControl,
    'Last-Modified': stat.mtime.toUTCString(),
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(realPath);
  stream.on('error', () => {
    if (!res.headersSent) sendText(res, 500, '读取文件失败');
    else res.destroy();
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/* ------------------------------------------------------------------ */
/* 可编程启动（供桌面 App / 测试调用）：不写 pid、不自动开浏览器        */
/* ------------------------------------------------------------------ */

export function startStaticServer({ port = 0, host = HOST, publicDir = '' } = {}) {
  if (publicDir) PUBLIC_ROOT = path.resolve(publicDir);
  return new Promise((resolve, reject) => {
    const server = http.createServer(handleRequest);
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      resolve({
        server,
        host,
        port: actualPort,
        url: `http://${host}:${actualPort}`,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          }),
      });
    });
  });
}

/* ------------------------------------------------------------------ */
/* 启动与退出                                                          */
/* ------------------------------------------------------------------ */

function openBrowser(url) {
  if (process.env.NO_OPEN === '1') return;
  let command = null;
  let args = [url];
  if (process.platform === 'darwin') command = 'open';
  else if (process.platform === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', url];
  } else if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) command = 'xdg-open';
  if (!command) return;

  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* 打不开浏览器不影响服务，用户可以手动访问终端里打印的地址 */
  }
}

function shutdown(reason) {
  removeOwnPidFile();
  const server = activeServer;
  if (!server) {
    process.exit(0);
    return;
  }
  activeServer = null;
  server.close(() => process.exit(0));
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  setTimeout(() => process.exit(0), 800).unref();
  if (reason) process.stdout.write(`\n正在停止${APP_NAME}…\n`);
}

function onListening(server, port, skippedPorts) {
  activeServer = server;
  listeningPort = port;
  server.on('error', (err) => {
    console.error(`服务运行出错：${err.message}`);
    shutdown();
  });

  try {
    writePidFile(port);
  } catch (err) {
    console.error(`无法写入 ${PID_FILE}：${err.message}`);
  }

  const url = `http://${HOST}:${port}`;
  if (skippedPorts.length) {
    console.log(`端口 ${skippedPorts.join('、')} 已被占用，改用 ${port}`);
  }
  console.log(`${APP_NAME} 已启动`);
  console.log(`  地址：${url}`);
  console.log('  停止：在本终端按 Ctrl + C，或另开终端执行 ./stop.sh');
  console.log('  提示：PDF 只在本机浏览器里处理，不会上传。');
  openBrowser(url);
}

function startListening(port, skippedPorts) {
  const server = http.createServer(handleRequest);
  const onListenError = (err) => {
    if (err.code === 'EADDRINUSE' && port - BASE_PORT + 1 < MAX_PORT_TRIES) {
      startListening(port + 1, [...skippedPorts, port]);
      return;
    }
    if (err.code === 'EADDRINUSE') {
      console.error(`从 ${BASE_PORT} 起尝试了 ${MAX_PORT_TRIES} 个端口都被占用，启动失败。`);
    } else if (err.code === 'EACCES') {
      console.error(`没有权限监听端口 ${port}：${err.message}`);
    } else {
      console.error(`启动失败：${err.message}`);
    }
    process.exit(1);
  };
  server.once('error', onListenError);
  server.listen(port, HOST, () => {
    server.off('error', onListenError);
    onListening(server, port, skippedPorts);
  });
}

// 仅当直接作为命令行入口运行时才启动服务；被桌面 App import 时只导出 startStaticServer
const isEntryPoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));
  process.on('exit', removeOwnPidFile);

  process.stdout.on('error', () => {});
  startListening(BASE_PORT, []);
}
