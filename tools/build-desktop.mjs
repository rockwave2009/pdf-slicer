#!/usr/bin/env node
/**
 * 打包 Electron 桌面 App（当前平台 / 架构）
 *
 * 流程：构建混淆发布版 dist → 组装暂存目录 .build/desktop-app → @electron/packager 生成 .app
 *       → macOS 下用 ditto 打成 zip
 *
 * 用法：npm run build:desktop
 * 产物：release/PDF Slicer-<version>-mac-<arch>.zip（macOS）
 *       release/PDF Slicer-<version>-win-<arch>.zip（Windows）
 *
 * Electron 二进制 zip 优先从 .cache/electron-zips/electron-v<ver>-<platform>-<arch>.zip 读取；
 * 不存在时用 curl 从 npmmirror 镜像下载（约 120 MB，避免 Node 直连 GitHub 失败）。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAGE = path.join(ROOT, '.build', 'desktop-app');
const RELEASE = path.join(ROOT, 'release');
const ZIP_DIR = path.join(ROOT, '.cache', 'electron-zips');

const pkg = JSON.parse(await fsp.readFile(path.join(ROOT, 'package.json'), 'utf8'));
const electronPkg = JSON.parse(
  await fsp.readFile(path.join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8'),
);
const electronVersion = electronPkg.version;
const platform = process.platform;
const arch = process.arch;
const platformTag = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'win' : 'linux';
const APP_NAME = 'PDF Slicer';
const electronZipName = `electron-v${electronVersion}-${platform}-${arch}.zip`;
const electronZipPath = path.join(ZIP_DIR, electronZipName);

async function dirSize(dir) {
  let total = 0;
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    total += entry.isDirectory() ? await dirSize(p) : (await fsp.stat(p)).size;
  }
  return total;
}

function formatMB(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// 0. Electron 二进制 zip（packager 用 electronZipDir 直接解压，不联网）
await fsp.mkdir(ZIP_DIR, { recursive: true });
if (!fs.existsSync(electronZipPath)) {
  const mirrorUrl = `https://npmmirror.com/mirrors/electron/${electronVersion}/${electronZipName}`;
  console.log(`未找到 ${path.relative(ROOT, electronZipPath)}，从镜像下载：${mirrorUrl}`);
  try {
    execFileSync('curl', ['-fL', '--retry', '2', '-o', electronZipPath, mirrorUrl], { stdio: 'inherit' });
  } catch {
    console.error(`\n下载失败。请手动下载并保存到：${electronZipPath}`);
    console.error(`下载地址：${mirrorUrl}`);
    process.exit(1);
  }
}

// 1. 构建混淆发布版 dist
console.log('① 构建混淆发布版…');
execFileSync(process.execPath, [path.join(ROOT, 'tools', 'build-dist.mjs')], { cwd: ROOT, stdio: 'inherit' });

// 2. 组装暂存目录（只放桌面运行必需的文件）
console.log('② 组装桌面应用文件…');
await fsp.rm(STAGE, { recursive: true, force: true });
await fsp.mkdir(path.join(STAGE, 'desktop'), { recursive: true });
await fsp.copyFile(path.join(ROOT, 'desktop', 'main.js'), path.join(STAGE, 'desktop', 'main.js'));
await fsp.copyFile(path.join(ROOT, 'server.js'), path.join(STAGE, 'server.js'));
await fsp.cp(path.join(ROOT, 'dist'), path.join(STAGE, 'dist'), { recursive: true });
await fsp.copyFile(path.join(ROOT, 'LICENSE'), path.join(STAGE, 'LICENSE.txt'));

const stagePkg = {
  name: 'pdf-slicer-desktop',
  productName: APP_NAME,
  version: pkg.version,
  description: 'PDF 页面截取器桌面版：在本地挑选页面合并 / 逐页 / 按书签拆分，支持左右对开切分',
  main: 'desktop/main.js',
  type: 'module',
  private: true,
  license: 'SEE LICENSE IN LICENSE',
  author: 'wangjun',
  copyright: 'Copyright (c) 2026 wangjun',
};
await fsp.writeFile(path.join(STAGE, 'package.json'), `${JSON.stringify(stagePkg, null, 2)}\n`, 'utf8');

// 3. 打包
console.log(`③ 打包 ${platform}-${arch}（Electron ${electronVersion}）…`);
await fsp.mkdir(RELEASE, { recursive: true });
await fsp.rm(path.join(RELEASE, `${APP_NAME}-${platform}-${arch}`), { recursive: true, force: true });
const appPaths = await packager({
  dir: STAGE,
  out: RELEASE,
  name: APP_NAME,
  appBundleId: 'com.rockwave.pdfslicer',
  appCategoryType: 'public.app-category.productivity',
  appVersion: pkg.version,
  buildVersion: pkg.version,
  platform,
  arch,
  electronVersion,
  electronZipDir: ZIP_DIR,
  asar: true,
  overwrite: true,
  prune: false,
  derefSymlinks: false,
  extendInfo: {
    NSHumanReadableCopyright: 'Copyright (c) 2026 wangjun · 非商业免费 / 商业需授权',
  },
});
const appPath = appPaths[0];

// 4. 压缩分发
const zipOut = path.join(RELEASE, `${APP_NAME}-${pkg.version}-${platformTag}-${arch}.zip`);
await fsp.rm(zipOut, { force: true });
if (platform === 'darwin') {
  execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, zipOut], { stdio: 'inherit' });
} else {
  execFileSync('zip', ['-rq', zipOut, path.basename(appPath)], { cwd: path.dirname(appPath), stdio: 'inherit' });
}

const appSize = await dirSize(appPath);
const zipSize = (await fsp.stat(zipOut)).size;
console.log(`✓ 桌面应用：${path.relative(ROOT, appPath)}（${formatMB(appSize)}）`);
console.log(`✓ 分发包：${path.relative(ROOT, zipOut)}（${formatMB(zipSize)}）`);
console.log('  提示：未做代码签名 / 公证，首次打开若被 macOS Gatekeeper 拦截，可右键 → 打开，或在「系统设置 → 隐私与安全性」里放行。');
