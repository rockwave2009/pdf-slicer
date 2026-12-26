import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

await import('../public/range.js');
await import('../public/pro.js');
const {
  FREE_MAX_SECTIONS,
  LICENSE_PREFIX,
  LICENSE_PUBLIC_KEY,
  buildBookmarkSections,
  buildBookmarkFilenames,
  outlineForRange,
  writeOutline,
  evaluateBookmarkPlan,
  verifyLicense,
  normalizeLicenseCode,
} = globalThis.PdfPro;
const { sanitizeFilename } = globalThis.PdfRange;

// public/vendor/pdf-lib.min.js 是 UMD，在 "type": "module" 包里要复制成 .cjs 才能 require
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-slicer-pro-test-'));
const pdfLibCjs = path.join(tmpDir, 'pdf-lib.min.cjs');
fs.copyFileSync(path.join(ROOT, 'public', 'vendor', 'pdf-lib.min.js'), pdfLibCjs);
const PDFLib = createRequire(import.meta.url)(pdfLibCjs);
process.on('exit', () => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

const BOOKMARK_TREE = [
  {
    title: '第1章 函数与极限',
    pageIndex: 1,
    children: [
      { title: '1.1 函数', pageIndex: 1, children: [] },
      { title: '1.2 极限', pageIndex: 3, children: [] },
    ],
  },
  {
    title: '第2章 导数与微分',
    pageIndex: 5,
    children: [
      {
        title: '2.1 导数概念',
        pageIndex: 6,
        children: [{ title: '2.1.1 定义', pageIndex: 7, children: [] }],
      },
    ],
  },
];

test('buildBookmarkSections：一级目录 + 前置页', () => {
  const sections = buildBookmarkSections(BOOKMARK_TREE, 10, { depth: 1 });
  assert.deepEqual(
    sections.map((s) => [s.title, s.pageStart, s.pageEnd, s.kind]),
    [
      ['前置页', 0, 0, 'preface'],
      ['第1章 函数与极限', 1, 4, 'bookmark'],
      ['第2章 导数与微分', 5, 9, 'bookmark'],
    ],
  );
  assert.ok(sections.every((s) => s.id));
});

test('buildBookmarkSections：二级目录与全部层级', () => {
  const depth2 = buildBookmarkSections(BOOKMARK_TREE, 10, { depth: 2 });
  assert.deepEqual(
    depth2.map((s) => [s.title, s.pageStart, s.pageEnd]),
    [
      ['前置页', 0, 0],
      ['第1章 函数与极限', 1, 2],
      ['1.2 极限', 3, 4],
      ['第2章 导数与微分', 5, 5],
      ['2.1 导数概念', 6, 9],
    ],
  );
  const all = buildBookmarkSections(BOOKMARK_TREE, 10, { depth: 0 });
  assert.deepEqual(
    all.map((s) => [s.title, s.pageStart, s.pageEnd]),
    [
      ['前置页', 0, 0],
      ['第1章 函数与极限', 1, 2],
      ['1.2 极限', 3, 4],
      ['第2章 导数与微分', 5, 5],
      ['2.1 导数概念', 6, 6],
      ['2.1.1 定义', 7, 9],
    ],
  );
});

test('buildBookmarkSections：不单独生成前置页时从第一个书签开始', () => {
  const sections = buildBookmarkSections(BOOKMARK_TREE, 10, { depth: 1, includePreface: false });
  assert.deepEqual(
    sections.map((s) => [s.title, s.pageStart, s.pageEnd]),
    [
      ['第1章 函数与极限', 1, 4],
      ['第2章 导数与微分', 5, 9],
    ],
  );
});

test('buildBookmarkSections：同一页上的多个书签只保留层级最浅的一个', () => {
  const tree = [
    { title: '第一章', pageIndex: 0, children: [{ title: '第一节', pageIndex: 0, children: [] }] },
    { title: '第一章（续）', pageIndex: 0, children: [] },
  ];
  const sections = buildBookmarkSections(tree, 4, { depth: 2 });
  assert.deepEqual(sections.map((s) => s.title), ['第一章']);
  assert.equal(sections[0].pageStart, 0);
  assert.equal(sections[0].pageEnd, 3);
});

test('buildBookmarkSections：乱序、无效目标、空标题与越界页码', () => {
  const tree = [
    { title: '  第三章\t附 录 ', pageIndex: 8, children: [] },
    { title: '没有目标', pageIndex: null, children: [] },
    { title: '越界页码', pageIndex: 99, children: [] },
    { title: '', pageIndex: 4, children: [] },
    { title: '第二章 导数', pageIndex: 4, children: [] },
  ];
  const sections = buildBookmarkSections(tree, 10, { depth: 1, includePreface: false });
  assert.deepEqual(
    sections.map((s) => [s.title, s.pageStart, s.pageEnd]),
    [
      ['', 4, 7],
      ['第三章 附 录', 8, 9],
    ],
  );
  assert.deepEqual(buildBookmarkSections([], 10), []);
  assert.deepEqual(buildBookmarkSections([{ title: 'x', pageIndex: 0, children: [] }], 0), []);
  assert.deepEqual(buildBookmarkSections(null, 10), []);
});

test('buildBookmarkFilenames：前置页 00、章节补零、清理非法字符、重名去重、空标题回退', () => {
  const sections = [
    { id: 'preface', title: '前置页', pageStart: 0, pageEnd: 1, kind: 'preface' },
    { id: 'a', title: '第1章 函数与极限', pageStart: 2, pageEnd: 5, kind: 'bookmark' },
    { id: 'b', title: '第2章 导数/微分：*入门*', pageStart: 6, pageEnd: 8, kind: 'bookmark' },
    { id: 'c', title: '第1章 函数与极限', pageStart: 9, pageEnd: 10, kind: 'bookmark' },
    { id: 'd', title: '   ', pageStart: 11, pageEnd: 14, kind: 'bookmark' },
    { id: 'e', title: '第1章 函数与极限', pageStart: 15, pageEnd: 15, kind: 'bookmark' },
  ];
  assert.deepEqual(buildBookmarkFilenames(sections, { sanitize: sanitizeFilename }), [
    '00_前置页.pdf',
    '01_第1章 函数与极限.pdf',
    '02_第2章 导数_微分：_入门_.pdf',
    '03_第1章 函数与极限.pdf',
    '04_第12-15页.pdf',
    '05_第1章 函数与极限.pdf',
  ]);

  // 编号已经能区分大部分重名；极端情况下（如重复的前置页）仍会追加 _2、_3 去重
  const repeated = [
    { title: 'Front', pageStart: 0, pageEnd: 0, kind: 'preface' },
    { title: 'front', pageStart: 0, pageEnd: 0, kind: 'preface' },
    { title: 'FRONT', pageStart: 0, pageEnd: 0, kind: 'preface' },
  ];
  assert.deepEqual(buildBookmarkFilenames(repeated, { sanitize: sanitizeFilename }), [
    '00_Front.pdf',
    '00_front_2.pdf',
    '00_FRONT_3.pdf',
  ]);
});

test('buildBookmarkFilenames：没有前置页时从 01 开始，超长标题被截断，大小写不同也去重', () => {
  const long = '超长章节标题'.repeat(40);
  const sections = [
    { title: 'Report', pageStart: 0, pageEnd: 0, kind: 'bookmark' },
    { title: 'report', pageStart: 1, pageEnd: 1, kind: 'bookmark' },
    { title: long, pageStart: 2, pageEnd: 2, kind: 'bookmark' },
  ];
  const names = buildBookmarkFilenames(sections, { sanitize: sanitizeFilename });
  assert.equal(names[0], '01_Report.pdf');
  assert.equal(names[1], '02_report.pdf');
  assert.match(names[2], /^03_超长章节标题/);
  assert.ok(names[2].endsWith('.pdf'));
  assert.ok(names[2].length <= 104, `文件名过长：${names[2].length}`);
});

test('buildBookmarkFilenames：超过 99 份时编号自动扩到三位', () => {
  const sections = Array.from({ length: 101 }, (_, i) => ({
    title: `章节 ${i + 1}`,
    pageStart: i,
    pageEnd: i,
    kind: 'bookmark',
  }));
  const names = buildBookmarkFilenames(sections, { sanitize: sanitizeFilename });
  assert.equal(names[0], '001_章节 1.pdf');
  assert.equal(names[100], '101_章节 101.pdf');
});

test('outlineForRange：保留区间内书签并换算相对页码，区间外的后代自动提升', () => {
  const full = outlineForRange(BOOKMARK_TREE, 1, 4);
  assert.deepEqual(full, [
    {
      title: '第1章 函数与极限',
      pageIndex: 0,
      children: [
        { title: '1.1 函数', pageIndex: 0, children: [] },
        { title: '1.2 极限', pageIndex: 2, children: [] },
      ],
    },
  ]);

  // 区间从 1.2 所在页开始，父章节不在区间内 → 1.2 提升为根
  const tail = outlineForRange(BOOKMARK_TREE, 3, 4);
  assert.deepEqual(tail, [{ title: '1.2 极限', pageIndex: 0, children: [] }]);

  const second = outlineForRange(BOOKMARK_TREE, 6, 9);
  assert.deepEqual(second, [
    {
      title: '2.1 导数概念',
      pageIndex: 0,
      children: [{ title: '2.1.1 定义', pageIndex: 1, children: [] }],
    },
  ]);
  assert.deepEqual(outlineForRange(BOOKMARK_TREE, 20, 25), []);
});

test('writeOutline：写入中文多级大纲并可用 pdf-lib 读回', async () => {
  const { PDFDocument, PDFName, PDFArray } = PDFLib;
  const doc = await PDFDocument.create();
  for (let i = 0; i < 4; i += 1) doc.addPage([400, 500 + i]);
  const wrote = writeOutline(doc, outlineForRange(BOOKMARK_TREE, 1, 4), PDFLib);
  assert.equal(wrote, true);
  const bytes = await doc.save({ useObjectStreams: true });

  const loaded = await PDFDocument.load(bytes);
  const outlines = loaded.catalog.lookup(PDFName.of('Outlines'));
  assert.ok(outlines, '应写入 /Outlines');
  assert.equal(outlines.lookup(PDFName.of('Type')).asString(), '/Outlines');
  assert.equal(outlines.lookup(PDFName.of('Count')).asNumber(), 3);

  const first = outlines.lookup(PDFName.of('First'));
  const firstTitle = first.lookup(PDFName.of('Title')).decodeText();
  assert.equal(firstTitle, '第1章 函数与极限');
  const dest = first.lookup(PDFName.of('Dest'));
  assert.ok(dest instanceof PDFArray);
  assert.equal(dest.lookup(0).lookup(PDFName.of('Type')).asString(), '/Page');
  assert.match(dest.lookup(0).toString(), /500/, '第 1 章应指向新文档第 1 页（高 500）');
  assert.equal(first.get(PDFName.of('Parent')).toString(), loaded.catalog.get(PDFName.of('Outlines')).toString());

  // 子书签：1.1 在第 0 页，1.2 在第 2 页
  const kid1 = first.lookup(PDFName.of('First'));
  const kid2 = first.lookup(PDFName.of('Last'));
  assert.equal(kid1.lookup(PDFName.of('Title')).decodeText(), '1.1 函数');
  assert.equal(kid2.lookup(PDFName.of('Title')).decodeText(), '1.2 极限');
  assert.match(kid2.lookup(PDFName.of('Dest')).lookup(0).toString(), /502/);
  assert.equal(first.lookup(PDFName.of('Count')).asNumber(), 2);
  assert.equal(kid1.lookup(PDFName.of('Next')).lookup(PDFName.of('Title')).decodeText(), '1.2 极限');
  assert.equal(kid2.lookup(PDFName.of('Prev')).lookup(PDFName.of('Title')).decodeText(), '1.1 函数');
});

test('writeOutline：空输入、无页面或无效节点时不写入', async () => {
  const { PDFDocument } = PDFLib;
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  assert.equal(writeOutline(doc, [], PDFLib), false);
  assert.equal(writeOutline(doc, null, PDFLib), false);
  assert.equal(writeOutline(doc, [{ title: '越界', pageIndex: 5 }], PDFLib), false);
  // 父节点页码越界、子节点有效 → 子节点提升后写入
  assert.equal(
    writeOutline(doc, [{ title: '父', pageIndex: -1, children: [{ title: '子', pageIndex: 0, children: [] }] }], PDFLib),
    true,
  );
  assert.equal(writeOutline(null, [{ title: 'x', pageIndex: 0 }], PDFLib), false);
});

test('evaluateBookmarkPlan：免费版限制与 Pro 放行', () => {
  assert.equal(FREE_MAX_SECTIONS, 10);
  const okFree = evaluateBookmarkPlan({ selectedCount: 10, depth: 1, keepOutline: false }, false);
  assert.equal(okFree.ok, true);
  assert.deepEqual(okFree.issues, []);

  const tooMany = evaluateBookmarkPlan({ selectedCount: 12, depth: 1, keepOutline: false }, false);
  assert.equal(tooMany.ok, false);
  assert.deepEqual(tooMany.issues.map((i) => [i.code, i.requiresPro]), [['count', true]]);
  assert.match(tooMany.issues[0].message, /最多拆 10 份.*当前已选 12 份/);

  const depthLocked = evaluateBookmarkPlan({ selectedCount: 4, depth: 2, keepOutline: false }, false);
  assert.deepEqual(depthLocked.issues.map((i) => i.code), ['depth']);

  const outlineLocked = evaluateBookmarkPlan({ selectedCount: 4, depth: 1, keepOutline: true }, false);
  assert.deepEqual(outlineLocked.issues.map((i) => i.code), ['outline']);

  const empty = evaluateBookmarkPlan({ selectedCount: 0, depth: 1, keepOutline: false }, false);
  assert.deepEqual(empty.issues.map((i) => [i.code, i.requiresPro]), [['empty', false]]);

  const pro = evaluateBookmarkPlan({ selectedCount: 500, depth: 0, keepOutline: true }, true);
  assert.equal(pro.ok, true);
  assert.equal(evaluateBookmarkPlan({ selectedCount: 3, depth: 1 }, true).ok, true);
});

/* -------------------------- 授权码验签 -------------------------- */

const encoder = new TextEncoder();

async function createTestKeys() {
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
  return {
    privateKey: pair.privateKey,
    publicKey: { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y },
  };
}

async function signCode(privateKey, payload) {
  const payloadBytes = encoder.encode(JSON.stringify(payload));
  const sig = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, payloadBytes);
  return `${LICENSE_PREFIX}.${Buffer.from(payloadBytes).toString('base64url')}.${Buffer.from(sig).toString('base64url')}`;
}

