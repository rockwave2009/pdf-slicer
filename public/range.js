/*
 * 页码解析 / 文件名清理 —— 纯函数，不依赖 DOM。
 * 浏览器里挂到 globalThis.PdfRange，Node 测试可直接 import。
 */
(function (root) {
  'use strict';

  function toHalfWidth(text) {
    return String(text)
      .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/[－—–~～]/g, '-')
      .replace(/[，、；;]/g, ',')
      .replace(/\u3000/g, ' ');
  }

  /**
   * 解析页码表达式，如 "1-3, 5, 8-12"、"3-"、"-5"。
   * @param {string} text
   * @param {number} total 总页数
   * @returns {{ pages: number[] | null, error: string | null }} pages 为升序、去重后的 1 起始页码
   */
  function parsePageRange(text, total) {
    if (!Number.isInteger(total) || total < 1) {
      return { pages: null, error: '文档没有可选择的页面' };
    }
    const raw = toHalfWidth(text == null ? '' : text).trim();
    if (!raw) {
      return { pages: null, error: '请输入页码，例如 1-3, 5' };
    }

    const tokens = raw.replace(/\s+/g, '').split(/,+/).filter(Boolean);
    if (!tokens.length) {
      return { pages: null, error: '请输入页码，例如 1-3, 5' };
    }

    const picked = new Set();

    for (const token of tokens) {
      let match;
      let from;
      let to;

      if ((match = /^(\d+)$/.exec(token))) {
        from = to = Number(match[1]);
      } else if ((match = /^(\d+)-(\d+)$/.exec(token))) {
        from = Number(match[1]);
        to = Number(match[2]);
      } else if ((match = /^(\d+)-$/.exec(token))) {
        from = Number(match[1]);
        to = total;
      } else if ((match = /^-(\d+)$/.exec(token))) {
        from = 1;
        to = Number(match[1]);
      } else {
        return { pages: null, error: `无法识别“${token}”，请用 3 或 1-5 这样的写法` };
      }

      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) {
        return { pages: null, error: `数字太大：“${token}”` };
      }
      if (from < 1 || to < 1) {
        return { pages: null, error: '页码从 1 开始，不能填 0' };
      }
      if (from > total || to > total) {
        const bad = from > total ? from : to;
        return { pages: null, error: `第 ${bad} 页超出范围（这份 PDF 共 ${total} 页）` };
      }

      const start = Math.min(from, to);
      const end = Math.max(from, to);
      for (let p = start; p <= end; p += 1) picked.add(p);
    }

    return { pages: [...picked].sort((a, b) => a - b), error: null };
  }

  /**
   * 把页码列表压缩成简洁表达，如 [1,2,3,5,8,9] -> "1-3, 5, 8-9"。
   * @param {Iterable<number>} pages 1 起始页码
   * @returns {string}
   */
  function compactRanges(pages) {
    const sorted = [...new Set(pages)].filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
    if (!sorted.length) return '';
    const parts = [];
    let start = sorted[0];
    let prev = sorted[0];

    const flush = () => {
      if (start === prev) parts.push(String(start));
      else parts.push(`${start}-${prev}`);
    };

    for (let i = 1; i < sorted.length; i += 1) {
      const n = sorted[i];
      if (n === prev + 1) {
        prev = n;
      } else {
        flush();
        start = n;
        prev = n;
      }
    }
    flush();
    return parts.join(', ');
  }

  /**
   * 清理用户输入的文件名（不含扩展名），去掉路径分隔符、控制字符和系统保留字符。
   * @param {string} input
   * @returns {string} 可能为空字符串，由调用方决定兜底名称
   */
  function sanitizeFilename(input) {
    let name = String(input == null ? '' : input)
      .replace(/(?:\.(?:pdf|zip))+$/i, '')
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+|\.+$/g, '')
      .trim();
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) name += '_';
    return name.slice(0, 120).trim();
  }

  const SPLIT_MIN = 0.2;
  const SPLIT_MAX = 0.8;

  /**
   * 把分割线比例限制在安全范围内，避免切出宽度为 0 的半页。
   * @param {number} value 0~1 之间的比例（左侧宽度占比）
   * @param {number} [min]
   * @param {number} [max]
   * @returns {number}
   */
  function clampRatio(value, min = SPLIT_MIN, max = SPLIT_MAX) {
    const lo = Number.isFinite(min) ? min : SPLIT_MIN;
    const hi = Number.isFinite(max) ? max : SPLIT_MAX;
    const n = Number(value);
    if (!Number.isFinite(n)) return (lo + hi) / 2;
    return Math.min(hi, Math.max(lo, n));
  }

  /**
   * 从页面渲染图里寻找“中缝”：统计每一列的墨迹密度，找到中间区域里最空的竖直谷地。
   * 返回左侧宽度占整页宽度的比例；找不到（例如空白页）时返回 null，由调用方回退到 50%。
   * @param {{ data: Uint8ClampedArray | Uint8Array, width: number, height: number }} imageData
   * @param {{ threshold?: number, start?: number, end?: number, center?: number, tolerance?: number, margin?: number }} [options]
   * @returns {number | null}
   */
  function detectGutterRatio(imageData, options = {}) {
    const data = imageData && imageData.data;
    const w = imageData ? Math.floor(imageData.width) : 0;
    const h = imageData ? Math.floor(imageData.height) : 0;
    if (!data || w < 20 || h < 20 || data.length < w * h * 4) return null;

    const threshold = Number.isFinite(options.threshold) ? options.threshold : 160;
    const start = Number.isFinite(options.start) ? options.start : 0.25;
    const end = Number.isFinite(options.end) ? options.end : 0.75;
    const center = Number.isFinite(options.center) ? options.center : 0.52;
    const tolerance = Number.isFinite(options.tolerance) ? options.tolerance : 0.01;
    const margin = Number.isFinite(options.margin) ? options.margin : 0.006;

    const profile = new Float64Array(w);
    let maxInk = 0;
    for (let x = 0; x < w; x += 1) {
      let ink = 0;
      for (let y = 0; y < h; y += 1) {
        const idx = (y * w + x) * 4;
        const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
        if (lum < threshold) ink += (threshold - lum) / threshold;
      }
      ink /= h;
      profile[x] = ink;
      if (ink > maxInk) maxInk = ink;
    }
    if (maxInk < 0.002) return null; // 几乎全白，没有可识别的版面

    // 按列做小窗口平滑，避免被单个字的笔画带偏
    const radius = Math.max(2, Math.round(w * 0.008));
    const prefix = new Float64Array(w + 1);
    for (let x = 0; x < w; x += 1) prefix[x + 1] = prefix[x] + profile[x];
    const smooth = new Float64Array(w);
    for (let x = 0; x < w; x += 1) {
      const a = Math.max(0, x - radius);
      const b = Math.min(w - 1, x + radius);
      smooth[x] = (prefix[b + 1] - prefix[a]) / (b - a + 1);
    }

    const lo = Math.max(1, Math.floor(w * Math.min(start, end)));
    const hi = Math.min(w - 2, Math.ceil(w * Math.max(start, end)));
    const picked = [];
    for (let x = lo; x <= hi; x += 1) {
      if (smooth[x] <= smooth[x - 1] && smooth[x] <= smooth[x + 1]) {
        picked.push({ x, r: x / w, sm: smooth[x] });
      }
    }
    if (!picked.length) return null;

    // 合并相邻的候选谷地，保留最低点
    picked.sort((a, b) => a.x - b.x);
    const merged = [];
    for (const item of picked) {
      const last = merged[merged.length - 1];
      if (last && item.r - last.r < 0.012) {
        if (item.sm < last.sm) merged[merged.length - 1] = item;
      } else {
        merged.push(item);
      }
    }

    let minSm = Infinity;
    for (const item of merged) if (item.sm < minSm) minSm = item.sm;
    const pool = merged.filter((item) => item.sm <= minSm + tolerance);
    pool.sort((a, b) => Math.abs(a.r - center) - Math.abs(b.r - center) || a.sm - b.sm);
    const best = pool[0];

    // 从候选点向两侧扩展整片“足够空”的谷底，取谷底中心作为中缝
    const limit = minSm + margin;
    let a = best.x;
    let b = best.x;
    while (a > lo && smooth[a - 1] <= limit) a -= 1;
    while (b < hi && smooth[b + 1] <= limit) b += 1;
    return clampRatio((a + b) / 2 / w);
  }

  function normalizeRotation(rotation) {
    const n = Number(rotation);
    if (!Number.isFinite(n)) return 0;
    return ((Math.round(n / 90) * 90) % 360 + 360) % 360;
  }

  /**
   * 计算“按视觉方向把页面竖切成左右两半”所需的裁切框、输出页面尺寸和旋转角。
   * 坐标以 PDF 页面自身的用户空间为准（即未旋转时的左下角原点）；视觉方向指应用 /Rotate 之后看到的方向。
   * @param {{ x: number, y: number, width: number, height: number }} cropBox 页面的裁切框（CropBox）
   * @param {number} rotation 页面 /Rotate（0 / 90 / 180 / 270）
   * @param {number} ratio 视觉左侧宽度占比（0~1）
   * @returns {{ ratio: number, left: object, right: object }}
   */
  function computeSplitHalves(cropBox, rotation, ratio) {
    const box = cropBox || {};
    const x0 = Number.isFinite(box.x) ? box.x : 0;
    const y0 = Number.isFinite(box.y) ? box.y : 0;
    const W = Number.isFinite(box.width) ? box.width : 0;
    const H = Number.isFinite(box.height) ? box.height : 0;
    if (!(W > 0) || !(H > 0)) throw new Error('页面尺寸无效，无法分割');
    const r = clampRatio(ratio, 0.05, 0.95);
    const rot = normalizeRotation(rotation);
    const x1 = x0 + W;
    const y1 = y0 + H;
    const clean = (n) => Math.round(n * 1e6) / 1e6;

    let left;
    let right;
    if (rot === 0) {
      const cut = clean(x0 + W * r);
      left = { bbox: { left: x0, bottom: y0, right: cut, top: y1 }, size: [clean(W * r), H], rotation: 0 };
      right = { bbox: { left: cut, bottom: y0, right: x1, top: y1 }, size: [clean(W * (1 - r)), H], rotation: 0 };
    } else if (rot === 180) {
      // 视觉左半边 = 原页面右半边（旋转 180° 后左右对调）
      const cut = clean(x0 + W * (1 - r));
      left = { bbox: { left: cut, bottom: y0, right: x1, top: y1 }, size: [clean(W * r), H], rotation: 180 };
      right = { bbox: { left: x0, bottom: y0, right: cut, top: y1 }, size: [clean(W * (1 - r)), H], rotation: 180 };
    } else if (rot === 90) {
      // 顺时针旋转 90° 后，视觉左半边 = 原页面下半边
      const cut = clean(y0 + H * r);
      left = { bbox: { left: x0, bottom: y0, right: x1, top: cut }, size: [W, clean(H * r)], rotation: 90 };
      right = { bbox: { left: x0, bottom: cut, right: x1, top: y1 }, size: [W, clean(H * (1 - r))], rotation: 90 };
    } else {
      // 顺时针旋转 270° 后，视觉左半边 = 原页面上半边
      const cut = clean(y1 - H * r);
      left = { bbox: { left: x0, bottom: cut, right: x1, top: y1 }, size: [W, clean(H * r)], rotation: 270 };
      right = { bbox: { left: x0, bottom: y0, right: x1, top: cut }, size: [W, clean(H * (1 - r))], rotation: 270 };
    }
    return { ratio: r, left, right };
  }

  const api = {
    parsePageRange,
    compactRanges,
    sanitizeFilename,
    clampRatio,
    detectGutterRatio,
    computeSplitHalves,
    SPLIT_MIN,
    SPLIT_MAX,
  };
  root.PdfRange = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
