#!/usr/bin/env node
/*
 * 端到端验证：
 *   - 用 Node 启动本地服务（随机空闲端口、不打开浏览器）
 *   - 用无头 Chrome + CDP 操作真实界面：载入 PDF、点选、输入范围、导出合并 PDF、拆分 ZIP
 *   - 用 pdf-lib / fflate 校验导出文件的页数、页面尺寸、压缩包内容
 *   - 截图保存到 .test/screenshots，下载文件保存到 .test/downloads
 *
 * 运行：npm run test:e2e   （需要本机装有 Google Chrome，Node 22+）
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

await import('../public/pro.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TEST_DIR = path.join(ROOT, '.test');
const FIXTURE_DIR = path.join(TEST_DIR, 'fixtures');
const DOWNLOAD_DIR = path.join(TEST_DIR, 'downloads');
const SHOT_DIR = path.join(TEST_DIR, 'screenshots');
const PROFILE_DIR = path.join(TEST_DIR, 'chrome-profile');

const require = createRequire(import.meta.url);
let PDFDocument;
let StandardFonts;
let rgb;
let degrees;
let fflate;
let PDFLib;

// public/vendor 下的 UMD 文件在 "type": "module" 包里会被 Node 当成 ESM，
// 复制成 .cjs 后再 require，确保测试用的是与浏览器完全相同的文件。
function loadVendorLibsForNode() {
  const cjsDir = path.join(TEST_DIR, 'vendor-cjs');
  fs.mkdirSync(cjsDir, { recursive: true });
  for (const file of ['pdf-lib.min.js', 'fflate.min.js']) {
    fs.copyFileSync(path.join(ROOT, 'public', 'vendor', file), path.join(cjsDir, `${file}.cjs`));
  }
  const pdfLib = require(path.join(cjsDir, 'pdf-lib.min.js.cjs'));
  PDFLib = pdfLib;
  ({ PDFDocument, StandardFonts, rgb, degrees } = pdfLib);
  fflate = require(path.join(cjsDir, 'fflate.min.js.cjs'));
  PALETTE = {
    coral: rgb(0.851, 0.282, 0.169),
    coralSoft: rgb(0.98, 0.9, 0.87),
    ink: rgb(0.125, 0.149, 0.176),
    body: rgb(0.42, 0.41, 0.38),
    cream: rgb(0.984, 0.969, 0.937),
    line: rgb(0.86, 0.83, 0.77),
    green: rgb(0.184, 0.42, 0.333),
    sand: rgb(0.85, 0.72, 0.52),
    white: rgb(1, 1, 1),
    splitRed: rgb(0.85, 0.22, 0.16),
    splitBlue: rgb(0.15, 0.32, 0.78),
    splitGray: rgb(0.55, 0.55, 0.55),
    splitGreen: rgb(0.16, 0.58, 0.32),
    splitOrange: rgb(0.88, 0.48, 0.1),
    splitMagenta: rgb(0.72, 0.2, 0.62),
    splitTeal: rgb(0.1, 0.52, 0.55),
    splitBlack: rgb(0.02, 0.02, 0.02),
  };
}

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const SAMPLE_PAGES = 10;
const SAMPLE_NAME = 'sample-report.pdf';
const SPLIT_SOURCE_NAME = 'split-source.pdf';
const BOOKMARK_SOURCE_NAME = 'bookmark-source.pdf';
const LANDSCAPE_SIZES = { 3: [842, 600], 7: [842, 620] }; // 0 起始页码

function samplePageSize(index) {
  if (LANDSCAPE_SIZES[index]) return LANDSCAPE_SIZES[index];
  return [595, 680 + index * 16];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* 生成测试用 PDF                                                      */
/* ------------------------------------------------------------------ */

let PALETTE = null;

const SECTION_TITLES = [
  'Annual Review',
  'Executive Summary',
  'Performance',
  'Regional Growth',
  'Operations',
  'Customer Insights',
  'Product Roadmap',
  'Financial Notes',
  'Risk & Outlook',
  'Appendix',
];

const SECTION_SUBTITLES = [
  'A demo document for the local PDF slicer',
  'Key numbers and highlights for the year',
  'How the core business performed',
  'Momentum across our four regions',
  'Doing more with less every quarter',
  'What our customers told us',
  'Where the product goes next',
  'A clear view of the balance sheet',
  'What could change the plan',
  'Tables, notes and reference data',
];

async function createSamplePdf(outPath) {
  const pdf = await PDFDocument.create();
  pdf.setTitle('Sample Report');
  pdf.setAuthor('PDF Slicer Test Suite');
  const helv = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const mono = await pdf.embedFont(StandardFonts.Courier);

  const bars = [0.42, 0.66, 0.5, 0.86, 0.6, 0.74];

  for (let i = 0; i < SAMPLE_PAGES; i += 1) {
    const [w, h] = samplePageSize(i);
    const page = pdf.addPage([w, h]);
    const landscape = w > h;
    const pageNo = String(i + 1).padStart(2, '0');

    // 第 1 页做成朱红封面
    if (i === 0) {
      page.drawRectangle({ x: 0, y: 0, width: w, height: h, color: PALETTE.coral });
      page.drawCircle({ x: w - 70, y: 90, size: 150, color: PALETTE.white, opacity: 0.08 });
      page.drawCircle({ x: w - 40, y: 20, size: 90, color: PALETTE.white, opacity: 0.1 });
      page.drawText('PDF SLICER  /  SAMPLE REPORT', { x: 46, y: h - 62, size: 9, font: mono, color: PALETTE.white });
      page.drawText('Annual', { x: 46, y: h - 178, size: 58, font: bold, color: PALETTE.white });
      page.drawText('Review', { x: 46, y: h - 242, size: 58, font: bold, color: PALETTE.white });
      page.drawRectangle({ x: 48, y: h - 274, width: 52, height: 4, color: PALETTE.white });
      page.drawText('A demo document for the local PDF slicer.', {
        x: 46, y: h - 306, size: 13, font: helv, color: PALETTE.white, opacity: 0.9,
      });
      page.drawText('2026 EDITION', { x: 46, y: 74, size: 10, font: mono, color: PALETTE.white });
      page.drawText(`01 / ${SAMPLE_PAGES}`, {
        x: w - 46 - mono.widthOfTextAtSize(`01 / ${SAMPLE_PAGES}`, 10), y: 74, size: 10, font: mono, color: PALETTE.white,
      });
      page.drawLine({ start: { x: 46, y: 58 }, end: { x: w - 46, y: 58 }, thickness: 0.8, color: PALETTE.white, opacity: 0.55 });
      continue;
    }

    page.drawRectangle({ x: 0, y: 0, width: w, height: h, color: PALETTE.cream });
    page.drawRectangle({ x: 0, y: h - 9, width: w, height: 9, color: PALETTE.coral });

    // 页眉
    page.drawText('PDF SLICER  /  SAMPLE REPORT', { x: 44, y: h - 40, size: 8.5, font: mono, color: PALETTE.body });
    page.drawText(`PAGE ${pageNo} / ${SAMPLE_PAGES}`, {
      x: w - 44 - mono.widthOfTextAtSize(`PAGE ${pageNo} / ${SAMPLE_PAGES}`, 8.5), y: h - 40, size: 8.5, font: mono, color: PALETTE.coral,
    });

    // 巨大的页码水印
    const wmSize = landscape ? 108 : 112;
    const wmWidth = bold.widthOfTextAtSize(pageNo, wmSize);
    page.drawText(pageNo, { x: w - 44 - wmWidth, y: h - (landscape ? 152 : 166), size: wmSize, font: bold, color: PALETTE.coral, opacity: 0.15 });

    // 标题
    page.drawText(SECTION_TITLES[i], { x: 44, y: h - 104, size: landscape ? 31 : 33, font: bold, color: PALETTE.ink });
    page.drawText(SECTION_SUBTITLES[i], { x: 44, y: h - 128, size: 11.5, font: helv, color: PALETTE.body });
    page.drawLine({ start: { x: 44, y: h - 146 }, end: { x: w - 44, y: h - 146 }, thickness: 0.8, color: PALETTE.line });

    // 正文：用粗细不一的灰色横条模拟段落
    const textX = 44;
    const textTop = h - 172;
    const textWidth = landscape ? w - 44 - 360 - 44 : w - 88;
    const rows = landscape ? 11 : 12;
    for (let r = 0; r < rows; r += 1) {
      const ratio = ((i * 7 + r * 13) % 9) / 16 + 0.52;
      const gap = r === 4 || r === 9 ? 16 : 0;
      const y = textTop - r * 17 - gap;
      page.drawRectangle({
        x: textX, y, width: textWidth * Math.min(1, ratio), height: 5, color: PALETTE.line, opacity: 0.95,
      });
    }

    // 柱状图
    const chartX = landscape ? w - 360 : 44;
    const chartY = 78;
    const chartH = landscape ? 150 : 132;
    page.drawLine({
      start: { x: chartX, y: chartY - 6 }, end: { x: chartX + 270, y: chartY - 6 }, thickness: 0.8, color: PALETTE.line,
    });
    const barColors = [PALETTE.coral, PALETTE.ink, PALETTE.green, PALETTE.sand, PALETTE.coral, PALETTE.green];
    for (let b = 0; b < bars.length; b += 1) {
      const barH = chartH * bars[b] * (0.82 + ((i + b) % 4) * 0.06);
      page.drawRectangle({
        x: chartX + b * 45, y: chartY, width: 27, height: Math.min(barH, chartH + 12), color: barColors[b],
        opacity: b % 2 === 0 ? 1 : 0.88,
      });
    }

    // 页脚
    page.drawLine({ start: { x: 44, y: 50 }, end: { x: w - 44, y: 50 }, thickness: 0.6, color: PALETTE.line });
    page.drawText('Generated for the PDF Slicer test suite', { x: 44, y: 34, size: 8, font: helv, color: PALETTE.body });
    page.drawText(`Page ${i + 1}`, {
      x: w - 44 - helv.widthOfTextAtSize(`Page ${i + 1}`, 8), y: 34, size: 8, font: helv, color: PALETTE.body,
    });
  }

  await fsp.writeFile(outPath, await pdf.save());
}

// 左右分割用的 3 页测试 PDF：
//   第 1 页：800×500，左灰底+红块、右灰底+蓝块，中间留 10% 白缝，中缝中心在 62.5%
//   第 2 页：原页面 500×800 并旋转 90°（视觉 800×500），下半绿色、上半橙色，视觉中缝 50%
//   第 3 页：MediaBox 600×400、CropBox [50,50,500,300]，裁切框外有黑条，框内左洋红、右青绿
async function createSplitSourcePdf(outPath) {
  const pdf = await PDFDocument.create();
  pdf.setTitle('Split Source');
  pdf.setAuthor('PDF Slicer Test Suite');

  // 第 1 页
  let page = pdf.addPage([800, 500]);
  page.drawRectangle({ x: 40, y: 40, width: 420, height: 420, color: PALETTE.splitGray });
  page.drawRectangle({ x: 540, y: 40, width: 220, height: 420, color: PALETTE.splitGray });
  page.drawRectangle({ x: 160, y: 180, width: 280, height: 140, color: PALETTE.splitRed });
  page.drawRectangle({ x: 600, y: 180, width: 140, height: 140, color: PALETTE.splitBlue });

  // 第 2 页：旋转 90°
  page = pdf.addPage([500, 800]);
  page.setRotation(degrees(90));
  page.drawRectangle({ x: 40, y: 60, width: 420, height: 280, color: PALETTE.splitGreen });
  page.drawRectangle({ x: 40, y: 460, width: 420, height: 280, color: PALETTE.splitOrange });

  // 第 3 页：CropBox 带偏移
  page = pdf.addPage([600, 400]);
  page.setCropBox(50, 50, 500, 300);
  page.drawRectangle({ x: 0, y: 0, width: 50, height: 400, color: PALETTE.splitBlack });
  page.drawRectangle({ x: 550, y: 0, width: 50, height: 400, color: PALETTE.splitBlack });
  page.drawRectangle({ x: 60, y: 60, width: 230, height: 280, color: PALETTE.splitMagenta });
  page.drawRectangle({ x: 310, y: 60, width: 230, height: 280, color: PALETTE.splitTeal });

  await fsp.writeFile(outPath, await pdf.save());
}

// 书签拆分用的 16 页测试 PDF：
//   第 1 页封面（无书签 → 前置页）；第 2-5 页第 1 章（含 1.1 同页书签、1.2、1.3 → 1.3.1 三级书签）；
//   第 6-7 页第 2 章（含 2.1）；第 8 页第 3 章；第 9-16 页第 4-11 章（每章 1 页）
//   一级书签 11 个 + 前置页 = 12 份（超过免费版 10 份）；二级 15 份；全部层级 16 份
const BOOKMARK_SOURCE_PAGES = 16;
const BOOKMARK_TREE = [
  {
    title: '第1章 函数与极限',
    pageIndex: 1,
    children: [
      { title: '1.1 函数', pageIndex: 1, children: [] },
      { title: '1.2 极限', pageIndex: 2, children: [] },
      {
        title: '1.3 连续',
        pageIndex: 3,
        children: [{ title: '1.3.1 闭区间定理', pageIndex: 4, children: [] }],
      },
    ],
  },
  {
    title: '第2章 导数/微分',
    pageIndex: 5,
    children: [{ title: '2.1 导数概念', pageIndex: 6, children: [] }],
  },
  { title: '第3章 微分中值定理', pageIndex: 7, children: [] },
  { title: '第4章 不定积分', pageIndex: 8, children: [] },
  { title: '第5章 定积分', pageIndex: 9, children: [] },
  { title: '第6章 微分方程', pageIndex: 10, children: [] },
  { title: '第7章 向量代数', pageIndex: 11, children: [] },
  { title: '第8章 空间解析几何', pageIndex: 12, children: [] },
  { title: '第9章 多元函数', pageIndex: 13, children: [] },
  { title: '第10章 重积分', pageIndex: 14, children: [] },
  { title: '第11章 无穷级数', pageIndex: 15, children: [] },
];

