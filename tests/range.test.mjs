import test from 'node:test';
import assert from 'node:assert/strict';

await import('../public/range.js');
const {
  parsePageRange,
  compactRanges,
  sanitizeFilename,
  clampRatio,
  detectGutterRatio,
  computeSplitHalves,
  SPLIT_MIN,
  SPLIT_MAX,
} = globalThis.PdfRange;

test('parsePageRange：基本区间与单页', () => {
  assert.deepEqual(parsePageRange('1-3, 5, 8-12', 12), {
    pages: [1, 2, 3, 5, 8, 9, 10, 11, 12],
    error: null,
  });
  assert.deepEqual(parsePageRange('7', 10).pages, [7]);
});

test('parsePageRange：去重、自动排序、倒序区间归一', () => {
  assert.deepEqual(parsePageRange('5-3, 3-5, 5, 1', 10).pages, [1, 3, 4, 5]);
});

test('parsePageRange：开放区间 3- 与 -3', () => {
  assert.deepEqual(parsePageRange('3-', 5).pages, [3, 4, 5]);
  assert.deepEqual(parsePageRange('-3', 5).pages, [1, 2, 3]);
  assert.deepEqual(parsePageRange('2-, -2', 4).pages, [1, 2, 3, 4]);
});

test('parsePageRange：容忍中文标点、全角数字和不同连字符', () => {
  assert.deepEqual(parsePageRange('１－３，５；８–９、11～12', 12).pages, [1, 2, 3, 5, 8, 9, 11, 12]);
});

test('parsePageRange：安静地去掉多余空格', () => {
  assert.deepEqual(parsePageRange(' 1 - 3 ,  5 ', 5).pages, [1, 2, 3, 5]);
});

test('parsePageRange：错误提示', () => {
  assert.match(parsePageRange('', 10).error, /请输入页码/);
  assert.match(parsePageRange(' , ; ', 10).error, /请输入页码/);
  assert.match(parsePageRange('abc', 10).error, /无法识别“abc”/);
  assert.match(parsePageRange('1-', 0).error, /没有可选择的页面/);
  assert.match(parsePageRange('0', 10).error, /不能填 0/);
  assert.match(parsePageRange('0-3', 10).error, /不能填 0/);
  assert.match(parsePageRange('8-12', 10).error, /第 12 页超出范围（这份 PDF 共 10 页）/);
  assert.match(parsePageRange('11', 10).error, /第 11 页超出范围/);
  assert.match(parsePageRange('3-', 2).error, /第 3 页超出范围/);
  assert.match(parsePageRange('-11', 10).error, /第 11 页超出范围/);
  assert.match(parsePageRange('1--3', 10).error, /无法识别/);
  assert.match(parsePageRange('1/2', 10).error, /无法识别/);
});

test('parsePageRange：结尾多余逗号不算错', () => {
  assert.deepEqual(parsePageRange('1,2,', 10).pages, [1, 2]);
});

test('compactRanges：压缩页码列表', () => {
  assert.equal(compactRanges([]), '');
  assert.equal(compactRanges([3]), '3');
  assert.equal(compactRanges([1, 2]), '1-2');
  assert.equal(compactRanges([1, 2, 3, 5]), '1-3, 5');
  assert.equal(compactRanges([9, 8, 1, 2, 3, 3]), '1-3, 8-9');
});

test('compactRanges 与 parsePageRange 互为逆运算', () => {
  for (const input of ['1-5', '2, 4, 6-9, 12', '1, 3, 5, 7', '10-20']) {
    const parsed = parsePageRange(input, 20);
    assert.deepEqual(parsePageRange(compactRanges(parsed.pages), 20).pages, parsed.pages);
  }
});