test('verifyLicense：正确签名的授权码可以通过，带空白也能识别', async () => {
  const { privateKey, publicKey } = await createTestKeys();
  const payload = { v: 1, tier: 'pro', sub: '测试用户', issued: '2026-12-26' };
  const code = await signCode(privateKey, payload);
  const result = await verifyLicense(`  ${code}\n`, { publicKey, crypto: webcrypto });
  assert.equal(result.valid, true);
  assert.deepEqual(result.payload, payload);
  assert.equal(result.code, code);
  assert.equal(normalizeLicenseCode('PSPRO1. a b\nc '), 'PSPRO1.abc');
});

test('verifyLicense：篡改内容、换密钥或格式错误都会被拒绝', async () => {
  const { privateKey, publicKey } = await createTestKeys();
  const other = await createTestKeys();
  const payload = { v: 1, tier: 'pro', sub: '测试用户', issued: '2026-12-26' };
  const code = await signCode(privateKey, payload);

  const [prefix, payloadPart, sigPart] = code.split('.');
  const tampered = `${prefix}.${Buffer.from(JSON.stringify({ ...payload, sub: '另一个用户' })).toString('base64url')}.${sigPart}`;
  assert.equal((await verifyLicense(tampered, { publicKey, crypto: webcrypto })).error, '授权码无效或已被修改');
  assert.equal((await verifyLicense(code, { publicKey: other.publicKey, crypto: webcrypto })).error, '授权码无效或已被修改');
  assert.match((await verifyLicense('', { publicKey, crypto: webcrypto })).error, /请粘贴授权码/);
  assert.match((await verifyLicense('hello', { publicKey, crypto: webcrypto })).error, /格式不正确/);
  assert.match((await verifyLicense('PSPRO2.abc.def', { publicKey, crypto: webcrypto })).error, /格式不正确/);
  assert.match((await verifyLicense(`${prefix}.!!.${sigPart}`, { publicKey, crypto: webcrypto })).error, /格式不正确/);
  assert.match((await verifyLicense(`${prefix}.abc.def`, { publicKey, crypto: webcrypto })).error, /无法识别/);
  assert.match((await verifyLicense(code, { publicKey, crypto: {} })).error, /无法校验授权码/);
});