async function createBookmarkSourcePdf(outPath) {
  const pdf = await PDFDocument.create();
  pdf.setTitle('Bookmark Source');
  pdf.setAuthor('PDF Slicer Test Suite');
  const helv = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const mono = await pdf.embedFont(StandardFonts.Courier);

  for (let i = 0; i < BOOKMARK_SOURCE_PAGES; i += 1) {
    const [w, h] = [420, 560];
    const page = pdf.addPage([w, h]);
    const cover = i === 0;
    page.drawRectangle({ x: 0, y: 0, width: w, height: h, color: cover ? PALETTE.coral : PALETTE.cream });
    if (!cover) {
      page.drawRectangle({ x: 0, y: h - 12, width: w, height: 12, color: PALETTE.ink });
    }
    const pageLabel = String(i + 1).padStart(2, '0');
    page.drawText(cover ? 'COVER' : `PAGE ${pageLabel}`, {
      x: 36, y: h - 120, size: 48, font: bold, color: cover ? PALETTE.white : PALETTE.ink,
    });
    page.drawText(cover ? 'BOOKMARK SOURCE / PREFACE' : `BOOKMARK SOURCE / SECTION ${pageLabel}`, {
      x: 36, y: h - 150, size: 10, font: mono, color: cover ? PALETTE.white : PALETTE.body,
    });
    if (!cover) {
      for (let r = 0; r < 9; r += 1) {
        page.drawRectangle({
          x: 36,
          y: h - 190 - r * 22,
          width: (w - 72) * (0.55 + ((i * 3 + r * 7) % 5) * 0.09),
          height: 5,
          color: PALETTE.line,
        });
      }
    }
    page.drawText('PDF SLICER / BOOKMARK TEST', {
      x: 36, y: 28, size: 8, font: mono, color: cover ? PALETTE.white : PALETTE.body,
    });
    page.drawText(`Page ${i + 1} / ${BOOKMARK_SOURCE_PAGES}`, {
      x: w - 36 - helv.widthOfTextAtSize(`Page ${i + 1} / ${BOOKMARK_SOURCE_PAGES}`, 8),
      y: 28, size: 8, font: helv, color: cover ? PALETTE.white : PALETTE.body,
    });
  }

  const wrote = globalThis.PdfPro.writeOutline(pdf, BOOKMARK_TREE, PDFLib);
  assert.equal(wrote, true, '生成书签测试 PDF 时写入大纲失败');
  await fsp.writeFile(outPath, await pdf.save());
}

// 从 pdf-lib 读回大纲结构：标题、目标页（0 起始）、层级 children，以及根 /Count
function readPdfOutline(doc) {
  const { PDFName } = PDFLib;
  const outlines = doc.catalog.lookup(PDFName.of('Outlines'));
  if (!outlines) return null;
  const pageRefIndex = new Map(doc.getPages().map((page, index) => [page.ref.toString(), index]));
  const readItem = (dict) => {
    const title = dict.lookup(PDFName.of('Title')).decodeText();
    const dest = dict.lookup(PDFName.of('Dest'));
    const refKey = dest.get(0).toString();
    const pageIndex = pageRefIndex.has(refKey) ? pageRefIndex.get(refKey) : -1;
    const children = [];
    for (let cur = dict.lookup(PDFName.of('First')); cur; cur = cur.lookup(PDFName.of('Next'))) {
      children.push(readItem(cur));
    }
    return { title, pageIndex, children };
  };
  const items = [];
  for (let cur = outlines.lookup(PDFName.of('First')); cur; cur = cur.lookup(PDFName.of('Next'))) {
    items.push(readItem(cur));
  }
  return { count: outlines.lookup(PDFName.of('Count')).asNumber(), items };
}

// 用本机私钥为 E2E 签发一张 Pro 授权码；没有 .license-keys 时返回 null（跳过 Pro 解锁相关断言）
async function createProLicense(sub) {
  const keyPath = process.env.PDF_SLICER_LICENSE_KEY || path.join(ROOT, '.license-keys', 'private-key.jwk.json');
  if (!fs.existsSync(keyPath)) return null;
  const privateJwk = JSON.parse(await fsp.readFile(keyPath, 'utf8'));
  const key = await webcrypto.subtle.importKey('jwk', privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const payload = { v: 1, tier: 'pro', sub, issued: '2026-12-26' };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, bytes);
  return `PSPRO1.${Buffer.from(bytes).toString('base64url')}.${Buffer.from(signature).toString('base64url')}`;
}

