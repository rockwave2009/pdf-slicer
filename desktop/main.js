/**
 * PDF 截取器 —— Electron 桌面版主进程
 *
 * 界面与浏览器版完全一致：启动一个只监听 127.0.0.1 的静态服务（服务 dist/ 混淆发布版），
 * 用独立窗口打开。PDF 解析 / 导出仍全部在渲染进程本地完成，不上传。
 * Pro 授权仍使用离线 ECDSA 授权码，激活状态保存在应用数据目录（localStorage）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, Menu, dialog, session, shell } from 'electron';
import { startStaticServer } from '../server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_DIR = path.join(__dirname, '..');

let mainWindow = null;
let mainServer = null;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(init).catch((err) => {
    dialog.showErrorBox('启动失败', String((err && err.stack) || err));
    app.quit();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    if (mainServer) {
      const server = mainServer;
      mainServer = null;
      server.close().catch(() => {});
    }
  });

  app.on('activate', () => {
    if (!mainWindow && mainServer) createWindow(mainServer.url);
  });
}

function resolvePublicDir() {
  const distDir = path.join(BASE_DIR, 'dist');
  if (fs.existsSync(path.join(distDir, 'index.html'))) return distDir;
  const publicDir = path.join(BASE_DIR, 'public');
  if (fs.existsSync(path.join(publicDir, 'index.html'))) return publicDir;
  throw new Error(`找不到界面资源（${distDir} 或 ${publicDir}）。请先执行 npm run build。`);
}

async function init() {
  Menu.setApplicationMenu(buildMenu());
  mainServer = await startStaticServer({ port: 0, publicDir: resolvePublicDir() });
  setupDownloads();
  createWindow(mainServer.url);
}

function setupDownloads() {
  // 直接保存到系统「下载」文件夹，不弹保存对话框；重名自动加 (1)、(2)…
  session.defaultSession.on('will-download', (_event, item) => {
    try {
      const downloadsDir = app.getPath('downloads');
      const filename = item.getFilename() || 'PDF.pdf';
      const ext = path.extname(filename);
      const stem = path.basename(filename, ext);
      let target = path.join(downloadsDir, filename);
      let n = 1;
      while (fs.existsSync(target)) {
        target = path.join(downloadsDir, `${stem} (${n})${ext}`);
        n += 1;
      }
      item.setSavePath(target);
    } catch {
      /* 保存路径设置失败时退回 Electron 默认行为 */
    }
  });
}

function createWindow(url) {
  const origin = new URL(url).origin;
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 920,
    minWidth: 900,
    minHeight: 620,
    title: 'PDF 截取器',
    backgroundColor: '#f7f5f1',
    show: false,
    autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow) mainWindow.show();
  });

  // 外部链接用系统浏览器打开；不允许窗口跳到本机服务之外的地址
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (!target.startsWith(`${origin}/`) && target !== origin) {
      event.preventDefault();
      if (/^https?:\/\//i.test(target)) shell.openExternal(target);
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadURL(url);
}

function showAbout() {
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: '关于 PDF 截取器',
    message: `PDF 截取器 ${app.getVersion()}`,
    detail: [
      '在浏览器本地挑选页面，合并 / 逐页 / 按目录书签拆分 PDF，支持左右对开切分。',
      '文件全程在本机处理，不上传。',
      '',
      '版权所有 (c) 2026 wangjun，非商业个人使用免费，商业用途需取得授权（见 LICENSE）。',
    ].join('\n'),
    buttons: ['好'],
  });
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about', label: '关于 PDF 截取器' },
              { type: 'separator' },
              { role: 'hide', label: '隐藏 PDF 截取器' },
              { role: 'hideOthers', label: '隐藏其他' },
              { role: 'unhide', label: '显示全部' },
              { type: 'separator' },
              { role: 'quit', label: '退出 PDF 截取器' },
            ],
          },
        ]
      : []),
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        ...(isMac
          ? [{ type: 'separator' }, { role: 'front', label: '前置全部窗口' }]
          : [{ role: 'close', label: '关闭' }]),
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '打开下载文件夹', click: () => shell.openPath(app.getPath('downloads')) },
        { label: '关于 PDF 截取器', click: showAbout },
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}