test('sanitizeFilename：去掉非法字符与扩展名', () => {
  assert.equal(sanitizeFilename('年度报告.pdf'), '年度报告');
  assert.equal(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j.pdf'), 'a_b_c_d_e_f_g_h_i_j');
  assert.equal(sanitizeFilename('  ..name..  '), 'name');
  assert.equal(sanitizeFilename('report.pdf.pdf'), 'report');
  assert.equal(sanitizeFilename('report.ZIP'), 'report');
  assert.equal(sanitizeFilename('a\nb\tc'), 'a_b_c');
  assert.equal(sanitizeFilename('   '), '');
  assert.equal(sanitizeFilename('CON'), 'CON_');
  assert.equal(sanitizeFilename('x'.repeat(200)).length, 120);
});

function makeImage(width, height, inkAt) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const ink = Math.max(0, Math.min(1, inkAt(x, y)));
      const value = Math.round(255 * (1 - ink));
      const i = (y * width + x) * 4;
      data[i] = value;
      data[i + 1] = value;
      data[i + 2] = value;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

test('detectGutterRatio：找到偏右的空白中缝', () => {
  const w = 440;
  const h = 320;
  const image = makeImage(w, h, (x) => {
    const r = x / w;
    if (r >= 0.08 && r <= 0.575) return 0.62;
    if (r >= 0.675 && r <= 0.92) return 0.62;
    return 0;
  });
  const ratio = detectGutterRatio(image);
  assert.ok(ratio !== null);
  assert.ok(Math.abs(ratio - 0.625) < 0.015, `中缝位置偏差过大：${ratio}`);
});

test('detectGutterRatio：中缝不在正中、两侧留白不对称时不被空白区带偏', () => {
  const w = 440;
  const h = 320;
  // 页面左侧 25% 全空（容易产生假谷底），真正的栏间空白在 65%~68%
  const image = makeImage(w, h, (x) => {
    const r = x / w;
    if (r >= 0.3 && r < 0.65) return 0.55;
    if (r >= 0.68 && r <= 0.95) return 0.55;
    return 0;
  });
  const ratio = detectGutterRatio(image);
  assert.ok(ratio !== null);
  assert.ok(Math.abs(ratio - 0.65) < 0.03, `应优先选择靠近中部的真实中缝：${ratio}`);
});

test('detectGutterRatio：空白页返回 null，交给调用方回退', () => {
  const blank = makeImage(200, 260, () => 0);
  assert.equal(detectGutterRatio(blank), null);
  assert.equal(detectGutterRatio(null), null);
  assert.equal(detectGutterRatio({ data: new Uint8ClampedArray(10), width: 2, height: 2 }), null);
});

test('clampRatio：默认限制在 20%~80%，非数字回到中点', () => {
  assert.equal(SPLIT_MIN, 0.2);
  assert.equal(SPLIT_MAX, 0.8);
  assert.equal(clampRatio(0.5), 0.5);
  assert.equal(clampRatio(0.05), 0.2);
  assert.equal(clampRatio(0.99), 0.8);
  assert.equal(clampRatio('abc'), 0.5);
  assert.equal(clampRatio(0.5, 0.05, 0.95), 0.5);
});

test('computeSplitHalves：旋转 0°，按比例切左右', () => {
  const geo = computeSplitHalves({ x: 0, y: 0, width: 800, height: 500 }, 0, 0.6);
  assert.equal(geo.ratio, 0.6);
  assert.deepEqual(geo.left, {
    bbox: { left: 0, bottom: 0, right: 480, top: 500 },
    size: [480, 500],
    rotation: 0,
  });
  assert.deepEqual(geo.right, {
    bbox: { left: 480, bottom: 0, right: 800, top: 500 },
    size: [320, 500],
    rotation: 0,
  });
});

test('computeSplitHalves：旋转 90°，视觉左半 = 原页面下半', () => {
  const geo = computeSplitHalves({ x: 20, y: 30, width: 500, height: 800 }, 90, 0.25);
  assert.deepEqual(geo.left, {
    bbox: { left: 20, bottom: 30, right: 520, top: 230 },
    size: [500, 200],
    rotation: 90,
  });
  assert.deepEqual(geo.right, {
    bbox: { left: 20, bottom: 230, right: 520, top: 830 },
    size: [500, 600],
    rotation: 90,
  });
});

test('computeSplitHalves：旋转 180°，视觉左半 = 原页面右半', () => {
  const geo = computeSplitHalves({ x: 0, y: 0, width: 200, height: 100 }, 180, 0.3);
  assert.deepEqual(geo.left.bbox, { left: 140, bottom: 0, right: 200, top: 100 });
  assert.deepEqual(geo.left.size, [60, 100]);
  assert.equal(geo.left.rotation, 180);
  assert.deepEqual(geo.right.bbox, { left: 0, bottom: 0, right: 140, top: 100 });
  assert.deepEqual(geo.right.size, [140, 100]);
  assert.equal(geo.right.rotation, 180);
});

test('computeSplitHalves：旋转 270°，视觉左半 = 原页面上半', () => {
  const geo = computeSplitHalves({ x: 0, y: 0, width: 200, height: 100 }, 270, 0.3);
  assert.deepEqual(geo.left.bbox, { left: 0, bottom: 70, right: 200, top: 100 });
  assert.deepEqual(geo.left.size, [200, 30]);
  assert.equal(geo.left.rotation, 270);
  assert.deepEqual(geo.right.bbox, { left: 0, bottom: 0, right: 200, top: 70 });
  assert.deepEqual(geo.right.size, [200, 70]);
  assert.equal(geo.right.rotation, 270);
});

test('computeSplitHalves：旋转角归一化、比例夹紧、尺寸校验', () => {
  const a = computeSplitHalves({ x: 0, y: 0, width: 200, height: 100 }, -90, 0.5);
  assert.equal(a.left.rotation, 270);
  assert.equal(a.right.rotation, 270);
  const b = computeSplitHalves({ x: 0, y: 0, width: 200, height: 100 }, 450, 0.5);
  assert.equal(b.left.rotation, 90);
  const c = computeSplitHalves({ x: 0, y: 0, width: 200, height: 100 }, 0, 0.01);
  assert.equal(c.ratio, 0.05);
  assert.equal(c.left.size[0], 10);
  const d = computeSplitHalves({ x: 0, y: 0, width: 200, height: 100 }, 0, 0.99);
  assert.equal(d.ratio, 0.95);
  assert.equal(d.right.size[0], 10);
  assert.throws(() => computeSplitHalves({ x: 0, y: 0, width: 0, height: 100 }, 0, 0.5), /页面尺寸无效/);
});
