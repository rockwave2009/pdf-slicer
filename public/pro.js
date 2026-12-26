/*
 * Pro 相关逻辑（不依赖 DOM，浏览器挂到 globalThis.PdfPro，Node 测试可直接 import）：
 *   1. 按目录书签规划拆分区间（支持一级 / 二级 / 全部层级、前置页单独成册）
 *   2. 生成 ZIP 内的文件名（章节名清理、补零编号、重名去重）
 *   3. 把落在某个页面区间内的原书签迁移到拆分后的新 PDF（pdf-lib 低层大纲写入）
 *   4. 免费 / Pro 权限检查
 *   5. 本地授权码验签（ECDSA P-256，公钥内置，私钥由作者自己保管）
 */
(function (root) {
  'use strict';

  const FREE_MAX_SECTIONS = 10;
  const LICENSE_PREFIX = 'PSPRO1';
  // 购买 / 获取授权码的链接；留空时弹窗只显示“购买入口暂未开放”
  const PURCHASE_URL = '';

  // Pro 授权码校验用的 ECDSA P-256 公钥（私钥在作者本机 .license-keys/，不进仓库）
  const LICENSE_PUBLIC_KEY = {
    kty: 'EC',
    crv: 'P-256',
    x: 'G9lts3A39fhZjwK9ihGKyOvh3DnKE-4aSO4YdUJYikA',
    y: '4AeMajzDY27mAJckhYaNqCaShi9nJABECQY7zNtDrrM',
  };

  /* ------------------------------------------------------------------ */
  /* 书签拆分规划                                                        */
  /* ------------------------------------------------------------------ */

  function cleanBookmarkTitle(raw) {
    return String(raw == null ? '' : raw)
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeDepth(value) {
    const n = Number(value);
    if (n === 0 || n === 2) return n;
    return 1;
  }

  function pageRangeLabel(pageStart, pageEnd) {
    const a = Number(pageStart) + 1;
    const b = Number(pageEnd) + 1;
    return pageStart === pageEnd ? `第${a}页` : `第${a}-${b}页`;
  }

  function sectionLabel(section) {
    const title = cleanBookmarkTitle(section && section.title);
    if (title) return title;
    return pageRangeLabel(section ? section.pageStart : 0, section ? section.pageEnd : 0);
  }

  /**
   * 根据目录树算出拆分区间。
   * @param {Array<{title: string, pageIndex: number | null, children?: Array}>} tree 已解析出 0 起始页码的书签树
   * @param {number} pageCount 总页数
   * @param {{ depth?: number, includePreface?: boolean }} [options]
   *        depth: 1 = 只用一级目录，2 = 一级 + 二级，0 = 全部层级
   *        includePreface: 第一个书签之前的页面是否单独成册（默认 true）
   * @returns {Array<{ id: string, title: string, pageStart: number, pageEnd: number, kind: 'preface' | 'bookmark', level: number }>}
   */
  function buildBookmarkSections(tree, pageCount, options = {}) {
    const total = Math.floor(Number(pageCount));
    if (!Number.isFinite(total) || total < 1) return [];
    const depth = normalizeDepth(options.depth);
    const limit = depth === 0 ? Infinity : depth;
    const includePreface = options.includePreface !== false;

    const entries = [];
    let order = 0;
    const walk = (nodes, level) => {
      if (!Array.isArray(nodes) || level > limit) return;
      for (const node of nodes) {
        if (!node) continue;
        const currentOrder = order;
        order += 1;
        const pageIndex = Number.isInteger(node.pageIndex) ? node.pageIndex : -1;
        if (pageIndex >= 0 && pageIndex < total) {
          entries.push({ title: cleanBookmarkTitle(node.title), pageIndex, level, order: currentOrder });
        }
        if (node.children && node.children.length) walk(node.children, level + 1);
      }
    };
    walk(tree, 1);

    // 先按页码排，同一页上优先保留层级更浅、靠前的书签作为拆分起点
    entries.sort((a, b) => a.pageIndex - b.pageIndex || a.level - b.level || a.order - b.order);
    const starts = [];
    for (const entry of entries) {
      if (!starts.length || starts[starts.length - 1].pageIndex !== entry.pageIndex) starts.push(entry);
    }
    if (!starts.length) return [];

    const sections = [];
    if (includePreface && starts[0].pageIndex > 0) {
      sections.push({
        id: 'preface',
        title: '前置页',
        pageStart: 0,
        pageEnd: starts[0].pageIndex - 1,
        kind: 'preface',
        level: 0,
      });
    }
    for (let i = 0; i < starts.length; i += 1) {
      const start = starts[i];
      const pageEnd = i + 1 < starts.length ? starts[i + 1].pageIndex - 1 : total - 1;
      if (pageEnd < start.pageIndex) continue;
      sections.push({
        id: `bm-${start.order}`,
        title: start.title,
        pageStart: start.pageIndex,
        pageEnd,
        kind: 'bookmark',
        level: start.level,
      });
    }
    return sections;
  }

  function buildBookmarkFilenames(sections, options = {}) {
    const sanitize = typeof options.sanitize === 'function'
      ? options.sanitize
      : (input) => String(input == null ? '' : input).replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '');
    const list = Array.isArray(sections) ? sections : [];
    const pad = Math.max(2, String(list.length).length);
    const used = new Set();
    let seq = 0;

    return list.map((section) => {
      let number;
      if (section && section.kind === 'preface') {
        number = '00';
      } else {
        seq += 1;
        number = String(seq).padStart(pad, '0');
      }
      let rawTitle = cleanBookmarkTitle(section && section.title);
      if (!rawTitle) rawTitle = pageRangeLabel(section ? section.pageStart : 0, section ? section.pageEnd : 0);
      const safe = sanitize(rawTitle) || pageRangeLabel(section ? section.pageStart : 0, section ? section.pageEnd : 0).replace(/[\\/:*?"<>|]/g, '_');
      let base = `${number}_${safe}`;
      const chars = Array.from(base);
      if (chars.length > 100) base = chars.slice(0, 100).join('').replace(/[. ]+$/g, '');
      let candidate = `${base}.pdf`;
      let n = 2;
      // Windows / macOS 默认文件系统大小写不敏感，去重时按小写比较
      while (used.has(candidate.toLowerCase())) {
        candidate = `${base}_${n}.pdf`;
        n += 1;
      }
      used.add(candidate.toLowerCase());
      return candidate;
    });
  }

  /**
   * 把整份文档的书签树裁到 [startPage, endPage] 区间内，并把页码换算成相对区间起点的 0 起始页码。
   * 父书签不在区间内时，保留命中区间的后代并提升层级。
   */
  function outlineForRange(tree, startPage, endPage) {
    const start = Math.floor(Number(startPage));
    const end = Math.floor(Number(endPage));
    const convert = (nodes) => {
      const out = [];
      if (!Array.isArray(nodes)) return out;
      for (const node of nodes) {
        if (!node) continue;
        const kids = convert(node.children);
        const p = Number.isInteger(node.pageIndex) ? node.pageIndex : -1;
        if (p >= start && p <= end) {
          out.push({ title: cleanBookmarkTitle(node.title), pageIndex: p - start, children: kids });
        } else {
          out.push(...kids);
        }
      }
      return out;
    };
    return convert(tree);
  }

  /**
   * 给 pdf-lib 生成的 PDF 写入书签大纲（pdf-lib 没有高层 API，这里直接写 /Outlines 对象）。
   * @param {object} pdfDoc pdf-lib 的 PDFDocument
   * @param {Array<{title: string, pageIndex: number, children?: Array}>} nodes 页码相对于 pdfDoc
   * @param {object} [pdfLib] 传入 PDFLib（浏览器里可省略，默认取 globalThis.PDFLib）
   * @returns {boolean} 是否写入了大纲
   */
  function writeOutline(pdfDoc, nodes, pdfLib) {
    const lib = pdfLib || (typeof root !== 'undefined' ? root.PDFLib : null);
    if (!lib || !pdfDoc || !Array.isArray(nodes) || !nodes.length) return false;
    const { PDFName, PDFHexString, PDFNumber } = lib;
    const pages = pdfDoc.getPages();
    if (!pages.length) return false;
    const { context, catalog } = pdfDoc;
    if (!context || !catalog) return false;

    const sanitizeNodes = (list) => {
      const out = [];
      if (!Array.isArray(list)) return out;
      for (const node of list) {
        if (!node) continue;
        const kids = sanitizeNodes(node.children);
        const p = Number.isFinite(node.pageIndex) ? Math.floor(node.pageIndex) : -1;
        if (p >= 0 && p < pages.length) {
          out.push({
            title: cleanBookmarkTitle(node.title) || '未命名书签',
            pageIndex: p,
            children: kids,
          });
        } else {
          out.push(...kids);
        }
      }
      return out;
    };

    const clean = sanitizeNodes(nodes);
    if (!clean.length) return false;

    const outlinesRef = context.nextRef();
    const outlinesDict = context.obj({ Type: 'Outlines' });
    context.assign(outlinesRef, outlinesDict);

    const buildLevel = (list, parentRef) => {
      const refs = list.map(() => context.nextRef());
      let total = 0;
      list.forEach((node, index) => {
        const ref = refs[index];
        const dict = context.obj({
          Title: PDFHexString.fromText(node.title),
          Parent: parentRef,
          Dest: [pages[node.pageIndex].ref, PDFName.of('Fit')],
        });
        context.assign(ref, dict);
        if (index > 0) dict.set(PDFName.of('Prev'), refs[index - 1]);
        if (index < list.length - 1) dict.set(PDFName.of('Next'), refs[index + 1]);
        total += 1;
        if (node.children.length) {
          const kids = buildLevel(node.children, ref);
          dict.set(PDFName.of('First'), kids.first);
          dict.set(PDFName.of('Last'), kids.last);
          dict.set(PDFName.of('Count'), PDFNumber.of(kids.total));
          total += kids.total;
        }
      });
      return { first: refs[0], last: refs[refs.length - 1], total };
    };

    const built = buildLevel(clean, outlinesRef);
    outlinesDict.set(PDFName.of('First'), built.first);
    outlinesDict.set(PDFName.of('Last'), built.last);
    outlinesDict.set(PDFName.of('Count'), PDFNumber.of(built.total));
    catalog.set(PDFName.of('Outlines'), outlinesRef);
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* 免费 / Pro 权限检查                                                 */
  /* ------------------------------------------------------------------ */

  /**
   * @param {{ selectedCount: number, depth?: number, keepOutline?: boolean }} plan
   * @param {boolean} isPro
   * @returns {{ ok: boolean, issues: Array<{ code: string, message: string, requiresPro: boolean }> }}
   */
  function evaluateBookmarkPlan(plan, isPro) {
    const selectedCount = Math.max(0, Math.floor(Number(plan && plan.selectedCount) || 0));
    const depth = normalizeDepth(plan && plan.depth);
    const keepOutline = !!(plan && plan.keepOutline);
    const issues = [];
    if (selectedCount < 1) {
      issues.push({ code: 'empty', message: '请至少勾选一个要拆分的章节', requiresPro: false });
    }
    if (!isPro) {
      if (depth !== 1) {
        issues.push({ code: 'depth', message: '按二级或全部层级拆分需要 Pro', requiresPro: true });
      }
      if (selectedCount > FREE_MAX_SECTIONS) {
        issues.push({
          code: 'count',
          message: `免费版一次最多拆 ${FREE_MAX_SECTIONS} 份（当前已选 ${selectedCount} 份）：取消勾选一些，或解锁 Pro 不限份数`,
          requiresPro: true,
        });
      }
      if (keepOutline) {
        issues.push({ code: 'outline', message: '保留每份文件的原书签大纲需要 Pro', requiresPro: true });
      }
    }
    return { ok: issues.length === 0, issues };
  }

  /* ------------------------------------------------------------------ */
  /* 本地授权码校验（ECDSA P-256 / SHA-256）                              */
  /* ------------------------------------------------------------------ */

  function normalizeLicenseCode(code) {
    return String(code == null ? '' : code).replace(/[\s\u200b-\u200d\ufeff]+/g, '');
  }

  function base64UrlToBytes(text) {
    let b64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
    b64 += '='.repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  /**
   * 校验授权码。授权码格式：PSPRO1.<payload 的 base64url>.<ECDSA 签名的 base64url>。
   * @param {string} code
   * @param {{ crypto?: object, publicKey?: object, now?: number }} [options] 供测试注入
   * @returns {Promise<{ valid: boolean, payload?: object, code?: string, error?: string }>}
   */
  async function verifyLicense(code, options = {}) {
    const normalized = normalizeLicenseCode(code);
    if (!normalized) return { valid: false, error: '请粘贴授权码' };
    const parts = normalized.split('.');
    if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX) {
      return { valid: false, error: '授权码格式不正确，请确认已完整复制' };
    }
    const payloadPart = parts[1];
    const sigPart = parts[2];
    if (!/^[A-Za-z0-9_-]+$/.test(payloadPart) || !/^[A-Za-z0-9_-]+$/.test(sigPart)) {
      return { valid: false, error: '授权码格式不正确，请确认已完整复制' };
    }

    let payloadBytes;
    let sigBytes;
    try {
      payloadBytes = base64UrlToBytes(payloadPart);
      sigBytes = base64UrlToBytes(sigPart);
    } catch {
      return { valid: false, error: '授权码格式不正确，请确认已完整复制' };
    }

    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    } catch {
      return { valid: false, error: '授权码内容无法识别' };
    }

    const cryptoObj = options.crypto || root.crypto;
    if (!cryptoObj || !cryptoObj.subtle) {
      return { valid: false, error: '当前浏览器环境无法校验授权码（需要通过 localhost 或 HTTPS 打开）' };
    }
    try {
      const key = await cryptoObj.subtle.importKey(
        'jwk',
        options.publicKey || LICENSE_PUBLIC_KEY,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      );
      const ok = await cryptoObj.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sigBytes, payloadBytes);
      if (!ok) return { valid: false, error: '授权码无效或已被修改' };
    } catch {
      return { valid: false, error: '授权码无效或已被修改' };
    }

    if (!payload || payload.v !== 1 || payload.tier !== 'pro') {
      return { valid: false, error: '这份授权码不适用于 Pro' };
    }
    const nowMs = Number.isFinite(options.now) ? options.now : Date.now();
    if (payload.exp != null) {
      const exp = Number(payload.exp);
      if (Number.isFinite(exp) && exp > 0 && nowMs > exp * 1000) {
        return { valid: false, error: '授权码已过期' };
      }
    }
    return { valid: true, payload, code: normalized };
  }

  const api = {
    FREE_MAX_SECTIONS,
    LICENSE_PREFIX,
    LICENSE_PUBLIC_KEY,
    PURCHASE_URL,
    cleanBookmarkTitle,
    normalizeDepth,
    pageRangeLabel,
    sectionLabel,
    buildBookmarkSections,
    buildBookmarkFilenames,
    outlineForRange,
    writeOutline,
    evaluateBookmarkPlan,
    normalizeLicenseCode,
    verifyLicense,
  };
  root.PdfPro = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