test('verifyLicense：有效期、版本与用途校验', async () => {
  const { privateKey, publicKey } = await createTestKeys();
  const base = { v: 1, tier: 'pro', sub: '测试用户', issued: '2026-12-26' };
  const exp = 1_800_000_000;
  const exported = await signCode(privateKey, { ...base, exp });
  assert.equal((await verifyLicense(exported, { publicKey, crypto: webcrypto, now: (exp - 60) * 1000 })).valid, true);
  assert.equal((await verifyLicense(exported, { publicKey, crypto: webcrypto, now: (exp + 1) * 1000 })).error, '授权码已过期');

  const wrongTier = await signCode(privateKey, { ...base, tier: 'basic' });
  assert.equal((await verifyLicense(wrongTier, { publicKey, crypto: webcrypto })).error, '这份授权码不适用于 Pro');
  const wrongVersion = await signCode(privateKey, { ...base, v: 2 });
  assert.equal((await verifyLicense(wrongVersion, { publicKey, crypto: webcrypto })).error, '这份授权码不适用于 Pro');
});

test('verifyLicense：内置公钥结构正确，非法授权码会被拒绝', async () => {
  assert.equal(LICENSE_PUBLIC_KEY.kty, 'EC');
  assert.equal(LICENSE_PUBLIC_KEY.crv, 'P-256');
  const fake = `${LICENSE_PREFIX}.${Buffer.from(JSON.stringify({ v: 1, tier: 'pro', sub: 'x' })).toString('base64url')}.${Buffer.alloc(64, 1).toString('base64url')}`;
  const result = await verifyLicense(fake, { crypto: webcrypto });
  assert.equal(result.valid, false);
  assert.equal(result.error, '授权码无效或已被修改');
});