const CHINESE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>中文报告</title><style>
@page { size: A4; margin: 0; }
html, body { margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.page { width: 210mm; height: 297mm; box-sizing: border-box; padding: 26mm 22mm; page-break-after: always; position: relative; overflow: hidden; background: #fbf7ef; font-family: "Songti SC", "PingFang SC", serif; color: #20262d; }
.page:last-child { page-break-after: auto; }
.bar { position: absolute; top: 0; left: 0; right: 0; height: 10mm; background: #d9482b; }
.kicker { font-family: "PingFang SC", sans-serif; font-size: 10pt; letter-spacing: .2em; color: #b4371f; margin: 0 0 8mm; }
h1 { font-size: 34pt; margin: 0 0 4mm; font-weight: 700; line-height: 1.3; }
h2 { font-size: 16pt; margin: 9mm 0 3mm; font-weight: 700; }
p { font-size: 12pt; line-height: 1.9; margin: 0 0 4mm; color: #3d4248; }
.lead { font-size: 13pt; color: #555; }
.num { position: absolute; right: 18mm; bottom: 16mm; font-size: 72pt; color: #e9b7a7; font-weight: 700; font-family: Georgia, serif; }
.box { margin-top: 8mm; padding: 6mm; border-left: 3px solid #d9482b; background: #fff; border-radius: 0 6px 6px 0; }
ul { margin: 0; padding-left: 6mm; font-size: 12pt; line-height: 2; }
</style></head><body>
<div class="page"><div class="bar"></div><p class="kicker">本地工具 · 中文排版测试</p><h1>把需要的页面，<br>干净利落地截取出来。</h1><p class="lead">这是一份用来验证中文 PDF 预览与截取效果的三页文档。文字应当清晰，版式应当保持不变。</p><h2>一、为什么要截取页面</h2><p>报告往往很长，而真正需要分享的只有其中几页。把关键页面单独提取出来，可以让文件更小、重点更明确，也方便通过邮件或聊天工具发送。</p><div class="box"><ul><li>保留原始文字与矢量内容，不重新排版</li><li>按页码挑选，支持连续区间</li><li>所有处理都在本机浏览器内完成</li></ul></div><span class="num">01</span></div>
<div class="page"><div class="bar"></div><p class="kicker">使用说明 · 第二章</p><h1>先点选，再导出。</h1><p>在缩略图网格里点击页面即可选中或取消；按住 Shift 再点一次，可以一次选中连续的一段。也可以直接在左侧输入页码，例如 1-3, 5, 8-12。</p><h2>合并还是一个一个拆开</h2><p>合并模式会把选中的页面按原来的先后顺序放进同一份新 PDF；逐页拆分模式会为每一页生成一个独立文件，再打包成 ZIP 压缩包。</p><h2>关于隐私</h2><p>本工具没有上传接口，PDF 的解析、预览和导出全部在浏览器本地完成。关闭页面后，内存中的文件也会被释放。</p><span class="num">02</span></div>
<div class="page"><div class="bar"></div><p class="kicker">附录 · 常见问题</p><h1>几个小提示</h1><h2>页码范围怎么写</h2><p>用逗号分隔多个页码或区间，例如 1-3, 5, 8-12。写 3- 表示从第 3 页一直到末尾，写 -5 表示从第 1 页到第 5 页。中文逗号、全角数字也能识别。</p><h2>哪些 PDF 不适合处理</h2><p>受密码保护或加密的 PDF 暂时无法截取，请先解除保护。含有复杂表单、数字签名、书签或附件的 PDF，导出后这些附加内容可能不会保留，但页面内容本身会原样复制。</p><h2>页面会变模糊吗</h2><p>不会。合并导出不会把页面重新渲染成图片，文字、矢量图形和嵌入字体都会保留下来。</p><span class="num">03</span></div>
</body></html>`;

async function createChinesePdf(chromePath, htmlPath, pdfPath, profileDir) {
  await fsp.writeFile(htmlPath, CHINESE_HTML, 'utf8');
  await fsp.rm(profileDir, { recursive: true, force: true });
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-pdf-header-footer',
    `--user-data-dir=${profileDir}`,
    `--print-to-pdf=${pdfPath}`,
    `file://${htmlPath}`,
  ];
  try {
    execFileSync(chromePath, args, { stdio: 'ignore', timeout: 45000 });
  } catch (err) {
    throw new Error(`用 Chrome 打印中文测试 PDF 失败：${err.message}`);
  }
  await fsp.rm(profileDir, { recursive: true, force: true });
  const stat = await fsp.stat(pdfPath);
  assert.ok(stat.size > 10000, '中文测试 PDF 生成失败（文件过小）');
}

/* ------------------------------------------------------------------ */
/* 极简 CDP 客户端                                                     */
/* ------------------------------------------------------------------ */

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接 Chrome 调试端口超时')), 10000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      this.ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('无法连接 Chrome 调试端口'));
      }, { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      } catch {
        return;
      }
      if (msg.id) {
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        this.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) pending.reject(new Error(`${pending.method}: ${msg.error.message}`));
        else pending.resolve(msg.result || {});
        return;
      }
      const handlers = this.listeners.get(msg.method);
      if (handlers) handlers.forEach((handler) => handler(msg.params || {}));
    });
    this.ws.addEventListener('close', () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Chrome 调试连接已关闭'));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, timeout = 30000) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用超时：${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(handler);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------------ */
/* 辅助函数                                                            */
/* ------------------------------------------------------------------ */

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

async function waitFor(label, fn, timeout = 20000, interval = 60) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}${lastError ? `（${lastError.message}）` : ''}`);
}

async function waitForHealth(baseUrl, server, getLogs) {
  const started = Date.now();
  while (Date.now() - started < 10000) {
    if (server.exitCode !== null) throw new Error(`本地服务提前退出：\n${getLogs().join('')}`);
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return await res.json();
    } catch {
      /* keep waiting */
    }
    await sleep(100);
  }
  throw new Error(`本地服务没有就绪：\n${getLogs().join('')}`);
}

async function stopChild(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      resolve();
    }, 2500);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill(signal);
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function readDownloaded(dir, filename, timeout = 20000) {
  const target = path.join(dir, filename);
  await waitFor(`下载文件 ${filename}`, async () => {
    if (fs.existsSync(`${target}.crdownload`)) return false;
    try {
      const stat = await fsp.stat(target);
      return stat.isFile() && stat.size > 0;
    } catch {
      return false;
    }
  }, timeout, 80);
  return fsp.readFile(target);
}

async function clearDownloads(dir) {
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

let chromeProc = null;
let serverProc = null;
let cdp = null;
let chromeLogs = '';
let serverLogs = '';

async function main() {
  await fsp.rm(TEST_DIR, { recursive: true, force: true });
  await fsp.mkdir(FIXTURE_DIR, { recursive: true });
  await fsp.mkdir(DOWNLOAD_DIR, { recursive: true });
  await fsp.mkdir(SHOT_DIR, { recursive: true });
  loadVendorLibsForNode();

  const samplePath = path.join(FIXTURE_DIR, SAMPLE_NAME);
  const splitSourcePath = path.join(FIXTURE_DIR, SPLIT_SOURCE_NAME);
  const bookmarkPath = path.join(FIXTURE_DIR, BOOKMARK_SOURCE_NAME);
  const invalidPath = path.join(FIXTURE_DIR, 'not-a-pdf.pdf');
  await createSamplePdf(samplePath);
  await createSplitSourcePdf(splitSourcePath);
  await createBookmarkSourcePdf(bookmarkPath);
  await fsp.writeFile(invalidPath, 'This file is intentionally not a PDF.\n', 'utf8');
  console.log('✓ 生成 10 页测试 PDF、3 页左右分割测试 PDF 与 16 页多级书签测试 PDF');

  const chromePath = findChrome();
  assert.ok(chromePath, '没有找到 Chrome / Chromium，请设置环境变量 CHROME_PATH');
  console.log(`  Chrome：${chromePath}`);

  const chinesePath = path.join(FIXTURE_DIR, '中文报告.pdf');
  await createChinesePdf(
    chromePath,
    path.join(FIXTURE_DIR, 'chinese-source.html'),
    chinesePath,
    path.join(TEST_DIR, 'print-profile'),
  );
  console.log('✓ 生成 3 页中文测试 PDF（Chrome 打印）');

  // ---------- 启动本地服务 ----------
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverOut = [];
  serverProc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, NO_OPEN: '1', PDF_SLICER_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (chunk) => serverOut.push(String(chunk)));
  serverProc.stderr.on('data', (chunk) => serverOut.push(String(chunk)));
  serverLogs = () => serverOut.join('');
  const health = await waitForHealth(baseUrl, serverProc, serverLogs);
  assert.equal(health.ok, true);
  assert.equal(health.name, 'PDF 页面截取器');
  console.log(`✓ 本地服务已启动：${baseUrl}`);

  // ---------- 静态服务与安全边界 ----------
  const indexRes = await fetch(`${baseUrl}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get('content-type') || '', /text\/html/);
  assert.match(indexRes.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.match(indexRes.headers.get('x-content-type-options') || '', /nosniff/);
  assert.match(await indexRes.text(), /PDF 页面截取器/);

  const jsRes = await fetch(`${baseUrl}/vendor/pdf.min.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') || '', /javascript/);
  assert.equal((await fetch(`${baseUrl}/vendor/pdf.worker.min.js`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/vendor/cmaps/UniGB-UCS2-H.bcmap`)).status, 200);
  for (const traversal of ['/%2e%2e/package.json', '/..%2fserver.js', '/%2e%2e%2fpackage.json', '/vendor/%2e%2e/%2e%2e/server.js']) {
    const res = await fetch(`${baseUrl}${traversal}`);
    assert.ok([403, 404].includes(res.status), `${traversal} 应被拒绝，实际 ${res.status}`);
    const body = await res.text();
    assert.ok(!body.includes('"scripts"') && !body.includes('createServer'), `${traversal} 泄露了 public 目录之外的文件`);
  }
  assert.equal((await fetch(`${baseUrl}/does-not-exist`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/health`, { method: 'POST' })).status, 405);
  console.log('✓ 静态资源、安全响应头与路径越界防护正常');

  // ---------- 启动无头 Chrome ----------
  const debugPort = await getFreePort();
  const chromeArgs = [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--hide-scrollbars',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--force-device-scale-factor=1',
    '--window-size=1440,1000',
    'about:blank',
  ];
  chromeProc = spawn(chromePath, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
  chromeProc.stderr.on('data', (chunk) => {
    chromeLogs += String(chunk);
  });

  let target = null;
  try {
    target = await waitFor('Chrome 调试目标', async () => {
      if (chromeProc.exitCode !== null) throw new Error(`Chrome 提前退出：\n${chromeLogs.slice(-2000)}`);
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const list = await res.json();
      return list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl) || null;
    }, 15000, 150);
  } catch (err) {
    throw new Error(`${err.message}\nChrome 日志：\n${chromeLogs.slice(-2000)}`);
  }

  cdp = new CDP(target.webSocketDebuggerUrl);
  await cdp.connect();

  const consoleErrors = [];
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('DOM.enable');
  cdp.on('Runtime.exceptionThrown', (params) => {
    const text = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || '未知异常';
    consoleErrors.push(`exception: ${text}`);
  });
  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params.type === 'error') {
      consoleErrors.push(`console.error: ${params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
    }
  });
  cdp.on('Log.entryAdded', (params) => {
    if (params.entry?.level === 'error') consoleErrors.push(`log: ${params.entry.text} (${params.entry.url || ''})`);
  });

  async function evaluate(expression) {
    const result = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`页面脚本出错：${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
    }
    return result.result ? result.result.value : undefined;
  }

  async function screenshot(name) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const file = path.join(SHOT_DIR, name);
    await fsp.writeFile(file, Buffer.from(shot.data, 'base64'));
    return file;
  }

  async function setFileInput(filePath) {
    const doc = await cdp.send('DOM.getDocument', { depth: 1 });
    const found = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-input' });
    assert.ok(found.nodeId, '找不到 #file-input');
    await cdp.send('DOM.setFileInputFiles', { nodeId: found.nodeId, files: [filePath] });
  }

  async function setViewport(width, height, { mobile = false, scale = 1 } = {}) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: scale, mobile,
    });
  }

  async function applyRange(text) {
    await evaluate(`(() => {
      const input = document.getElementById('range-input');
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('apply-range-btn').click();
    })()`);
  }

  async function selectionSummary() {
    return evaluate(`(() => ({
      count: document.getElementById('selected-count').textContent,
      ranges: document.getElementById('selected-ranges').textContent,
      rangeValue: document.getElementById('range-input').value,
      selectedIndexes: [...document.querySelectorAll('.page-card.is-selected')].map((el) => Number(el.dataset.index)),
      pressedCount: document.querySelectorAll('.page-card[aria-pressed="true"]').length,
      exportDisabled: document.getElementById('export-btn').disabled,
      errorText: document.getElementById('range-error').hidden ? '' : document.getElementById('range-error').textContent,
      invalid: document.getElementById('range-input').getAttribute('aria-invalid') === 'true',
    }))()`);
  }

  async function waitForExportDone() {
    await waitFor('导出结束、遮罩关闭', async () => {
      return evaluate(`document.getElementById('busy-overlay').hidden && !document.getElementById('export-btn').classList.contains('is-busy')`);
    }, 30000, 80);
  }

  // ---------- 打开页面 ----------
  await setViewport(1440, 1000);
  try {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOAD_DIR, eventsEnabled: true });
  } catch {
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOAD_DIR });
  }

  await cdp.send('Page.navigate', { url: `${baseUrl}/` });
  await waitFor('欢迎页加载', async () => {
    return evaluate(`document.readyState === 'complete' && !!document.querySelector('.hero-card') && document.getElementById('export-btn').disabled`);
  }, 15000);

  const heroState = await evaluate(`(() => ({
    title: document.title,
    heroTitle: document.querySelector('.hero-copy h1').innerText.replace(/\\s+/g, ' ').trim(),
    steps: document.querySelectorAll('.step-card').length,
    visiblePage: !document.getElementById('empty-view').hidden && document.getElementById('workspace').hidden,
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    heroHeight: Math.round(document.querySelector('.hero-card').getBoundingClientRect().height),
  }))()`);
  assert.match(heroState.title, /PDF 页面截取器/);
  assert.match(heroState.heroTitle, /截取/);
  assert.equal(heroState.steps, 3);
  assert.equal(heroState.visiblePage, true);
  assert.ok(heroState.overflow <= 0, `桌面欢迎页横向溢出 ${heroState.overflow}px`);
  await screenshot('01-empty-desktop.png');
  console.log('✓ 欢迎页渲染正常，已截图 01-empty-desktop.png');

  // ---------- 载入示例 PDF ----------
  await setFileInput(samplePath);
  await waitFor('工作区出现', async () => {
    return evaluate(`!document.getElementById('workspace').hidden && document.querySelectorAll('.page-card').length === ${SAMPLE_PAGES}`);
  }, 20000);
  await waitFor('10 张缩略图渲染完成', async () => {
    return evaluate(`document.querySelectorAll('.page-paper.is-rendered').length === ${SAMPLE_PAGES}`);
  }, 30000, 100);

  const loaded = await evaluate(`(() => {
    const canvases = [...document.querySelectorAll('.page-canvas')];
    let inked = 0;
    for (const canvas of canvases) {
      const ctx = canvas.getContext('2d');
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let colored = 0;
      for (let i = 0; i < data.length; i += 4 * 97) {
        if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) colored += 1;
      }
      if (colored > 20) inked += 1;
    }
    const firstCanvas = canvases[0];
    return {
      file: document.getElementById('file-name').textContent,
      meta: document.getElementById('file-meta').textContent,
      docTitle: document.title,
      selected: document.getElementById('selected-count').textContent,
      total: document.getElementById('total-count').textContent,
      rangeValue: document.getElementById('range-input').value,
      canvasCount: canvases.length,
      canvasSizes: canvases.map((c) => [c.width, c.height]),
      inked,
      firstCanvasWidth: firstCanvas ? firstCanvas.width : 0,
      errorCards: document.querySelectorAll('.page-paper.is-error').length,
      exportDisabled: document.getElementById('export-btn').disabled,
      filename: document.getElementById('filename-input').value,
      ext: document.getElementById('filename-ext').textContent,
      exportLabel: document.getElementById('export-btn-label').textContent,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      sidebarScrollable: document.querySelector('.sidebar').scrollHeight > document.querySelector('.sidebar').clientHeight,
    };
  })()`);

  assert.equal(loaded.file, SAMPLE_NAME);
  assert.match(loaded.meta, /^10 页 · \d+(\.\d+)? (KB|MB)$/);
  assert.match(loaded.docTitle, /sample-report\.pdf/);
  assert.equal(loaded.selected, '10');
  assert.equal(loaded.total, '10');
  assert.equal(loaded.rangeValue, '1-10');
  assert.equal(loaded.canvasCount, 10);
  assert.equal(loaded.inked, 10, '有缩略图是空白的');
  assert.equal(loaded.errorCards, 0);
  assert.equal(loaded.exportDisabled, false);
  assert.equal(loaded.filename, 'sample-report_已截取');
  assert.equal(loaded.ext, '.pdf');
  assert.equal(loaded.exportLabel, '导出新 PDF');
  assert.ok(loaded.firstCanvasWidth >= 380 && loaded.firstCanvasWidth <= 440, `缩略图宽度异常：${loaded.firstCanvasWidth}`);
  assert.ok(loaded.overflow <= 0, `桌面工作区横向溢出 ${loaded.overflow}px`);
  assert.ok(loaded.canvasSizes.every(([w, h]) => w > 100 && h > 100));
  await screenshot('02-workspace-desktop.png');
  console.log('✓ PDF 载入成功：10 页默认全选、10 张缩略图均有内容、无渲染错误');

  // ---------- 点选 / Shift 连选 ----------
  const clickCard = async (index, shiftKey = false) => {
    await evaluate(`(() => {
      const card = document.querySelector('.page-card[data-index="${index}"]');
      card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: ${shiftKey} }));
    })()`);
  };

  await clickCard(1);
  let sel = await selectionSummary();
  assert.equal(sel.count, '9');
  assert.equal(sel.rangeValue, '1, 3-10');
  assert.equal(sel.errorText, '');
  assert.ok(!sel.selectedIndexes.includes(1));
  assert.equal(sel.pressedCount, 9);

  // 再点 page 2（此时未选）设为锚点，再 Shift 点 page 5：应选中 2-5（含 5）
  await clickCard(1);
  sel = await selectionSummary();
  assert.equal(sel.count, '10');
  await clickCard(1); // 取消 page 2，锚点 = 1（未选）
  await clickCard(4, true); // 锚点 1 未选 → 取消 2-5（即索引 1..4）
  sel = await selectionSummary();
  assert.equal(sel.count, '6');
  assert.deepEqual(sel.selectedIndexes, [0, 5, 6, 7, 8, 9]);
  assert.equal(sel.rangeValue, '1, 6-10');

  // 回到全选；Shift 点已选锚点应连选一段
  await evaluate(`document.querySelector('[data-action="all"]').click()`);
  await clickCard(2); // 取消 page 3，锚点=2（未选）
  await clickCard(5, true); // 取消 page 3-6
  sel = await selectionSummary();
  assert.deepEqual(sel.selectedIndexes, [0, 1, 6, 7, 8, 9]);
  assert.equal(sel.rangeValue, '1-2, 7-10');
  await evaluate(`document.querySelector('[data-action="all"]').click()`);
  await clickCard(3); // 取消 page 4，锚点=3
  await clickCard(6, true); // 锚点未选 → 取消 4-7
  sel = await selectionSummary();
  assert.deepEqual(sel.selectedIndexes, [0, 1, 2, 7, 8, 9]);

  await evaluate(`document.querySelector('[data-action="none"]').click()`);
  sel = await selectionSummary();
  assert.equal(sel.count, '0');
  assert.equal(sel.ranges, '尚未选择页面');
  assert.equal(sel.rangeValue, '');
  assert.equal(sel.exportDisabled, true);

  // ---------- 只看已选（空选时显示空状态） ----------
  await evaluate(`document.getElementById('only-selected').click()`);
  let onlyState = await evaluate(`(() => ({
    gridHidden: document.getElementById('pages-grid').hidden,
    emptyHidden: document.getElementById('only-selected-empty').hidden,
    hasClass: document.getElementById('pages-grid').classList.contains('only-selected'),
  }))()`);
  assert.deepEqual(onlyState, { gridHidden: true, emptyHidden: false, hasClass: true });

  // 通过输入范围选 5 页，同时从空状态恢复网格
  await applyRange('1-3, 5, 8');
  sel = await selectionSummary();
  assert.equal(sel.count, '5');
  assert.equal(sel.ranges, '第 1-3, 5, 8 页');
  assert.equal(sel.rangeValue, '1-3, 5, 8');
  assert.deepEqual(sel.selectedIndexes, [0, 1, 2, 4, 7]);
  assert.equal(sel.exportDisabled, false);
  onlyState = await evaluate(`(() => ({
    gridHidden: document.getElementById('pages-grid').hidden,
    emptyHidden: document.getElementById('only-selected-empty').hidden,
    visibleCards: [...document.querySelectorAll('.page-card')].filter((el) => el.offsetParent !== null).length,
  }))()`);
  assert.deepEqual(onlyState, { gridHidden: false, emptyHidden: true, visibleCards: 5 });
  await sleep(380); // 等缩略图淡入动画结束再截图
  await screenshot('03-workspace-selected.png');
  console.log('✓ 点选、Shift 连选、全选/清空、只看已选、按范围选择均正常，已截图 03-workspace-selected.png');

  // 输入非法范围
  await applyRange('8-12');
  sel = await selectionSummary();
  assert.match(sel.errorText, /第 12 页超出范围（这份 PDF 共 10 页）/);
  assert.equal(sel.invalid, true);
  assert.equal(sel.count, '5');
  assert.deepEqual(sel.selectedIndexes, [0, 1, 2, 4, 7]);

  // 继续输入会清掉错误状态
  await evaluate(`(() => {
    const input = document.getElementById('range-input');
    input.value = '1-3, 5, 8';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const cleared = await evaluate(`(() => ({
    hidden: document.getElementById('range-error').hidden,
    invalid: document.getElementById('range-input').getAttribute('aria-invalid') === 'true',
  }))()`);
  assert.deepEqual(cleared, { hidden: true, invalid: false });

  // 回车应用开放区间，再恢复目标选区
  await evaluate(`(() => {
    const input = document.getElementById('range-input');
    input.value = '3-';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  sel = await selectionSummary();
  assert.equal(sel.count, '8');
  assert.equal(sel.rangeValue, '3-10');
  assert.deepEqual(sel.selectedIndexes, [2, 3, 4, 5, 6, 7, 8, 9]);

  // 关闭「只看已选」，打开后测试反选
  await applyRange('1-3, 5, 8');
  await evaluate(`document.querySelector('[data-action="invert"]').click()`);
  sel = await selectionSummary();
  assert.equal(sel.count, '5');
  assert.equal(sel.rangeValue, '4, 6-7, 9-10');
  assert.deepEqual(sel.selectedIndexes, [3, 5, 6, 8, 9]);
  await evaluate(`document.getElementById('only-selected').click()`); // 关闭过滤
  await applyRange('1-3, 5, 8');
  sel = await selectionSummary();
  assert.deepEqual(sel.selectedIndexes, [0, 1, 2, 4, 7]);
  const filterOff = await evaluate(`(() => ({ checked: document.getElementById('only-selected').checked, cls: document.getElementById('pages-grid').classList.contains('only-selected'), hidden: document.getElementById('pages-grid').hidden }))()`);
  assert.deepEqual(filterOff, { checked: false, cls: false, hidden: false });
  console.log('✓ 非法范围提示、回车应用、开放区间、反选均正常');

  // ---------- 导出合并 PDF ----------
  await clearDownloads(DOWNLOAD_DIR);
  await evaluate(`document.getElementById('export-btn').click()`);
  await waitForExportDone();
  const mergedBytes = await readDownloaded(DOWNLOAD_DIR, 'sample-report_已截取.pdf');
  const mergedDoc = await PDFDocument.load(mergedBytes);
  const expectedMerged = [0, 1, 2, 4, 7].map(samplePageSize);
  assert.equal(mergedDoc.getPageCount(), 5);
  assert.deepEqual(mergedDoc.getPages().map((p) => p.getSize()), expectedMerged.map(([w, h]) => ({ width: w, height: h })));
  assert.equal(mergedDoc.getTitle(), 'sample-report_已截取');
  assert.match(mergedDoc.getProducer() || '', /pdf-lib/);
  const mergedToast = await evaluate(`(() => {
    const toast = document.querySelector('.toast.is-success');
    return toast ? { text: toast.querySelector('.toast-message').textContent, action: toast.querySelector('.toast-action')?.textContent || '' } : null;
  })()`);
  assert.ok(mergedToast, '导出后没有成功提示');
  assert.match(mergedToast.text, /已导出 5 页（\d+(\.\d+)? (KB|MB)）/);
  assert.equal(mergedToast.action, '再次下载');
  await sleep(350); // 等提示条和按钮的过渡动画结束再截图
  await screenshot('04-export-merged.png');
  console.log(`✓ 导出合并 PDF 校验通过：5 页，页面顺序与尺寸正确（${mergedBytes.length} 字节），已截图 04-export-merged.png`);

  // ---------- 切换为逐页拆分成 ZIP ----------
  await evaluate(`document.querySelector('input[name="export-mode"][value="split"]').click()`);
  const splitUi = await evaluate(`(() => ({
    ext: document.getElementById('filename-ext').textContent,
    filename: document.getElementById('filename-input').value,
    label: document.getElementById('export-btn-label').textContent,
    hint: document.getElementById('export-hint').textContent,
    checked: document.querySelector('input[name="export-mode"]:checked').value,
  }))()`);
  assert.equal(splitUi.checked, 'split');
  assert.equal(splitUi.ext, '.zip');
  assert.equal(splitUi.filename, 'sample-report_分页');
  assert.equal(splitUi.label, '打包导出 ZIP');
  assert.match(splitUi.hint, /ZIP/);
  await screenshot('05-workspace-split.png');

  await clearDownloads(DOWNLOAD_DIR);
  await evaluate(`document.getElementById('export-btn').click()`);
  await waitForExportDone();
  const zipBytes = await readDownloaded(DOWNLOAD_DIR, 'sample-report_分页.zip');
  const zipPath = path.join(DOWNLOAD_DIR, 'sample-report_分页.zip');
  const unzipTest = execFileSync('unzip', ['-t', zipPath], { encoding: 'utf8' });
  assert.match(unzipTest, /No errors detected/);
  const unzipped = fflate.unzipSync(new Uint8Array(zipBytes));
  const expectedZipNames = ['01', '02', '03', '05', '08'].map((n) => `sample-report_第${n}页.pdf`);
  assert.deepEqual(Object.keys(unzipped).sort(), [...expectedZipNames].sort());
  const expectedSplitIdx = [0, 1, 2, 4, 7];
  for (let k = 0; k < expectedZipNames.length; k += 1) {
    const name = expectedZipNames[k];
    const single = await PDFDocument.load(unzipped[name]);
    assert.equal(single.getPageCount(), 1, `${name} 应该只有 1 页`);
    assert.deepEqual(single.getPage(0).getSize(), { width: expectedMerged[k][0], height: expectedMerged[k][1] }, `${name} 页面尺寸不对`);
  }
  const splitToast = await evaluate(`[...document.querySelectorAll('.toast.is-success:not(.is-leaving) .toast-message')].pop()?.textContent || ''`);
  assert.match(splitToast, /5 个 PDF 已打包成 ZIP（\d+(\.\d+)? (KB|MB)）/);
  console.log(`✓ 逐页拆分 ZIP 校验通过：5 个独立 PDF，文件名与页面尺寸正确，unzip -t 无错误（${zipBytes.length} 字节）`);

  // ---------- 自定义文件名 + 切换模式时保留用户输入 ----------
  await evaluate(`(() => {
    const input = document.getElementById('filename-input');
    input.value = '季度报告/最终版.pdf';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate(`document.querySelector('input[name="export-mode"][value="merge"]').click()`);
  let customUi = await evaluate(`(() => ({
    filename: document.getElementById('filename-input').value,
    ext: document.getElementById('filename-ext').textContent,
    label: document.getElementById('export-btn-label').textContent,
  }))()`);
  assert.deepEqual(customUi, { filename: '季度报告/最终版.pdf', ext: '.pdf', label: '导出新 PDF' });

  await clearDownloads(DOWNLOAD_DIR);
  await evaluate(`document.getElementById('export-btn').click()`);
  await waitForExportDone();
  const customBytes = await readDownloaded(DOWNLOAD_DIR, '季度报告_最终版.pdf');
  const customDoc = await PDFDocument.load(customBytes);
  assert.equal(customDoc.getPageCount(), 5);
  assert.equal(customDoc.getTitle(), '季度报告_最终版');
  console.log('✓ 自定义中文文件名清理正常，导出为 季度报告_最终版.pdf');

  // 空文件名应回退到默认名称
  await evaluate(`(() => {
    const input = document.getElementById('filename-input');
    input.value = '   ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await clearDownloads(DOWNLOAD_DIR);
  await evaluate(`document.getElementById('export-btn').click()`);
  await waitForExportDone();
  const fallbackBytes = await readDownloaded(DOWNLOAD_DIR, 'PDF截取结果.pdf');
  assert.equal((await PDFDocument.load(fallbackBytes)).getPageCount(), 5);

  // 恢复一个正常文件名，留给移动端截图
  await evaluate(`(() => {
    const input = document.getElementById('filename-input');
    input.value = 'sample-report_已截取';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  console.log('✓ 空文件名回退为 PDF截取结果.pdf');

  // ---------- 坏文件不应破坏当前文档 ----------
  await setFileInput(invalidPath);
  await waitFor('坏文件错误提示', async () => {
    return evaluate(`!!document.querySelector('.toast.is-error')`);
  }, 15000, 80);
  await waitFor('坏文件遮罩关闭', async () => {
    return evaluate(`document.getElementById('busy-overlay').hidden`);
  }, 15000, 80);
  const afterBad = await evaluate(`(() => ({
    toast: document.querySelector('.toast.is-error .toast-message')?.textContent || '',
    workspaceHidden: document.getElementById('workspace').hidden,
    cards: document.querySelectorAll('.page-card').length,
    selected: document.getElementById('selected-count').textContent,
    rendered: document.querySelectorAll('.page-paper.is-rendered').length,
    emptyHidden: document.getElementById('empty-view').hidden,
  }))()`);
  assert.match(afterBad.toast, /无法打开：文件不是有效的 PDF/);
  assert.equal(afterBad.workspaceHidden, false);
  assert.equal(afterBad.emptyHidden, true);
  assert.equal(afterBad.cards, 10);
  assert.equal(afterBad.selected, '5');
  assert.equal(afterBad.rendered, 10);
  console.log('✓ 载入损坏文件时给出友好提示，原有文档、选区和缩略图保持不变');

  // ---------- 移动端布局 ----------
  await setViewport(390, 844, { mobile: true, scale: 2 });
  await sleep(250);
  const mobileLoaded = await evaluate(`(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    sidebarPos: getComputedStyle(document.querySelector('.sidebar')).position,
    cols: getComputedStyle(document.querySelector('.pages-grid')).gridTemplateColumns.split(' ').length,
    headerHeight: Math.round(document.querySelector('.site-header').getBoundingClientRect().height),
    heroHidden: document.getElementById('empty-view').hidden,
  }))()`);
  assert.ok(mobileLoaded.overflow <= 1, `移动端工作区横向溢出 ${mobileLoaded.overflow}px`);
  assert.equal(mobileLoaded.sidebarPos, 'static');
  await evaluate('window.scrollTo(0, 0)');
  await sleep(120);
  await screenshot('06-workspace-mobile.png');

  // 重新载入看移动端欢迎页
  await cdp.send('Page.reload', { ignoreCache: true });
  await waitFor('移动端欢迎页', async () => {
    return evaluate(`document.readyState === 'complete' && !!document.querySelector('.hero-card') && !document.getElementById('empty-view').hidden`);
  }, 15000);
  const mobileEmpty = await evaluate(`(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    heroWidth: Math.round(document.querySelector('.hero-card').getBoundingClientRect().width),
    dropHeight: Math.round(document.querySelector('.hero-drop').getBoundingClientRect().height),
  }))()`);
  assert.ok(mobileEmpty.overflow <= 1, `移动端欢迎页横向溢出 ${mobileEmpty.overflow}px`);
  await screenshot('07-empty-mobile.png');
  console.log('✓ 390px 移动端：欢迎页与工作区均无横向溢出，已截图 06/07');

  // 重新载入示例（顺便验证刷新后能再次载入）
  await setFileInput(samplePath);
  await waitFor('移动端再次载入 PDF', async () => {
    return evaluate(`!document.getElementById('workspace').hidden && document.querySelectorAll('.page-card').length === ${SAMPLE_PAGES} && document.querySelectorAll('.page-paper.is-rendered').length >= 4`);
  }, 30000, 100);
  if (mobileLoaded.cols < 1) throw new Error('移动端网格列数异常');
  await evaluate('window.scrollTo(0, 0)');
  await sleep(150);
  await screenshot('08-workspace-mobile-loaded.png');

  // ---------- 中文 PDF：预览 → 截取 → 再打开导出的文件 ----------
  await setViewport(1440, 1000);
  await sleep(150);
  await setFileInput(chinesePath);
  await waitFor('中文 PDF 载入并渲染', async () => {
    return evaluate(`document.getElementById('file-name').textContent === '中文报告.pdf' && document.querySelectorAll('.page-card').length === 3 && document.querySelectorAll('.page-paper.is-rendered').length === 3`);
  }, 30000, 100);
  const cjkPreview = await evaluate(`(() => {
    let inked = 0;
    for (const canvas of document.querySelectorAll('.page-canvas')) {
      const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      let coral = 0;
      let dark = 0;
      for (let i = 0; i < data.length; i += 4 * 41) {
        if (data[i] > 180 && data[i + 1] < 130 && data[i + 2] < 110) coral += 1;
        if (data[i] < 90 && data[i + 1] < 90 && data[i + 2] < 95) dark += 1;
      }
      if (coral > 15 && dark > 10) inked += 1;
    }
    return { inked, meta: document.getElementById('file-meta').textContent, range: document.getElementById('range-input').value };
  })()`);
  assert.equal(cjkPreview.inked, 3, '中文 PDF 有缩略图没有渲染出文字/色块');
  assert.match(cjkPreview.meta, /^3 页 · /);
  assert.equal(cjkPreview.range, '1-3');
  await sleep(300);
  await screenshot('09-workspace-chinese.png');

  await applyRange('1, 3');
  await evaluate(`(() => {
    const input = document.getElementById('filename-input');
    input.value = '中文报告_已截取';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await clearDownloads(DOWNLOAD_DIR);
  await evaluate(`document.getElementById('export-btn').click()`);
  await waitForExportDone();
  const cjkOutBytes = await readDownloaded(DOWNLOAD_DIR, '中文报告_已截取.pdf');
  const cjkOutDoc = await PDFDocument.load(cjkOutBytes);
  assert.equal(cjkOutDoc.getPageCount(), 2);
  assert.equal(cjkOutDoc.getTitle(), '中文报告_已截取');
  assert.deepEqual(cjkOutDoc.getPages().map((p) => Math.round(p.getSize().width)), [595, 595]);
  console.log('✓ 中文 PDF 预览正常，选取第 1、3 页导出后页数、标题与尺寸正确，已截图 09-workspace-chinese.png');

  // 把刚导出的中文 PDF 再喂回工具，确认字体与版式在导出后仍然可预览、可再次截取
  await setFileInput(path.join(DOWNLOAD_DIR, '中文报告_已截取.pdf'));
  await waitFor('重新打开导出的中文 PDF', async () => {
    return evaluate(`document.getElementById('file-name').textContent === '中文报告_已截取.pdf' && document.querySelectorAll('.page-card').length === 2 && document.querySelectorAll('.page-paper.is-rendered').length === 2`);
  }, 30000, 100);
  const reopened = await evaluate(`(() => {
    let inked = 0;
    for (const canvas of document.querySelectorAll('.page-canvas')) {
      const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      let nonWhite = 0;
      for (let i = 0; i < data.length; i += 4 * 41) {
        if (data[i] < 235 || data[i + 1] < 230 || data[i + 2] < 220) nonWhite += 1;
      }
      if (nonWhite > 80) inked += 1;
    }
    return {
      inked,
      meta: document.getElementById('file-meta').textContent,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      filename: document.getElementById('filename-input').value,
    };
  })()`);
  assert.equal(reopened.inked, 2, '导出的中文 PDF 重新打开后预览异常');
  assert.match(reopened.meta, /^2 页 · /);
  assert.ok(reopened.overflow <= 0);
  assert.equal(reopened.filename, '中文报告_已截取', '再次截取已导出的文件时，默认名称不应重复叠加后缀');
  await sleep(300);
  await screenshot('10-reopened-chinese-export.png');
  console.log('✓ 导出的中文 PDF 可重新载入预览，字体内容保留，已截图 10-reopened-chinese-export.png');

  // ---------- 可选：加密 PDF 提示（手动验证用，设置 E2E_ENCRYPTED_PDF=<文件路径> 启用） ----------
  if (process.env.E2E_ENCRYPTED_PDF) {
    await setFileInput(path.resolve(process.env.E2E_ENCRYPTED_PDF));
    await waitFor('加密 PDF 的友好提示', async () => {
      return evaluate(`(() => {
        const toast = [...document.querySelectorAll('.toast.is-error:not(.is-leaving) .toast-message')].pop();
        return document.getElementById('busy-overlay').hidden && !!toast && /密码保护/.test(toast.textContent);
      })()`);
    }, 20000, 100);
    const afterEncrypted = await evaluate(`(() => ({
      file: document.getElementById('file-name').textContent,
      cards: document.querySelectorAll('.page-card').length,
      rendered: document.querySelectorAll('.page-paper.is-rendered').length,
      workspaceHidden: document.getElementById('workspace').hidden,
    }))()`);
    assert.equal(afterEncrypted.file, '中文报告_已截取.pdf');
    assert.equal(afterEncrypted.cards, 2);
    assert.equal(afterEncrypted.rendered, 2);
    assert.equal(afterEncrypted.workspaceHidden, false);
    console.log('✓ 受密码保护的 PDF 给出明确提示，当前文档保持不变');
  }

  // ---------- 左右分割：自动识别中缝、合并导出、像素校验 ----------
  await setViewport(1440, 1000);
  await sleep(150);

  const readSplitCards = () => evaluate(`(() => [...document.querySelectorAll('.page-card')].map((card) => {
    const paper = card.querySelector('.page-paper');
    const overlay = paper.querySelector('.split-overlay');
    const info = card.querySelector('.page-split-info');
    const canvas = paper.querySelector('.page-canvas');
    const overlayBox = overlay.getBoundingClientRect();
    const paperBox = paper.getBoundingClientRect();
    return {
      index: Number(card.dataset.index),
      ratio: Number(card.dataset.splitRatio),
      source: card.dataset.splitSource,
      info: info.textContent,
      infoHidden: info.hidden,
      overlayDisplay: getComputedStyle(overlay).display,
      overlayHidden: overlay.hidden,
      overlayRect: { x: overlayBox.x, y: overlayBox.y, width: overlayBox.width, height: overlayBox.height },
      paperRect: { x: paperBox.x, y: paperBox.y, width: paperBox.width, height: paperBox.height },
      // 画布与分割线都定位在 .page-paper 的 padding box 里（不含 1px 边框）
      paperContent: (() => {
        const left = paperBox.x + paper.clientLeft;
        const top = paperBox.y + paper.clientTop;
        return { x: left, y: top, width: paper.clientWidth, height: paper.clientHeight };
      })(),
      splitValue: overlay.style.getPropertyValue('--split'),
    };
  }))()`);

  const measureSplitColors = () => evaluate(`(() => [...document.querySelectorAll('.page-canvas')].map((canvas) => {
    const w = canvas.width;
    const h = canvas.height;
    const data = canvas.getContext('2d').getImageData(0, 0, w, h).data;
    const counts = { red: 0, blue: 0, green: 0, orange: 0, magenta: 0, teal: 0, black: 0 };
    for (let y = 0; y < h; y += 2) {
      for (let x = 0; x < w; x += 2) {
        const i = (y * w + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        if (r > 150 && g < 110 && b < 110) counts.red += 1;
        else if (b > 140 && r < 100 && g < 140) counts.blue += 1;
        else if (g > 110 && r < 100 && b < 130) counts.green += 1;
        else if (r > 170 && g > 80 && g < 170 && b < 90) counts.orange += 1;
        else if (r > 130 && b > 110 && g < 110) counts.magenta += 1;
        else if (b > 100 && g > 90 && r < 90) counts.teal += 1;
        else if (r < 35 && g < 35 && b < 35) counts.black += 1;
      }
    }
    return { ...counts, width: w, height: h };
  }))()`);

  const setSplitSlider = async (value) => {
    await evaluate(`(() => {
      const slider = document.getElementById('split-slider');
      slider.value = ${JSON.stringify(String(value))};
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  };

  const approx = (actual, expected, eps, label) => {
    assert.ok(Math.abs(actual - expected) <= eps, `${label}：期望 ${expected} ± ${eps}，实际 ${actual}`);
  };

  async function loadSplitSource(label) {
    await setFileInput(splitSourcePath);
    await waitFor(label, async () => {
      return evaluate(`document.getElementById('file-name').textContent === ${JSON.stringify(SPLIT_SOURCE_NAME)}
        && document.querySelectorAll('.page-card').length === 3
        && document.querySelectorAll('.page-paper.is-rendered').length === 3
        && document.getElementById('split-toggle').checked === false`);
    }, 30000, 100);
  }

  await loadSplitSource('载入左右分割测试 PDF');
  let splitCards = await readSplitCards();
  assert.equal(splitCards.length, 3);
  assert.ok(splitCards.every((c) => c.source === 'auto'), '初始分割线应为自动识别');
  approx(splitCards[0].ratio, 0.625, 0.02, '第 1 页自动中缝');
  approx(splitCards[1].ratio, 0.5, 0.035, '第 2 页（旋转 90°）自动中缝');
  approx(splitCards[2].ratio, 0.5, 0.035, '第 3 页（CropBox）自动中缝');
  const splitOffUi = await evaluate(`(() => ({
    checked: document.getElementById('split-toggle').checked,
    controlsHidden: document.getElementById('split-controls').hidden,
    gridSplitting: document.getElementById('pages-grid').classList.contains('is-splitting'),
    overlayDisplays: [...document.querySelectorAll('.split-overlay')].map((el) => getComputedStyle(el).display),
    infoHidden: [...document.querySelectorAll('.page-split-info')].map((el) => el.hidden),
    label: document.getElementById('export-btn-label').textContent,
    filename: document.getElementById('filename-input').value,
    ext: document.getElementById('filename-ext').textContent,
  }))()`);
  assert.deepEqual(splitOffUi, {
    checked: false,
    controlsHidden: true,
    gridSplitting: false,
    overlayDisplays: ['none', 'none', 'none'],
    infoHidden: [true, true, true],
    label: '导出新 PDF',
    filename: 'split-source_已截取',
    ext: '.pdf',
  });
  console.log('✓ 左右分割默认关闭；缩略图渲染时已自动识别 3 页中缝（含旋转页、CropBox 页）');

  // 开启左右分割
  await evaluate(`document.getElementById('split-toggle').click()`);
  await sleep(220);
  splitCards = await readSplitCards();
  const splitOnUi = await evaluate(`(() => ({
    checked: document.getElementById('split-toggle').checked,
    controlsHidden: document.getElementById('split-controls').hidden,
    boxOn: document.getElementById('split-box').classList.contains('is-on'),
    gridSplitting: document.getElementById('pages-grid').classList.contains('is-splitting'),
    label: document.getElementById('export-btn-label').textContent,
    filename: document.getElementById('filename-input').value,
    ext: document.getElementById('filename-ext').textContent,
    hint: document.getElementById('export-hint').textContent,
    sliderText: document.getElementById('split-slider-value').textContent,
    sliderValue: document.getElementById('split-slider').value,
  }))()`);
  assert.equal(splitOnUi.checked, true);
  assert.equal(splitOnUi.controlsHidden, false);
  assert.equal(splitOnUi.boxOn, true);
  assert.equal(splitOnUi.gridSplitting, true);
  assert.equal(splitOnUi.label, '导出 6 页 PDF');
  assert.equal(splitOnUi.filename, 'split-source_左右分割');
  assert.equal(splitOnUi.ext, '.pdf');
  assert.match(splitOnUi.hint, /左、右两页/);
  assert.equal(splitOnUi.sliderText, '各页不同');
  assert.equal(splitOnUi.sliderValue, '54', '三页自动中缝的平均值应显示为 54%');
  for (const card of splitCards) {
    assert.equal(card.overlayDisplay, 'block');
    assert.equal(card.overlayHidden, false);
    assert.equal(card.infoHidden, false);
    assert.match(card.info, /^左 \d+% · 右 \d+%$/);
    // 三页都是横向页面，放进 3:4 的卡片后上下留白，分割线覆盖区域应只占实际页面高度
    approx(card.overlayRect.x, card.paperContent.x, 0.8, `第 ${card.index + 1} 页分割线区域左边`);
    approx(card.overlayRect.width, card.paperContent.width, 0.8, `第 ${card.index + 1} 页分割线区域宽度`);
    assert.ok(card.overlayRect.height < card.paperContent.height - 10, `第 ${card.index + 1} 页分割线区域应避开上下留白`);
    assert.ok(card.overlayRect.height > card.paperContent.height * 0.4, `第 ${card.index + 1} 页分割线区域高度应接近实际页面高度`);
    approx(card.overlayRect.y + card.overlayRect.height / 2, card.paperContent.y + card.paperContent.height / 2, 0.8, '分割线区域应垂直居中');
    assert.equal(Number(card.splitValue), Number((card.ratio * 100).toFixed(2)), 'CSS 变量应与分割比例一致');
  }
  await sleep(180);
  await screenshot('11-split-mode.png');
  console.log('✓ 开启左右分割：3 页自动中缝显示在缩略图上，导出按钮、文件名与提示同步更新，已截图 11-split-mode.png');

  // 合并导出（自动中缝）
  await clearDownloads(DOWNLOAD_DIR);
  await evaluate(`document.getElementById('export-btn').click()`);
  await waitForExportDone();
  const autoRatios = splitCards.map((c) => c.ratio);
  const splitMergedName = 'split-source_左右分割.pdf';
  const splitMergedBytes = await readDownloaded(DOWNLOAD_DIR, splitMergedName);
  const splitMergedDoc = await PDFDocument.load(splitMergedBytes);
  assert.equal(splitMergedDoc.getPageCount(), 6, '3 页左右对切后应有 6 页');
  assert.equal(splitMergedDoc.getTitle(), 'split-source_左右分割');
  for (let i = 0; i < 6; i += 1) {
    const orig = Math.floor(i / 2);
    const isLeft = i % 2 === 0;
    const page = splitMergedDoc.getPage(i);
    const size = page.getSize();
    const rotation = page.getRotation().angle;
    if (orig === 0) {
      approx(size.width, isLeft ? 800 * autoRatios[0] : 800 * (1 - autoRatios[0]), 0.6, `合并第 ${i + 1} 页宽度`);
      approx(size.height, 500, 0.01, `合并第 ${i + 1} 页高度`);
      assert.equal(rotation, 0);
    } else if (orig === 1) {
      approx(size.width, 500, 0.01, `旋转页第 ${i + 1} 页宽度`);
      approx(size.height, isLeft ? 800 * autoRatios[1] : 800 * (1 - autoRatios[1]), 0.6, `旋转页第 ${i + 1} 页高度`);
      assert.equal(rotation, 90, '旋转页切出的半页应保留 90° 旋转，显示方向才是正的');
    } else {
      approx(size.width, isLeft ? 500 * autoRatios[2] : 500 * (1 - autoRatios[2]), 0.6, `裁切页第 ${i + 1} 页宽度`);
      approx(size.height, 300, 0.01, `裁切页第 ${i + 1} 页高度`);
      assert.equal(rotation, 0);
    }
  }
  const splitMergedToast = await evaluate(`[...document.querySelectorAll('.toast.is-success:not(.is-leaving) .toast-message')].pop()?.textContent || ''`);
  assert.match(splitMergedToast, /已导出 6 页（3 页左右对切，\d+(\.\d+)? (KB|MB)）/);
  console.log(`✓ 左右分割合并导出：${splitMergedName} 共 6 页，尺寸/旋转与各页自动中缝一致（${splitMergedBytes.length} 字节）`);

  // 把刚导出的 6 页文件重新载入工具，按颜色核对每一半的内容确实来自正确的一侧
  await setFileInput(path.join(DOWNLOAD_DIR, splitMergedName));
  await waitFor('重新打开左右分割导出文件', async () => {
    return evaluate(`document.getElementById('file-name').textContent === ${JSON.stringify(splitMergedName)}
      && document.querySelectorAll('.page-card').length === 6
      && document.querySelectorAll('.page-paper.is-rendered').length === 6`);
  }, 30000, 100);
  const autoColors = await measureSplitColors();
  assert.equal(autoColors.length, 6);
  assert.ok(autoColors[0].red > 40 && autoColors[0].blue === 0, '第 1 页左半应只有红块，没有蓝块');
  assert.ok(autoColors[1].blue > 40 && autoColors[1].red === 0, '第 1 页右半应只有蓝块，没有红块');
  assert.ok(autoColors[2].green > 30 && autoColors[2].orange === 0, '第 2 页左半应显示绿色（原页面下半边，旋转后方向正确）');
  assert.ok(autoColors[3].orange > 20 && autoColors[3].green === 0, '第 2 页右半应显示橙色（原页面上半边）');
  assert.ok(autoColors[4].magenta > 30 && autoColors[4].teal === 0, '第 3 页左半应为洋红');
  assert.ok(autoColors[5].teal > 30 && autoColors[5].magenta === 0, '第 3 页右半应为青绿');
  assert.equal(autoColors[4].black + autoColors[5].black, 0, 'CropBox 外的黑色区域不应出现在切出的页面里');
  const reopenedSplitName = await evaluate(`document.getElementById('filename-input').value`);
  assert.equal(reopenedSplitName, 'split-source_已截取', '再次处理左右分割导出的文件时，不应重复叠加自动后缀');
  console.log('✓ 像素级校验通过：6 个半页左右内容不串页；旋转页方向正确；CropBox 外内容被裁掉；自动后缀不重复叠加');

  // 手动微调 1：选中页统一滑杆 → 30%，并导出验证实际切割位置
  await loadSplitSource('重新载入分割测试 PDF（手动滑杆）');
  await applyRange('1');
  await evaluate(`document.getElementById('split-toggle').click()`);
  await sleep(150);
  await setSplitSlider(30);
  let manualUi = await evaluate(`(() => {
    const card = document.querySelector('.page-card[data-index="0"]');
    const other = document.querySelector('.page-card[data-index="1"]');
    return {
      ratio: Number(card.dataset.splitRatio),
      source: card.dataset.splitSource,
      info: card.querySelector('.page-split-info').textContent,
      otherRatio: Number(other.dataset.splitRatio),
      otherSource: other.dataset.splitSource,
      sliderValue: document.getElementById('split-slider').value,
      sliderText: document.getElementById('split-slider-value').textContent,
      label: document.getElementById('export-btn-label').textContent,
      selected: document.getElementById('selected-count').textContent,
      filename: document.getElementById('filename-input').value,
    };
  })()`);
  assert.equal(manualUi.ratio, 0.3);
  assert.equal(manualUi.source, 'manual');
  assert.equal(manualUi.info, '手动 · 左 30% · 右 70%');
  assert.equal(manualUi.otherSource, 'auto', '只调整选中的第 1 页，不应改动其他页');
  approx(manualUi.otherRatio, autoRatios[1], 0.035, '未选中的第 2 页保持自动中缝');
  assert.deepEqual(
    { sliderValue: manualUi.sliderValue, sliderText: manualUi.sliderText, label: manualUi.label, selected: manualUi.selected, filename: manualUi.filename },
    { sliderValue: '30', sliderText: '30%', label: '导出 2 页 PDF', selected: '1', filename: 'split-source_左右分割' },
  );

  await clearDownloads(DOWNLOAD_DIR);
  await evaluate(`document.getElementById('export-btn').click()`);
  await waitForExportDone();
  const manualBytes = await readDownloaded(DOWNLOAD_DIR, splitMergedName);
  const manualDoc = await PDFDocument.load(manualBytes);
  assert.equal(manualDoc.getPageCount(), 2);
  assert.deepEqual(manualDoc.getPage(0).getSize(), { width: 240, height: 500 }, '30% 分割时左页宽应为 800×30%=240');
  assert.deepEqual(manualDoc.getPage(1).getSize(), { width: 560, height: 500 }, '30% 分割时右页宽应为 800×70%=560');

  await setFileInput(path.join(DOWNLOAD_DIR, splitMergedName));
  await waitFor('重新打开 30% 手动分割导出文件', async () => {
    return evaluate(`document.querySelectorAll('.page-card').length === 2 && document.querySelectorAll('.page-paper.is-rendered').length === 2 && document.getElementById('busy-overlay').hidden`);
  }, 30000, 100);
  const manualColors = await measureSplitColors();
  assert.ok(manualColors[0].red > 40 && manualColors[0].blue === 0, '30% 左页应包含红块');
  assert.ok(manualColors[1].red > 40 && manualColors[1].blue > 40, '30% 右页应包含红块的一部分和蓝块（证明切割线确实在 30%）');
  console.log('✓ 选中页滑杆调整到 30%：仅选中页变为手动，合并导出 2 页宽度为 240/560，像素校验确认切在 30% 处');

  // 手动微调 2：在缩略图上真实拖动分割线到 40%，双击恢复自动；再测试重置与自动识别按钮
  await loadSplitSource('重新载入分割测试 PDF（拖动分割线）');
  await applyRange('1');
  await evaluate(`document.getElementById('split-toggle').click()`);
  await sleep(150);
  splitCards = await readSplitCards();
  const dragInfo = await evaluate(`(() => {
    const card = document.querySelector('.page-card[data-index="0"]');
    const box = card.querySelector('.split-overlay').getBoundingClientRect();
    return { x: box.x, y: box.y, width: box.width, height: box.height, ratio: Number(card.dataset.splitRatio) };
  })()`);
  const dragY = Math.round(dragInfo.y + dragInfo.height * 0.45);
  const dragStartX = Math.round(dragInfo.x + dragInfo.width * dragInfo.ratio);
  const dragTargetX = Math.round(dragInfo.x + dragInfo.width * 0.4);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragStartX, y: dragY, button: 'none', buttons: 0 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dragStartX, y: dragY, button: 'left', buttons: 1, clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round((dragStartX + dragTargetX) / 2), y: dragY, button: 'left', buttons: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragTargetX, y: dragY, button: 'left', buttons: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dragTargetX, y: dragY, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(140);
  const dragged = await evaluate(`(() => {
    const card = document.querySelector('.page-card[data-index="0"]');
    return {
      ratio: Number(card.dataset.splitRatio),
      source: card.dataset.splitSource,
      info: card.querySelector('.page-split-info').textContent,
      selected: document.getElementById('selected-count').textContent,
      range: document.getElementById('range-input').value,
      sliderText: document.getElementById('split-slider-value').textContent,
      dragging: card.querySelector('.page-paper').classList.contains('is-split-dragging'),
    };
  })()`);
  approx(dragged.ratio, 0.4, 0.008, '拖动后的分割比例');
  assert.equal(dragged.source, 'manual');
  assert.match(dragged.info, /^手动 · 左 (39|40)% · 右 (60|61)%$/);
  assert.equal(dragged.selected, '1', '拖动分割线不应改变页面选中状态');
  assert.equal(dragged.range, '1');
  assert.match(dragged.sliderText, /^(39|40)%$/);
  assert.equal(dragged.dragging, false, '松开鼠标后应清理拖动状态');
  await sleep(180);
  await screenshot('12-split-manual.png');

  // 双击分割线恢复自动
  await evaluate(`document.querySelector('.page-card[data-index="0"] .split-line').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))`);
  await sleep(120);
  const resetAuto = await evaluate(`(() => {
    const card = document.querySelector('.page-card[data-index="0"]');
    return {
      ratio: Number(card.dataset.splitRatio),
      source: card.dataset.splitSource,
      info: card.querySelector('.page-split-info').textContent,
      sliderText: document.getElementById('split-slider-value').textContent,
      label: document.getElementById('export-btn-label').textContent,
    };
  })()`);
  approx(resetAuto.ratio, autoRatios[0], 0.02, '双击后恢复自动中缝');
  assert.equal(resetAuto.source, 'auto');
  assert.match(resetAuto.info, /^左 \d+% · 右 \d+%$/);
  assert.match(resetAuto.sliderText, /^(62|63)%$/);
  assert.equal(resetAuto.label, '导出 2 页 PDF');
  console.log('✓ 缩略图拖动分割线 → 手动 40%，不改变选区；双击分割线恢复自动中缝，已截图 12-split-manual.png');

  // 全部重置为 50% / 自动识别中缝
  await evaluate(`document.getElementById('split-center-btn').click()`);
  await sleep(120);
  let afterCenter = await readSplitCards();
  assert.ok(afterCenter.every((c) => Math.abs(c.ratio - 0.5) < 1e-6 && c.source === 'auto'), '全部重置后每页都应是 50%');
  assert.ok(afterCenter.every((c) => c.info === '左 50% · 右 50%'));
  let centerUi = await evaluate(`(() => ({ sliderText: document.getElementById('split-slider-value').textContent, sliderValue: document.getElementById('split-slider').value }))()`);
  assert.deepEqual(centerUi, { sliderText: '50%', sliderValue: '50' });

  await setSplitSlider(35); // 先加一个手动覆盖，确认自动识别会清掉它
  await evaluate(`document.getElementById('split-auto-btn').click()`);
  await waitFor('自动重新识别中缝完成', async () => {
    return evaluate(`document.getElementById('busy-overlay').hidden
      && document.getElementById('split-auto-btn').disabled === false
      && Number(document.querySelector('.page-card[data-index="0"]').dataset.splitRatio) > 0.6`);
  }, 30000, 100);
  splitCards = await readSplitCards();
  approx(splitCards[0].ratio, autoRatios[0], 0.02, '重新识别后第 1 页中缝');
  approx(splitCards[1].ratio, autoRatios[1], 0.035, '重新识别后第 2 页中缝');
  approx(splitCards[2].ratio, autoRatios[2], 0.035, '重新识别后第 3 页中缝');
  assert.ok(splitCards.every((c) => c.source === 'auto' && /^左 \d+% · 右 \d+%$/.test(c.info)));
  console.log('✓ 「全部重置为 50%」与「自动识别中缝」均正常，且自动识别会清除手动覆盖');

  // ---------- 左右分割 + ZIP：逐半页独立 PDF ----------
  await applyRange('1-2');
  await evaluate(`document.querySelector('input[name="export-mode"][value="split"]').click()`);
  const splitZipUi = await evaluate(`(() => ({
    filename: document.getElementById('filename-input').value,
    ext: document.getElementById('filename-ext').textContent,
    label: document.getElementById('export-btn-label').textContent,
    hint: document.getElementById('export-hint').textContent,
  }))()`);
  assert.deepEqual(splitZipUi, {
    filename: 'split-source_左右分页',
    ext: '.zip',
    label: '打包导出 ZIP',
    hint: '每页的左、右两半各生成一个独立 PDF，再打包成一个 ZIP 压缩包。',
  });

  await clearDownloads(DOWNLOAD_DIR);
  await evaluate(`document.getElementById('export-btn').click()`);
  await waitForExportDone();
  const splitZipName = 'split-source_左右分页.zip';
  const splitZipPath = path.join(DOWNLOAD_DIR, splitZipName);
  const splitZipBytes = await readDownloaded(DOWNLOAD_DIR, splitZipName);
  assert.match(execFileSync('unzip', ['-t', splitZipPath], { encoding: 'utf8' }), /No errors detected/);
  const splitUnzipped = fflate.unzipSync(new Uint8Array(splitZipBytes));
  const expectedSplitZipNames = [
    'split-source_第01页_左.pdf',
    'split-source_第01页_右.pdf',
    'split-source_第02页_左.pdf',
    'split-source_第02页_右.pdf',
  ];
  assert.deepEqual(Object.keys(splitUnzipped).sort(), [...expectedSplitZipNames].sort());
  const zipRatio0 = splitCards[0].ratio;
  const zipRatio1 = splitCards[1].ratio;
  for (const [k, name] of expectedSplitZipNames.entries()) {
    const single = await PDFDocument.load(splitUnzipped[name]);
    assert.equal(single.getPageCount(), 1, `${name} 应该只有 1 页`);
    const page = single.getPage(0);
    const size = page.getSize();
    const rotation = page.getRotation().angle;
    const isLeft = k % 2 === 0;
    const orig = Math.floor(k / 2);
    if (orig === 0) {
      approx(size.width, isLeft ? 800 * zipRatio0 : 800 * (1 - zipRatio0), 0.6, `${name} 宽度`);
      approx(size.height, 500, 0.01, `${name} 高度`);
      assert.equal(rotation, 0);
    } else {
      approx(size.width, 500, 0.01, `${name} 宽度`);
      approx(size.height, isLeft ? 800 * zipRatio1 : 800 * (1 - zipRatio1), 0.6, `${name} 高度`);
      assert.equal(rotation, 90);
    }
    const expectedHalf = isLeft ? '左' : '右';
    assert.equal(single.getTitle(), `split-source_左右分页 · 第 ${orig + 1} 页 · ${expectedHalf}`, `${name} 标题不对`);
  }
  const splitZipToast = await evaluate(`[...document.querySelectorAll('.toast.is-success:not(.is-leaving) .toast-message')].pop()?.textContent || ''`);
  assert.match(splitZipToast, /4 个 PDF 已打包成 ZIP（\d+(\.\d+)? (KB|MB)）/);
  console.log(`✓ 左右分割 + ZIP：每个半页一个 PDF，文件名 <原名>_第NN页_左/右.pdf，尺寸、旋转、标题正确，unzip -t 无错误（${splitZipBytes.length} 字节）`);

  // ---------- 关闭左右分割：恢复原有行为 ----------
  await evaluate(`document.getElementById('split-toggle').click()`);
  await sleep(140);
  const splitBackOff = await evaluate(`(() => ({
    checked: document.getElementById('split-toggle').checked,
    controlsHidden: document.getElementById('split-controls').hidden,
    boxOn: document.getElementById('split-box').classList.contains('is-on'),
    gridSplitting: document.getElementById('pages-grid').classList.contains('is-splitting'),
    overlayDisplays: [...document.querySelectorAll('.split-overlay')].map((el) => getComputedStyle(el).display),
    infoHidden: [...document.querySelectorAll('.page-split-info')].map((el) => el.hidden),
    filename: document.getElementById('filename-input').value,
    label: document.getElementById('export-btn-label').textContent,
    hint: document.getElementById('export-hint').textContent,
  }))()`);
  assert.deepEqual(splitBackOff, {
    checked: false,
    controlsHidden: true,
    boxOn: false,
    gridSplitting: false,
    overlayDisplays: ['none', 'none', 'none'],
    infoHidden: [true, true, true],
    filename: 'split-source_分页',
    label: '打包导出 ZIP',
    hint: '每页生成一个独立 PDF，再打包成一个 ZIP 压缩包。',
  });

  await clearDownloads(DOWNLOAD_DIR);
  await evaluate(`document.getElementById('export-btn').click()`);
  await waitForExportDone();
  const plainZipName = 'split-source_分页.zip';
  const plainZipBytes = await readDownloaded(DOWNLOAD_DIR, plainZipName);
  const plainUnzipped = fflate.unzipSync(new Uint8Array(plainZipBytes));
  assert.deepEqual(Object.keys(plainUnzipped).sort(), ['split-source_第01页.pdf', 'split-source_第02页.pdf']);
  const plainFirst = await PDFDocument.load(plainUnzipped['split-source_第01页.pdf']);
  const plainSecond = await PDFDocument.load(plainUnzipped['split-source_第02页.pdf']);
  assert.deepEqual(plainFirst.getPage(0).getSize(), { width: 800, height: 500 });
  assert.deepEqual(plainSecond.getPage(0).getSize(), { width: 500, height: 800 });
  assert.equal(plainSecond.getPage(0).getRotation().angle, 90);
  console.log('✓ 关闭左右分割后：缩略图分割线与控件隐藏，默认文件名/提示恢复，ZIP 导出回到原来的整页文件');
  await sleep(250);

  // ---------- 按书签拆分（Pro 功能）----------
  await setViewport(1440, 1000);
  await clearDownloads(DOWNLOAD_DIR);

  // 当前载入的 split-source.pdf 没有目录书签：书签模式应给出说明并禁用导出
  await evaluate(`document.querySelector('input[name="export-mode"][value="bookmark"]').click()`);
  await waitFor('无目录书签时的说明', async () => {
    return evaluate(`!document.getElementById('bookmark-box').hidden
      && document.getElementById('bookmark-state').textContent.includes('没有目录书签')
      && document.getElementById('bookmark-controls').hidden
      && document.getElementById('export-btn').disabled
      && document.getElementById('filename-input').value === 'split-source_按书签拆分'`);
  }, 10000, 80);
  console.log('✓ 没有目录书签的 PDF 切到书签模式：给出说明并禁用导出');

  await setFileInput(bookmarkPath);
  await waitFor('载入书签测试 PDF', async () => {
    return evaluate(`document.getElementById('file-name').textContent === ${JSON.stringify(BOOKMARK_SOURCE_NAME)}
      && document.querySelectorAll('.page-card').length === ${BOOKMARK_SOURCE_PAGES}
      && document.getElementById('busy-overlay').hidden`);
  }, 30000, 120);
  await evaluate(`document.querySelector('input[name="export-mode"][value="bookmark"]').click()`);
  await waitFor('书签拆分面板出现', async () => {
    return evaluate(`!document.getElementById('bookmark-box').hidden
      && !document.getElementById('bookmark-controls').hidden
      && document.querySelectorAll('.bookmark-item').length === 12`);
  }, 15000, 100);
  await sleep(220);

  const bookmarkFree = await evaluate(`(() => {
    const items = [...document.querySelectorAll('.bookmark-item')].map((el) => ({
      title: el.querySelector('.bookmark-item-title').textContent,
      meta: el.querySelector('.bookmark-item-meta').textContent,
      checked: el.querySelector('input').checked,
    }));
    const hintEl = document.getElementById('bookmark-hint');
    return {
      items,
      splitHidden: document.getElementById('split-box').hidden,
      controlsHidden: document.getElementById('bookmark-controls').hidden,
      filename: document.getElementById('filename-input').value,
      ext: document.getElementById('filename-ext').textContent,
      label: document.getElementById('export-btn-label').textContent,
      exportHint: document.getElementById('export-hint').textContent,
      bookmarkHint: hintEl.hidden ? '' : hintEl.textContent,
      upsellHidden: document.getElementById('bookmark-upsell-btn').hidden,
      summary: document.getElementById('bookmark-summary').textContent,
      exportDisabled: document.getElementById('export-btn').disabled,
      depth: document.getElementById('bookmark-depth').value,
      keepOutline: document.getElementById('bookmark-keep-outline').checked,
      proLabel: document.getElementById('pro-btn-label').textContent,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  })()`);
  assert.equal(bookmarkFree.splitHidden, true, '书签模式下应隐藏左右分割设置');
  assert.equal(bookmarkFree.controlsHidden, false);
  assert.equal(bookmarkFree.items.length, 12);
  assert.deepEqual(bookmarkFree.items.slice(0, 4), [
    { title: '前置页', meta: '第 1 页', checked: true },
    { title: '第1章 函数与极限', meta: '第 2-5 页 · 4 页', checked: true },
    { title: '第2章 导数/微分', meta: '第 6-7 页 · 2 页', checked: true },
    { title: '第3章 微分中值定理', meta: '第 8 页', checked: true },
  ]);
  assert.equal(bookmarkFree.items[11].title, '第11章 无穷级数');
  assert.equal(bookmarkFree.items[11].meta, '第 16 页');
  assert.ok(bookmarkFree.items.every((item) => item.checked));
  assert.equal(bookmarkFree.filename, 'bookmark-source_按书签拆分');
  assert.equal(bookmarkFree.ext, '.zip');
  assert.equal(bookmarkFree.label, '导出 12 份 ZIP');
  assert.match(bookmarkFree.exportHint, /每个勾选的章节生成一份 PDF（文件名用章节标题）/);
  assert.equal(bookmarkFree.summary, '已选 12 / 共 12 份');
  assert.match(bookmarkFree.bookmarkHint, /免费版一次最多拆 10 份（当前已选 12 份）/);
  assert.equal(bookmarkFree.upsellHidden, false);
  assert.equal(bookmarkFree.exportDisabled, true, '免费版选中 12 份时应禁止导出');
  assert.equal(bookmarkFree.depth, '1');
  assert.equal(bookmarkFree.keepOutline, false);
  assert.equal(bookmarkFree.proLabel, '解锁 Pro');
  assert.ok(bookmarkFree.overflow <= 0, `书签模式桌面横向溢出 ${bookmarkFree.overflow}px`);
  await evaluate(`(() => {
    const sidebar = document.querySelector('.sidebar');
    sidebar.scrollTop = sidebar.scrollHeight;
  })()`);
  await sleep(260);
  await screenshot('14-bookmark-split.png');
  console.log('✓ 按书签拆分：识别 12 个一级章节（含前置页），免费版超过 10 份时禁用导出并提示升级，已截图 14-bookmark-split.png');

  // 免费版点「二级目录」→ 弹 Pro 弹窗，层级保持不变
  const depthGate = await evaluate(`(() => {
    const select = document.getElementById('bookmark-depth');
    select.value = '2';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      modalHidden: document.getElementById('pro-modal').hidden,
      depth: select.value,
      title: document.getElementById('pro-modal-title').textContent,
      features: document.querySelectorAll('.pro-features li').length,
      activeBoxHidden: document.getElementById('pro-active-box').hidden,
      activateBoxHidden: document.getElementById('pro-activate-box').hidden,
      proBuyNote: document.getElementById('pro-buy-note').textContent,
      modalOpenClass: document.body.classList.contains('modal-open'),
    };
  })()`);
  await waitFor('Pro 弹窗获得焦点', async () => {
    return evaluate(`document.activeElement && document.activeElement.id === 'license-input'`);
  }, 3000, 50);
  assert.equal(depthGate.modalHidden, false);
  assert.equal(depthGate.depth, '1', '免费版尝试二级目录后应恢复为一级目录');
  assert.equal(depthGate.title, '解锁按书签批量拆分');
  assert.equal(depthGate.features, 3);
  assert.equal(depthGate.activeBoxHidden, true);
  assert.equal(depthGate.activateBoxHidden, false);
  assert.match(depthGate.proBuyNote, /购买入口暂未开放/);
  assert.equal(depthGate.modalOpenClass, true);
  await sleep(260);
  await screenshot('15-pro-modal.png');
  console.log('✓ 免费版尝试二级目录时弹出 Pro 弹窗并恢复一级目录，已截图 15-pro-modal.png');

  // ESC 关闭弹窗
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await waitFor('ESC 关闭 Pro 弹窗', async () => {
    return evaluate(`document.getElementById('pro-modal').hidden && !document.body.classList.contains('modal-open')`);
  }, 4000, 60);

  // 免费版点「保留每份文件的原书签」→ 勾选被取消并弹 Pro 弹窗
  const outlineGate = await evaluate(`(() => {
    document.getElementById('bookmark-keep-outline').click();
    return {
      checked: document.getElementById('bookmark-keep-outline').checked,
      modalHidden: document.getElementById('pro-modal').hidden,
    };
  })()`);
  assert.equal(outlineGate.checked, false);
  assert.equal(outlineGate.modalHidden, false);
  await evaluate(`document.getElementById('pro-modal-close').click()`);
  await waitFor('关闭 Pro 弹窗', async () => evaluate(`document.getElementById('pro-modal').hidden`), 3000, 50);

  // 免费版取消勾选 2 份后（10 份以内）可正常导出；导出不保留原书签
  const freeTen = await evaluate(`(() => {
    const inputs = [...document.querySelectorAll('.bookmark-item input')];
    inputs[10].click();
    inputs[11].click();
    const hintEl = document.getElementById('bookmark-hint');
    return {
      summary: document.getElementById('bookmark-summary').textContent,
      label: document.getElementById('export-btn-label').textContent,
      exportDisabled: document.getElementById('export-btn').disabled,
      bookmarkHint: hintEl.hidden ? '' : hintEl.textContent,
      upsellHidden: document.getElementById('bookmark-upsell-btn').hidden,
      checkedCount: inputs.filter((input) => input.checked).length,
    };
  })()`);
  assert.equal(freeTen.checkedCount, 10);
  assert.equal(freeTen.summary, '已选 10 / 共 12 份');
  assert.equal(freeTen.label, '导出 10 份 ZIP');
  assert.equal(freeTen.exportDisabled, false);
  assert.equal(freeTen.bookmarkHint, '');
  assert.equal(freeTen.upsellHidden, true);

  await clearDownloads(DOWNLOAD_DIR);
  await evaluate(`document.getElementById('export-btn').click()`);
  await waitForExportDone();
  const bookmarkZipName = 'bookmark-source_按书签拆分.zip';
  const freeZipPath = path.join(DOWNLOAD_DIR, bookmarkZipName);
  const freeZipBytes = await readDownloaded(DOWNLOAD_DIR, bookmarkZipName);
  assert.match(execFileSync('unzip', ['-t', freeZipPath], { encoding: 'utf8' }), /No errors detected/);
  const freeUnzipped = fflate.unzipSync(new Uint8Array(freeZipBytes));
  const expectedFreeBookmarkNames = [
    '00_前置页.pdf',
    '01_第1章 函数与极限.pdf',
    '02_第2章 导数_微分.pdf',
    '03_第3章 微分中值定理.pdf',
    '04_第4章 不定积分.pdf',
    '05_第5章 定积分.pdf',
    '06_第6章 微分方程.pdf',
    '07_第7章 向量代数.pdf',
    '08_第8章 空间解析几何.pdf',
    '09_第9章 多元函数.pdf',
  ];
  assert.deepEqual(Object.keys(freeUnzipped).sort(), [...expectedFreeBookmarkNames].sort());
  const expectedSectionPages = [1, 4, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1];
  const expectedTitles = [
    '前置页',
    '第1章 函数与极限',
    '第2章 导数/微分',
    '第3章 微分中值定理',
    '第4章 不定积分',
    '第5章 定积分',
    '第6章 微分方程',
    '第7章 向量代数',
    '第8章 空间解析几何',
    '第9章 多元函数',
    '第10章 重积分',
    '第11章 无穷级数',
  ];
  for (const [k, innerName] of expectedFreeBookmarkNames.entries()) {
    const sectionDoc = await PDFDocument.load(freeUnzipped[innerName]);
    assert.equal(sectionDoc.getPageCount(), expectedSectionPages[k], `${innerName} 页数不对`);
    const { width, height } = sectionDoc.getPage(0).getSize();
    assert.deepEqual([Math.round(width), Math.round(height)], [420, 560], `${innerName} 页面尺寸不对`);
    assert.equal(sectionDoc.getTitle(), `bookmark-source_按书签拆分 · ${expectedTitles[k]}`, `${innerName} 标题不对`);
    assert.equal(sectionDoc.catalog.get(PDFLib.PDFName.of('Outlines')), undefined, '免费版不应写入原书签');
  }
  const freeBookmarkToast = await evaluate(`[...document.querySelectorAll('.toast.is-success:not(.is-leaving) .toast-message')].pop()?.textContent || ''`);
  assert.match(freeBookmarkToast, /已按书签拆出 10 份 PDF（\d+(\.\d+)? (KB|MB)）/);
  console.log('✓ 免费版书签拆分：取消 2 份后导出 10 个 PDF（前置页 + 第1-9章），文件名用章节标题、页数与标题正确、未写入原书签');

  // 全选回到 12 份 → 再次触发免费限制
  const reselectAll = await evaluate(`(() => {
    document.getElementById('bookmark-select-all').click();
    const hintEl = document.getElementById('bookmark-hint');
    return {
      checkedCount: [...document.querySelectorAll('.bookmark-item input')].filter((input) => input.checked).length,
      exportDisabled: document.getElementById('export-btn').disabled,
      bookmarkHint: hintEl.hidden ? '' : hintEl.textContent,
      upsellHidden: document.getElementById('bookmark-upsell-btn').hidden,
    };
  })()`);
  assert.equal(reselectAll.checkedCount, 12);
  assert.equal(reselectAll.exportDisabled, true);
  assert.match(reselectAll.bookmarkHint, /免费版一次最多拆 10 份/);
  assert.equal(reselectAll.upsellHidden, false);

  // 移动端宽度：书签面板与 Pro 弹窗不溢出
  await setViewport(390, 844, { mobile: true, scale: 2 });
  await sleep(280);
  const mobileBookmark = await evaluate(`(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    items: document.querySelectorAll('.bookmark-item').length,
    sidebarPos: getComputedStyle(document.querySelector('.sidebar')).position,
  }))()`);
  assert.ok(mobileBookmark.overflow <= 1, `移动端书签模式横向溢出 ${mobileBookmark.overflow}px`);
  assert.equal(mobileBookmark.items, 12);
  await evaluate('window.scrollTo(0, 0)');
  await evaluate(`document.querySelectorAll('.toast-close').forEach((btn) => btn.click())`);
  await sleep(240);
  await evaluate(`document.getElementById('pro-btn').click()`);
  await sleep(260);
  const mobileProModal = await evaluate(`(() => {
    const card = document.querySelector('.pro-modal-card').getBoundingClientRect();
    const overlay = document.getElementById('pro-modal');
    return {
      hidden: overlay.hidden,
      left: card.left,
      right: card.right,
      top: card.top,
      bottom: card.bottom,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  })()`);
  assert.equal(mobileProModal.hidden, false);
  assert.ok(mobileProModal.left >= 0 && mobileProModal.right <= mobileProModal.viewportWidth + 0.5, '移动端 Pro 弹窗超出视口宽度');
  assert.ok(mobileProModal.top >= -0.5 && mobileProModal.bottom <= mobileProModal.viewportHeight + 0.5, '移动端 Pro 弹窗超出视口高度');
  assert.ok(mobileProModal.overflow <= 1, `移动端 Pro 弹窗打开后横向溢出 ${mobileProModal.overflow}px`);
  await screenshot('17-pro-modal-mobile.png');
  await evaluate(`document.getElementById('pro-modal-close').click()`);
  await setViewport(1440, 1000);
  await sleep(240);
  await evaluate('window.scrollTo(0, 0)');
  console.log('✓ 390px 移动端：书签面板正常、Pro 弹窗完整落在视口内，已截图 17-pro-modal-mobile.png');

  // Pro 解锁与保留原书签（需要本机 .license-keys 私钥签发测试授权码；没有则跳过）
  const proCode = await createProLicense('E2E 测试');
  if (!proCode) {
    console.log('  （未找到 .license-keys/private-key.jwk.json，跳过 Pro 解锁与保留书签相关断言）');
  } else {
    await evaluate(`document.getElementById('pro-btn').click()`);
    await sleep(200);
    await evaluate(`(() => {
      const input = document.getElementById('license-input');
      input.value = 'PSPRO1.not-a-real-code';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('license-activate-btn').click();
    })()`);
    await waitFor('无效授权码错误提示', async () => {
      return evaluate(`!document.getElementById('license-error').hidden && /格式|无效/.test(document.getElementById('license-error').textContent)`);
    }, 5000, 60);
    const badLicenseState = await evaluate(`(() => ({
      error: document.getElementById('license-error').textContent,
      proLabel: document.getElementById('pro-btn-label').textContent,
      activeBoxHidden: document.getElementById('pro-active-box').hidden,
      stored: localStorage.getItem('pdf-slicer.pro.license'),
      activateDisabled: document.getElementById('license-activate-btn').disabled,
    }))()`);
    assert.match(badLicenseState.error, /格式不正确/);
    assert.equal(badLicenseState.proLabel, '解锁 Pro');
    assert.equal(badLicenseState.activeBoxHidden, true);
    assert.equal(badLicenseState.stored, null);
    assert.equal(badLicenseState.activateDisabled, false);

    const wrappedCode = `  ${proCode.slice(0, 46)}\n${proCode.slice(46)}  `;
    await evaluate(`(() => {
      const input = document.getElementById('license-input');
      input.value = ${JSON.stringify(wrappedCode)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('license-activate-btn').click();
    })()`);
    await waitFor('Pro 激活完成', async () => {
      return evaluate(`document.getElementById('pro-btn').classList.contains('is-active')
        && document.getElementById('pro-btn-label').textContent === 'Pro 已激活'
        && !document.getElementById('pro-active-box').hidden
        && document.getElementById('license-input').value === ''`);
    }, 10000, 80);
    const proActiveState = await evaluate(`(() => ({
      label: document.getElementById('pro-btn-label').textContent,
      activeSub: document.getElementById('pro-active-sub').textContent,
      activateBoxHidden: document.getElementById('pro-activate-box').hidden,
      activeBoxHidden: document.getElementById('pro-active-box').hidden,
      licenseErrorHidden: document.getElementById('license-error').hidden,
      stored: localStorage.getItem('pdf-slicer.pro.license'),
      activateDisabled: document.getElementById('license-activate-btn').disabled,
      toast: [...document.querySelectorAll('.toast.is-success:not(.is-leaving) .toast-message')].pop()?.textContent || '',
      modalHidden: document.getElementById('pro-modal').hidden,
    }))()`);
    assert.equal(proActiveState.label, 'Pro 已激活');
    assert.match(proActiveState.activeSub, /授权给 E2E 测试.*签发于 2026-12-26.*永久有效/);
    assert.equal(proActiveState.activateBoxHidden, true);
    assert.equal(proActiveState.activeBoxHidden, false);
    assert.equal(proActiveState.licenseErrorHidden, true);
    assert.equal(proActiveState.stored, proCode);
    assert.equal(proActiveState.activateDisabled, false);
    assert.match(proActiveState.toast, /Pro 已激活：E2E 测试/);
    assert.equal(proActiveState.modalHidden, false);
    await evaluate(`document.getElementById('pro-modal-close').click()`);
    await waitFor('Pro 弹窗关闭', async () => evaluate(`document.getElementById('pro-modal').hidden`), 3000, 50);
    await sleep(260);

    const proPanel = await evaluate(`(() => {
      const hintEl = document.getElementById('bookmark-hint');
      return {
        keepOutline: document.getElementById('bookmark-keep-outline').checked,
        summary: document.getElementById('bookmark-summary').textContent,
        label: document.getElementById('export-btn-label').textContent,
        exportDisabled: document.getElementById('export-btn').disabled,
        bookmarkHint: hintEl.hidden ? '' : hintEl.textContent,
        upsellHidden: document.getElementById('bookmark-upsell-btn').hidden,
      };
    })()`);
    assert.equal(proPanel.keepOutline, true, '激活 Pro 后应默认勾选保留原书签');
    assert.equal(proPanel.summary, '已选 12 / 共 12 份');
    assert.equal(proPanel.label, '导出 12 份 ZIP');
    assert.equal(proPanel.exportDisabled, false);
    assert.equal(proPanel.bookmarkHint, '');
    assert.equal(proPanel.upsellHidden, true);
    await evaluate(`(() => {
      document.querySelectorAll('.toast-close').forEach((btn) => btn.click());
      const sidebar = document.querySelector('.sidebar');
      sidebar.scrollTop = sidebar.scrollHeight;
    })()`);
    await sleep(280);
    await screenshot('16-bookmark-pro.png');
    console.log('✓ Pro 激活：无效授权码被拒绝；正确授权码可激活并写入 localStorage，书签面板解锁 12 份并默认保留原书签，已截图 16-bookmark-pro.png');

    // Pro：二级目录 / 全部层级
    await evaluate(`(() => {
      const select = document.getElementById('bookmark-depth');
      select.value = '2';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(180);
    const depth2 = await evaluate(`(() => ({
      depth: document.getElementById('bookmark-depth').value,
      items: [...document.querySelectorAll('.bookmark-item')].map((el) => ({
        title: el.querySelector('.bookmark-item-title').textContent,
        meta: el.querySelector('.bookmark-item-meta').textContent,
        checked: el.querySelector('input').checked,
      })),
      summary: document.getElementById('bookmark-summary').textContent,
      label: document.getElementById('export-btn-label').textContent,
      exportDisabled: document.getElementById('export-btn').disabled,
    }))()`);
    assert.equal(depth2.depth, '2');
    assert.equal(depth2.items.length, 15);
    assert.deepEqual(depth2.items.slice(0, 5), [
      { title: '前置页', meta: '第 1 页', checked: true },
      { title: '第1章 函数与极限', meta: '第 2 页', checked: true },
      { title: '1.2 极限', meta: '第 3 页', checked: true },
      { title: '1.3 连续', meta: '第 4-5 页 · 2 页', checked: true },
      { title: '第2章 导数/微分', meta: '第 6 页', checked: true },
    ]);
    assert.ok(!depth2.items.some((item) => item.title === '1.1 函数'), '同页子书签不应单独成册');
    assert.ok(!depth2.items.some((item) => item.title === '1.3.1 闭区间定理'), '二级目录不应包含三级书签');
    assert.equal(depth2.summary, '已选 15 / 共 15 份');
    assert.equal(depth2.label, '导出 15 份 ZIP');
    assert.equal(depth2.exportDisabled, false);

    await evaluate(`(() => {
      const select = document.getElementById('bookmark-depth');
      select.value = '0';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(180);
    const depthAll = await evaluate(`(() => ({
      depth: document.getElementById('bookmark-depth').value,
      items: [...document.querySelectorAll('.bookmark-item')].map((el) => ({
        title: el.querySelector('.bookmark-item-title').textContent,
        meta: el.querySelector('.bookmark-item-meta').textContent,
      })),
      summary: document.getElementById('bookmark-summary').textContent,
    }))()`);
    assert.equal(depthAll.depth, '0');
    assert.equal(depthAll.items.length, 16);
    const sub3 = depthAll.items.findIndex((item) => item.title === '1.3.1 闭区间定理');
    assert.ok(sub3 > 0);
    assert.deepEqual(depthAll.items[sub3 - 1], { title: '1.3 连续', meta: '第 4 页' });
    assert.deepEqual(depthAll.items[sub3], { title: '1.3.1 闭区间定理', meta: '第 5 页' });
    assert.equal(depthAll.summary, '已选 16 / 共 16 份');
    console.log('✓ Pro 层级选项：二级目录得到 15 份（同页书签去重、不含三级），全部层级得到 16 份（三级书签「1.3.1 闭区间定理」单独成册）');

    // 回到一级目录，12 份带原书签导出
    await evaluate(`(() => {
      const select = document.getElementById('bookmark-depth');
      select.value = '1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(180);
    const backToDepth1 = await evaluate(`(() => ({
      items: document.querySelectorAll('.bookmark-item').length,
      label: document.getElementById('export-btn-label').textContent,
      keepOutline: document.getElementById('bookmark-keep-outline').checked,
    }))()`);
    assert.equal(backToDepth1.items, 12);
    assert.equal(backToDepth1.label, '导出 12 份 ZIP');
    assert.equal(backToDepth1.keepOutline, true);

    await clearDownloads(DOWNLOAD_DIR);
    await evaluate(`document.getElementById('export-btn').click()`);
    await waitForExportDone();
    const proZipPath = path.join(DOWNLOAD_DIR, bookmarkZipName);
    const proZipBytes = await readDownloaded(DOWNLOAD_DIR, bookmarkZipName);
    assert.match(execFileSync('unzip', ['-t', proZipPath], { encoding: 'utf8' }), /No errors detected/);
    const proUnzipped = fflate.unzipSync(new Uint8Array(proZipBytes));
    const expectedProBookmarkNames = [
      '00_前置页.pdf',
      '01_第1章 函数与极限.pdf',
      '02_第2章 导数_微分.pdf',
      '03_第3章 微分中值定理.pdf',
      '04_第4章 不定积分.pdf',
      '05_第5章 定积分.pdf',
      '06_第6章 微分方程.pdf',
      '07_第7章 向量代数.pdf',
      '08_第8章 空间解析几何.pdf',
      '09_第9章 多元函数.pdf',
      '10_第10章 重积分.pdf',
      '11_第11章 无穷级数.pdf',
    ];
    assert.deepEqual(Object.keys(proUnzipped).sort(), [...expectedProBookmarkNames].sort());
    for (const [k, innerName] of expectedProBookmarkNames.entries()) {
      const sectionDoc = await PDFDocument.load(proUnzipped[innerName]);
      assert.equal(sectionDoc.getPageCount(), expectedSectionPages[k], `${innerName} 页数不对`);
      assert.equal(sectionDoc.getTitle(), `bookmark-source_按书签拆分 · ${expectedTitles[k]}`, `${innerName} 标题不对`);
    }
    const firstChapterDoc = await PDFDocument.load(proUnzipped['01_第1章 函数与极限.pdf']);
    assert.deepEqual(readPdfOutline(firstChapterDoc), {
      count: 5,
      items: [
        {
          title: '第1章 函数与极限',
          pageIndex: 0,
          children: [
            { title: '1.1 函数', pageIndex: 0, children: [] },
            { title: '1.2 极限', pageIndex: 1, children: [] },
            {
              title: '1.3 连续',
              pageIndex: 2,
              children: [{ title: '1.3.1 闭区间定理', pageIndex: 3, children: [] }],
            },
          ],
        },
      ],
    });
    const secondChapterDoc = await PDFDocument.load(proUnzipped['02_第2章 导数_微分.pdf']);
    assert.deepEqual(readPdfOutline(secondChapterDoc), {
      count: 2,
      items: [
        {
          title: '第2章 导数/微分',
          pageIndex: 0,
          children: [{ title: '2.1 导数概念', pageIndex: 1, children: [] }],
        },
      ],
    });
    const prefaceDoc = await PDFDocument.load(proUnzipped['00_前置页.pdf']);
    assert.equal(readPdfOutline(prefaceDoc), null, '前置页没有书签，不应写入 /Outlines');
    const proBookmarkToast = await evaluate(`[...document.querySelectorAll('.toast.is-success:not(.is-leaving) .toast-message')].pop()?.textContent || ''`);
    assert.match(proBookmarkToast, /已按书签拆出 12 份 PDF，已保留原书签（\d+(\.\d+)? (KB|MB)）/);
    console.log('✓ Pro 书签拆分导出：12 个 PDF，文件名/页数/标题正确；每份都保留区间内原书签（含三级嵌套、页码已换算），前置页不写空大纲');

    // 刷新后从 localStorage 恢复 Pro；移除授权后回到免费版
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitFor('刷新后恢复 Pro 状态', async () => {
      return evaluate(`document.readyState === 'complete'
        && document.getElementById('pro-btn').classList.contains('is-active')
        && document.getElementById('pro-btn-label').textContent === 'Pro 已激活'
        && localStorage.getItem('pdf-slicer.pro.license') === ${JSON.stringify(proCode)}`);
    }, 15000, 100);
    await evaluate(`document.getElementById('pro-btn').click()`);
    await sleep(200);
    const restoredPro = await evaluate(`(() => ({
      activeBoxHidden: document.getElementById('pro-active-box').hidden,
      activeSub: document.getElementById('pro-active-sub').textContent,
      activateBoxHidden: document.getElementById('pro-activate-box').hidden,
    }))()`);
    assert.equal(restoredPro.activeBoxHidden, false);
    assert.match(restoredPro.activeSub, /授权给 E2E 测试/);
    assert.equal(restoredPro.activateBoxHidden, true);
    await evaluate(`document.getElementById('license-remove-btn').click()`);
    await waitFor('移除本机授权', async () => {
      return evaluate(`!document.getElementById('pro-btn').classList.contains('is-active')
        && document.getElementById('pro-btn-label').textContent === '解锁 Pro'
        && localStorage.getItem('pdf-slicer.pro.license') === null`);
    }, 5000, 60);
    const afterRemove = await evaluate(`(() => ({
      label: document.getElementById('pro-btn-label').textContent,
      activeBoxHidden: document.getElementById('pro-active-box').hidden,
      activateBoxHidden: document.getElementById('pro-activate-box').hidden,
      stored: localStorage.getItem('pdf-slicer.pro.license'),
      toast: [...document.querySelectorAll('.toast.is-info:not(.is-leaving) .toast-message')].pop()?.textContent || '',
    }))()`);
    assert.equal(afterRemove.label, '解锁 Pro');
    assert.equal(afterRemove.activeBoxHidden, true);
    assert.equal(afterRemove.activateBoxHidden, false);
    assert.equal(afterRemove.stored, null);
    assert.match(afterRemove.toast, /已移除本机的 Pro 授权/);
    await evaluate(`document.getElementById('pro-modal-close').click()`);
    await sleep(180);
    console.log('✓ 刷新页面后 Pro 授权可从 localStorage 恢复；移除本机授权后回到免费状态');
  }

  // ---------- 可选：用一份真实的对开扫描 PDF 做回归（设置 PDF_SLICER_REAL_PDF 才运行） ----------
  if (process.env.PDF_SLICER_REAL_PDF) {
    const realPdf = path.resolve(process.env.PDF_SLICER_REAL_PDF);
    assert.ok(fs.existsSync(realPdf), `PDF_SLICER_REAL_PDF 指向的文件不存在：${realPdf}`);
    const realName = path.basename(realPdf);
    const realStem = path.basename(realName, path.extname(realName));
    const realSource = await PDFDocument.load(await fsp.readFile(realPdf));
    const realPageCount = realSource.getPageCount();
    await setViewport(1440, 1000);
    await setFileInput(realPdf);
    await waitFor('载入真实对开扫描 PDF', async () => {
      return evaluate(`document.getElementById('file-name').textContent === ${JSON.stringify(realName)}
        && document.querySelectorAll('.page-card').length === ${realPageCount}
        && document.querySelectorAll('.page-paper.is-rendered').length === ${realPageCount}
        && document.getElementById('busy-overlay').hidden`);
    }, 90000, 150);
    const realRatios = await evaluate(`[...document.querySelectorAll('.page-card')].map((card) => ({
      ratio: Number(card.dataset.splitRatio),
      source: card.dataset.splitSource,
    }))`);
    assert.equal(realRatios.length, realPageCount);
    assert.ok(realRatios.every((r) => r.ratio >= 0.2 && r.ratio <= 0.8), '自动中缝比例应落在 20%~80% 的合理范围');
    assert.ok(realRatios.some((r) => Math.abs(r.ratio - 0.5) > 0.03), '对开页的中缝不应全部机械地落在 50%');

    const realRange = realPageCount >= 15 ? '1-9,15' : `1-${realPageCount}`;
    const realPages = realPageCount >= 15 ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 14] : realRatios.map((_, i) => i);
    await applyRange(realRange);
    await evaluate(`document.getElementById('split-toggle').click()`);
    await sleep(180);
    await screenshot('13-real-split-mode.png');
    await clearDownloads(DOWNLOAD_DIR);
    await evaluate(`document.getElementById('export-btn').click()`);
    await waitForExportDone();
    const realOutName = `${realStem}_左右分割.pdf`;
    const realOutBytes = await readDownloaded(DOWNLOAD_DIR, realOutName);
    const realOut = await PDFDocument.load(realOutBytes);
    assert.equal(realOut.getPageCount(), realPages.length * 2, '所选对开页每页应切成 2 页');
    for (const [k, srcIndex] of realPages.entries()) {
      const srcPage = realSource.getPage(srcIndex);
      const crop = srcPage.getCropBox();
      const ratio = realRatios[srcIndex].ratio;
      const left = realOut.getPage(k * 2);
      const right = realOut.getPage(k * 2 + 1);
      approx(left.getSize().width, crop.width * ratio, 0.6, `真实 PDF 第 ${srcIndex + 1} 页左半宽`);
      approx(right.getSize().width, crop.width * (1 - ratio), 0.6, `真实 PDF 第 ${srcIndex + 1} 页右半宽`);
      assert.equal(left.getSize().height, crop.height, `真实 PDF 第 ${srcIndex + 1} 页高度应保持不变`);
      assert.equal(left.getRotation().angle, srcPage.getRotation().angle);
      assert.equal(right.getRotation().angle, srcPage.getRotation().angle);
    }
    console.log(
      `✓ 真实对开扫描 PDF（${realPageCount} 页，导出 ${realOutName} 共 ${realOut.getPageCount()} 页，${realOutBytes.length} 字节）校验通过；` +
      `自动中缝：${realRatios.map((r, i) => `P${i + 1} ${(r.ratio * 100).toFixed(1)}%`).join('、')}；已截图 13-real-split-mode.png`,
    );
    await setViewport(1440, 1000);
    await sleep(150);
  }

  // ---------- 桌面最终状态 ----------

  // ---------- 控制台错误 ----------
  assert.deepEqual(consoleErrors, [], `浏览器控制台出现错误：\n${consoleErrors.join('\n')}`);

  console.log('');
  console.log('全部端到端检查通过 ✓');
  console.log(`截图目录：${SHOT_DIR}`);
  console.log(`下载目录：${DOWNLOAD_DIR}`);
}

async function cleanup() {
  if (cdp) {
    cdp.close();
    cdp = null;
  }
  if (chromeProc) {
    await stopChild(chromeProc, 'SIGKILL');
    chromeProc = null;
  }
  if (serverProc) {
    await stopChild(serverProc, 'SIGTERM');
    serverProc = null;
  }
  await sleep(150);
  await fsp.rm(PROFILE_DIR, { recursive: true, force: true }).catch(() => {});
}

try {
  await main();
} catch (err) {
  console.error('\n✗ 端到端测试失败：');
  console.error(err && err.stack ? err.stack : err);
  if (serverLogs) console.error(`\n本地服务日志：\n${typeof serverLogs === 'function' ? serverLogs() : serverLogs}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}
