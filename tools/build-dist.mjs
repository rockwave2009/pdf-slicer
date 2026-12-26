#!/usr/bin/env node
/**
 * 构建混淆发布版：public/ → dist/
 *
 * - index.html、style.css、favicon.svg、vendor/ 等原样复制
 * - 第一方脚本 app.js / pro.js / range.js 用 esbuild 压缩 + 混淆标识符（不生成 sourcemap）
 * - 产物 dist/ 可直接用 `PDF_SLICER_PUBLIC_DIR=dist node server.js` 启动，或用于静态托管 / 桌面打包
 *
 * 用法：npm run build
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'public');
const OUT = path.join(ROOT, 'dist');
const MINIFY_FILES = new Set(['app.js', 'pro.js', 'range.js']);

async function dirSize(dir) {
  let total = 0;
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    total += entry.isDirectory() ? await dirSize(p) : (await fsp.stat(p)).size;
  }
  return total;
}

const pkg = JSON.parse(await fsp.readFile(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;

await fsp.rm(OUT, { recursive: true, force: true });
await fsp.mkdir(OUT, { recursive: true });

const sizes = [];
for (const entry of await fsp.readdir(SRC, { withFileTypes: true })) {
  const from = path.join(SRC, entry.name);
  const to = path.join(OUT, entry.name);
  if (entry.isDirectory()) {
    await fsp.cp(from, to, { recursive: true });
    continue;
  }
  if (MINIFY_FILES.has(entry.name)) {
    const code = await fsp.readFile(from, 'utf8');
    const result = await esbuild.transform(code, {
      loader: 'js',
      minify: true,
      target: ['es2020'],
      legalComments: 'none',
      charset: 'utf8',
      drop: ['debugger'],
    });
    const banner = `/*! pdf-slicer v${VERSION} | (c) 2026 wangjun | 非商业免费 / 商业需授权（见 LICENSE） */\n`;
    await fsp.writeFile(to, banner + result.code, 'utf8');
    sizes.push({ name: entry.name, before: Buffer.byteLength(code), after: Buffer.byteLength(result.code) });
    continue;
  }
  await fsp.copyFile(from, to);
}

// 许可证随发布产物一起分发（vendor/ 内的第三方许可证已原样复制）
await fsp.copyFile(path.join(ROOT, 'LICENSE'), path.join(OUT, 'LICENSE.txt'));

for (const item of sizes) {
  const saved = ((1 - item.after / item.before) * 100).toFixed(1);
  console.log(`  混淆 ${item.name}: ${(item.before / 1024).toFixed(1)} KB → ${(item.after / 1024).toFixed(1)} KB（-${saved}%）`);
}
const total = await dirSize(OUT);
console.log(`✓ 发布版已生成：${path.relative(ROOT, OUT)}（${(total / 1024 / 1024).toFixed(2)} MB，含 vendor 资源）`);
