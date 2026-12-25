/*
 * PDF 页面截取器 —— 浏览器端交互逻辑
 *
 * 流程：
 *   1. 读取 File（只在内存里，不上传）→ PDF.js 解析并渲染缩略图
 *   2. 用户在缩略图或页码输入框里选择页面
 *   3. 导出时用 pdf-lib 复制页面，生成新 PDF；拆分模式用 fflate 打成 ZIP
 *   4. 开启「每页左右切成两页」时，按 CropBox / 旋转角算出视觉左右两半，
 *      用 pdf-lib embedPage 做矢量裁剪后分别嵌入新页面
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const MAX_FILE_SIZE = 500 * 1024 * 1024;
  const THUMB_MAX_WIDTH = 440;
  const THUMB_MAX_HEIGHT = 600;
  const RENDER_CONCURRENCY = Math.min(3, Math.max(2, (navigator.hardwareConcurrency || 4) - 2));

  const ICONS = {
    success: '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="8" stroke="currentColor" stroke-width="1.6"/><path d="m6.4 10.2 2.4 2.4 4.8-5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    error: '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="8" stroke="currentColor" stroke-width="1.6"/><path d="M10 5.8v4.9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="10" cy="13.8" r="1.05" fill="currentColor"/></svg>',
    info: '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="8" stroke="currentColor" stroke-width="1.6"/><path d="M10 9v5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="10" cy="6.2" r="1.05" fill="currentColor"/></svg>',
  };

  const CHECK_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="m3.6 8.4 2.8 2.8 6-6.4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const SPLIT_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M5.6 3.4 2.4 8l3.2 4.6M10.4 3.4 13.6 8l-3.2 4.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  const els = {
    emptyView: $('empty-view'),
    workspace: $('workspace'),
    pickBtn: $('pick-btn'),
    dropBtn: $('drop-button'),
    changeFileBtn: $('change-file-btn'),
    fileInput: $('file-input'),
    fileName: $('file-name'),
    fileMeta: $('file-meta'),
    rangeInput: $('range-input'),
    rangeRow: document.querySelector('.range-row'),
    rangeError: $('range-error'),
    applyRangeBtn: $('apply-range-btn'),
    quickActions: document.querySelector('.quick-actions'),
    selectedCount: $('selected-count'),
    totalCount: $('total-count'),
    selectedRanges: $('selected-ranges'),
    selectionBox: document.querySelector('.selection-box'),
    modeRadios: Array.from(document.querySelectorAll('input[name="export-mode"]')),
    splitBox: $('split-box'),
    splitToggle: $('split-toggle'),
    splitControls: $('split-controls'),
    splitSlider: $('split-slider'),
    splitSliderValue: $('split-slider-value'),
    splitAutoBtn: $('split-auto-btn'),
    splitCenterBtn: $('split-center-btn'),
    filenameInput: $('filename-input'),
    filenameExt: $('filename-ext'),
    exportHint: $('export-hint'),
    exportBtn: $('export-btn'),
    exportBtnLabel: $('export-btn-label'),
    onlySelected: $('only-selected'),
    pagesGrid: $('pages-grid'),
    onlySelectedEmpty: $('only-selected-empty'),
    dropOverlay: $('drop-overlay'),
    busyOverlay: $('busy-overlay'),
    busyTitle: $('busy-title'),
    busyDetail: $('busy-detail'),
    toastRegion: $('toast-region'),
  };

  const RangeTool = globalThis.PdfRange;
  const PDFLib = globalThis.PDFLib;
  const pdfjsLib = globalThis.pdfjsLib;
  const fflateLib = globalThis.fflate;

  const state = {
    file: null,
    buffer: null,
    fileBase: '',
    exportStem: '',
    fileName: '',
    fileSize: 0,
    pdfDoc: null,
    loadingTask: null,
    pageCount: 0,
    cards: [],
    selected: new Set(),
    anchor: null,
    mode: 'merge',
    defaultMergeName: '',
    defaultSplitName: '',
    defaultMergeSplitName: '',
    defaultSplitSplitName: '',
    exportNameTouched: false,
    exporting: false,
    splitWorking: false,
    splitEnabled: false,
    splitAuto: new Map(),
    splitManual: new Map(),
    splitDrag: null,
    onlySelected: false,
    loadToken: 0,
    lastDownload: null,
  };

  const renderState = {
    epoch: 0,
    queue: [],
    requested: new Set(),
    active: 0,
    activeTasks: new Map(),
    observer: null,
  };

  let pendingLoadTask = null;

  /* ------------------------------------------------------------------ */
  /* 小工具                                                              */
  /* ------------------------------------------------------------------ */

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB'];
    let value = n / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    const digits = value >= 100 ? 0 : 1;
    return `${value.toFixed(digits)} ${units[unit]}`;
  }

  function isPdfFile(file) {
    if (!file) return false;
    return file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
  }

  function baseNameOf(fileName) {
    return String(fileName || '').replace(/\.pdf$/i, '') || 'PDF';
  }

  function showBusy(title, detail) {
    els.busyTitle.textContent = title;
    els.busyDetail.textContent = detail || '请稍候';
    els.busyOverlay.hidden = false;
  }

  function hideBusy() {
    els.busyOverlay.hidden = true;
  }

  function dismissToast(el) {
    if (!el || !el.isConnected || el.classList.contains('is-leaving')) return;
    el.classList.add('is-leaving');
    window.setTimeout(() => el.remove(), 190);
  }

  function clearToasts() {
    Array.from(els.toastRegion.children).forEach((el) => {
      if (typeof el._dismiss === 'function') el._dismiss();
      else el.remove();
    });
  }

  /**
   * @param {string} message
   * @param {'success'|'error'|'info'} [type]
   * @param {{ duration?: number, action?: { label: string, onClick: () => void } }} [options]
   */
  function showToast(message, type = 'success', options = {}) {
    while (els.toastRegion.children.length >= 3) els.toastRegion.firstElementChild.remove();

    const el = document.createElement('div');
    el.className = `toast is-${type}`;
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');

    const icon = document.createElement('span');
    icon.className = 'toast-icon';
    icon.innerHTML = ICONS[type] || ICONS.info;

    const text = document.createElement('span');
    text.className = 'toast-message';
    text.textContent = message;

    el.append(icon, text);

    const baseDuration = options.duration ?? (type === 'error' ? 7000 : 5000);
    let timer = null;
    const dismiss = () => {
      if (timer) window.clearTimeout(timer);
      dismissToast(el);
    };
    const arm = (ms) => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(dismiss, ms);
    };

    if (options.action) {
      const actionBtn = document.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = 'toast-action';
      actionBtn.textContent = options.action.label;
      actionBtn.addEventListener('click', () => {
        try {
          options.action.onClick();
        } finally {
          dismiss();
        }
      });
      el.append(actionBtn);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', '关闭提示');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', dismiss);
    el.append(closeBtn);

    el._dismiss = dismiss;
    els.toastRegion.append(el);
    arm(baseDuration);
    el.addEventListener('mouseenter', () => {
      if (timer) window.clearTimeout(timer);
    });
    el.addEventListener('mouseleave', () => arm(2200));
  }

  function clearLastDownload() {
    if (state.lastDownload) {
      try {
        URL.revokeObjectURL(state.lastDownload.url);
      } catch {
        /* ignore */
      }
      state.lastDownload = null;
    }
  }

  function triggerDownload(url, filename) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  /* ------------------------------------------------------------------ */
  /* 导出按钮 / 模式                                                     */
  /* ------------------------------------------------------------------ */

  function defaultExportName() {
    if (state.mode === 'split') {
      return state.splitEnabled ? state.defaultSplitSplitName : state.defaultSplitName;
    }
    return state.splitEnabled ? state.defaultMergeSplitName : state.defaultMergeName;
  }

  function syncExportUI() {
    const split = state.mode === 'split';
    const cut = state.splitEnabled;
    const count = state.selected.size;
    const outCount = cut ? count * 2 : count;
    const busy = state.exporting || state.splitWorking;

    els.exportBtn.disabled = busy || count === 0;
    els.exportBtn.classList.toggle('is-busy', busy);
    els.exportBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
    if (state.exporting) {
      els.exportBtnLabel.textContent = split ? '正在打包…' : '正在导出…';
    } else if (state.splitWorking) {
      els.exportBtnLabel.textContent = '正在识别中缝…';
    } else if (split) {
      els.exportBtnLabel.textContent = '打包导出 ZIP';
    } else {
      els.exportBtnLabel.textContent = cut && count > 0 ? `导出 ${outCount} 页 PDF` : '导出新 PDF';
    }
    els.filenameExt.textContent = split ? '.zip' : '.pdf';
    if (split) {
      els.exportHint.textContent = cut
        ? '每页的左、右两半各生成一个独立 PDF，再打包成一个 ZIP 压缩包。'
        : '每页生成一个独立 PDF，再打包成一个 ZIP 压缩包。';
    } else {
      els.exportHint.textContent = cut
        ? '每页切成左、右两页，按“第 1 页左 → 第 1 页右 → 第 2 页左…”合并。'
        : '只包含选中的页面，保持原来的先后顺序。';
    }

    els.splitControls.hidden = !cut;
    els.splitBox.classList.toggle('is-on', cut);
    els.pagesGrid.classList.toggle('is-splitting', cut);
    els.splitAutoBtn.disabled = busy || state.pageCount === 0;
    els.splitCenterBtn.disabled = busy || state.pageCount === 0;
    updateSplitSliderSummary();
  }

  // 文件名还是自动生成的名字时，跟着模式 / 分割开关一起换；用户改过就保留
  function syncDefaultExportName(previousDefault) {
    const nextDefault = defaultExportName();
    if (!state.exportNameTouched || els.filenameInput.value.trim() === previousDefault) {
      els.filenameInput.value = nextDefault;
      state.exportNameTouched = false;
    }
  }

  function setMode(mode) {
    if (mode !== 'merge' && mode !== 'split') return;
    if (mode === state.mode) return;

    const previousDefault = defaultExportName();
    state.mode = mode;
    syncDefaultExportName(previousDefault);
    syncExportUI();
  }

  function setSplitEnabled(enabled) {
    if (enabled === state.splitEnabled) return;
    const previousDefault = defaultExportName();
    state.splitEnabled = enabled;
    if (els.splitToggle.checked !== enabled) els.splitToggle.checked = enabled;
    syncDefaultExportName(previousDefault);
    syncExportUI();
    refreshAllSplitUI();
  }

  /* ------------------------------------------------------------------ */
  /* 页码选择                                                            */
  /* ------------------------------------------------------------------ */

  function showRangeError(message) {
    els.rangeError.textContent = message;
    els.rangeError.hidden = false;
    els.rangeRow.classList.add('is-invalid');
    els.rangeInput.setAttribute('aria-invalid', 'true');
  }

  function clearRangeError() {
    els.rangeError.hidden = true;
    els.rangeError.textContent = '';
    els.rangeRow.classList.remove('is-invalid');
    els.rangeInput.removeAttribute('aria-invalid');
  }

  function syncOnlySelectedEmpty() {
    const nothingToShow = state.onlySelected && state.selected.size === 0 && state.pageCount > 0;
    els.onlySelectedEmpty.hidden = !nothingToShow;
    els.pagesGrid.hidden = nothingToShow;
  }

  function renderSelection({ syncInput = true } = {}) {
    const selected = state.selected;
    for (let i = 0; i < state.cards.length; i += 1) {
      const card = state.cards[i];
      const isSelected = selected.has(i);
      card.classList.toggle('is-selected', isSelected);
      card.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      card.setAttribute('aria-label', `第 ${i + 1} 页，${isSelected ? '已选中' : '未选中'}`);
    }

    const ranges = RangeTool.compactRanges(Array.from(selected, (i) => i + 1));
    els.selectedCount.textContent = String(selected.size);
    els.totalCount.textContent = String(state.pageCount);
    els.selectedRanges.textContent = selected.size ? `第 ${ranges} 页` : '尚未选择页面';
    els.selectionBox.classList.toggle('has-selection', selected.size > 0);

    if (syncInput) {
      els.rangeInput.value = ranges;
      clearRangeError();
    }
    syncExportUI();
    syncOnlySelectedEmpty();
  }

  function applyRangeInput() {
    if (!state.pageCount) return;
    const result = RangeTool.parsePageRange(els.rangeInput.value, state.pageCount);
    if (result.error) {
      showRangeError(result.error);
      return;
    }
    state.selected = new Set(result.pages.map((p) => p - 1));
    state.anchor = result.pages.length ? result.pages[0] - 1 : null;
    renderSelection();
  }

  function runQuickAction(action) {
    if (!state.pageCount) return;
    const all = Array.from({ length: state.pageCount }, (_, i) => i);
    if (action === 'all') state.selected = new Set(all);
    else if (action === 'invert') state.selected = new Set(all.filter((i) => !state.selected.has(i)));
    else if (action === 'none') state.selected = new Set();
    else return;
    state.anchor = null;
    renderSelection();
  }

  function handleCardClick(event) {
    if (event.target.closest && event.target.closest('.split-line')) return;
    const card = event.target.closest ? event.target.closest('.page-card') : null;
    if (!card || !els.pagesGrid.contains(card)) return;
    const index = Number(card.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= state.pageCount) return;

    const selected = state.selected;
    if (event.shiftKey && state.anchor !== null) {
      const anchor = state.anchor;
      const shouldSelect = selected.has(anchor);
      const start = Math.min(anchor, index);
      const end = Math.max(anchor, index);
      for (let i = start; i <= end; i += 1) {
        if (shouldSelect) selected.add(i);
        else selected.delete(i);
      }
    } else {
      if (selected.has(index)) selected.delete(index);
      else selected.add(index);
      state.anchor = index;
    }
    renderSelection();
  }

  function updateOnlySelected() {
    state.onlySelected = els.onlySelected.checked;
    els.pagesGrid.classList.toggle('only-selected', state.onlySelected);
    syncOnlySelectedEmpty();
  }

  /* ------------------------------------------------------------------ */
  /* 左右分割：中缝识别、缩略图分割线、逐页微调                            */
  /* ------------------------------------------------------------------ */

  function getPageRatio(index) {
    const manual = state.splitManual.get(index);
    if (manual !== undefined) return manual;
    const auto = state.splitAuto.get(index);
    if (auto !== undefined) return auto;
    return 0.5;
  }

  function updateSplitSliderSummary() {
    if (!els.splitSlider) return;
    const selected = Array.from(state.selected);
    if (!selected.length) {
      els.splitSlider.disabled = true;
      els.splitSlider.value = '50';
      els.splitSliderValue.textContent = '—';
      els.splitSlider.setAttribute('aria-valuetext', '尚未选择页面');
      return;
    }
    els.splitSlider.disabled = state.exporting || state.splitWorking;
    let sum = 0;
    let uniform = true;
    let first = null;
    for (const index of selected) {
      const pct = Math.round(getPageRatio(index) * 100);
      sum += pct;
      if (first === null) first = pct;
      else if (pct !== first) uniform = false;
    }
    els.splitSlider.value = String(uniform ? first : Math.round(sum / selected.length));
    els.splitSliderValue.textContent = uniform ? `${first}%` : '各页不同';
    els.splitSlider.setAttribute(
      'aria-valuetext',
      uniform ? `左侧宽度 ${first}%` : '所选页面的分割线各不相同',
    );
  }

  function updateOverlayGeometry(index) {
    const card = state.cards[index];
    const paper = card ? card.querySelector('.page-paper') : null;
    const overlay = paper ? paper.querySelector('.split-overlay') : null;
    if (!overlay) return;
    const canvas = paper.querySelector('.page-canvas');
    if (!canvas || !canvas.width || !canvas.height || paper.classList.contains('is-error')) {
      overlay.hidden = true;
      return;
    }
    // 缩略图按 object-fit: contain 放在 3:4 的卡片里，分割线只覆盖实际画出的页面区域
    const paperAspect = 3 / 4;
    const canvasAspect = canvas.width / canvas.height;
    let widthPct;
    let heightPct;
    if (canvasAspect >= paperAspect) {
      widthPct = 100;
      heightPct = (paperAspect / canvasAspect) * 100;
    } else {
      heightPct = 100;
      widthPct = (canvasAspect / paperAspect) * 100;
    }
    overlay.style.left = `${((100 - widthPct) / 2).toFixed(3)}%`;
    overlay.style.top = `${((100 - heightPct) / 2).toFixed(3)}%`;
    overlay.style.width = `${widthPct.toFixed(3)}%`;
    overlay.style.height = `${heightPct.toFixed(3)}%`;
    overlay.hidden = false;
  }

  function refreshSplitPage(index) {
    const card = state.cards[index];
    if (!card) return;
    const ratio = getPageRatio(index);
    const manual = state.splitManual.has(index);
    const overlay = card.querySelector('.split-overlay');
    if (overlay) overlay.style.setProperty('--split', (ratio * 100).toFixed(2));
    const leftPct = Math.round(ratio * 100);
    const rightPct = 100 - leftPct;
    card.dataset.splitRatio = ratio.toFixed(4);
    card.dataset.splitSource = manual ? 'manual' : 'auto';
    const info = card.querySelector('.page-split-info');
    if (info) {
      info.hidden = !state.splitEnabled;
      info.textContent = manual
        ? `手动 · 左 ${leftPct}% · 右 ${rightPct}%`
        : `左 ${leftPct}% · 右 ${rightPct}%`;
      info.classList.toggle('is-manual', manual);
      info.title = manual
        ? '已手动调整；双击缩略图上的分割线可恢复自动'
        : '已自动寻找中缝；可拖动缩略图上的分割线微调';
    }
  }

  function refreshAllSplitUI() {
    for (let i = 0; i < state.cards.length; i += 1) refreshSplitPage(i);
    updateSplitSliderSummary();
  }

  function detectGutterFromCanvas(canvas) {
    if (!canvas || !canvas.width || !canvas.height) return null;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
      return RangeTool.detectGutterRatio(image);
    } catch (err) {
      console.warn('[pdf-slicer] 读取缩略图像素失败，跳过中缝识别', err);
      return null;
    }
  }

  async function renderPageOffscreenForDetect(pageIndex) {
    const doc = state.pdfDoc;
    if (!doc) throw new Error('文档尚未载入');
    const page = await doc.getPage(pageIndex + 1);
    const baseViewport = page.getViewport({ scale: 1 });
    const scale = Math.min(THUMB_MAX_WIDTH / baseViewport.width, THUMB_MAX_HEIGHT / baseViewport.height);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('浏览器无法创建画布');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport, background: '#ffffff' }).promise;
    return canvas;
  }

  function storeAutoRatioFromCanvas(index, canvas, { force = false } = {}) {
    if (!force && state.splitAuto.has(index)) return state.splitAuto.get(index);
    const detected = detectGutterFromCanvas(canvas);
    const ratio = detected == null ? 0.5 : detected;
    state.splitAuto.set(index, ratio);
    return ratio;
  }

  async function ensureAutoRatioFromPage(index) {
    if (state.splitAuto.has(index)) return state.splitAuto.get(index);
    const token = state.loadToken;
    try {
      const canvas = await renderPageOffscreenForDetect(index);
      if (token !== state.loadToken) return 0.5;
      if (!state.splitAuto.has(index)) {
        const detected = detectGutterFromCanvas(canvas);
        state.splitAuto.set(index, detected == null ? 0.5 : detected);
      }
      canvas.width = 0;
      canvas.height = 0;
      refreshSplitPage(index);
      updateSplitSliderSummary();
      return state.splitAuto.get(index);
    } catch (err) {
      console.warn(`[pdf-slicer] 第 ${index + 1} 页中缝识别失败，回退到 50%`, err);
      if (token === state.loadToken && !state.splitAuto.has(index)) state.splitAuto.set(index, 0.5);
      refreshSplitPage(index);
      updateSplitSliderSummary();
      return 0.5;
    }
  }

  function setManualRatio(index, ratio) {
    if (!Number.isInteger(index) || index < 0 || index >= state.pageCount) return;
    const value = Math.round(RangeTool.clampRatio(ratio) * 10000) / 10000;
    state.splitManual.set(index, value);
    refreshSplitPage(index);
    updateSplitSliderSummary();
  }

  function resetSplitPageToAuto(index) {
    if (!Number.isInteger(index) || index < 0 || index >= state.pageCount) return;
    state.splitManual.delete(index);
    refreshSplitPage(index);
    updateSplitSliderSummary();
    if (!state.splitAuto.has(index)) ensureAutoRatioFromPage(index);
  }

  async function redetectAllGutters() {
    if (!state.pdfDoc || state.exporting || state.splitWorking) return;
    const token = state.loadToken;
    state.splitWorking = true;
    syncExportUI();
    showBusy('正在识别每页中缝…', `共 ${state.pageCount} 页，请稍候`);
    await yieldToBrowser();
    const nextAuto = new Map();
    try {
      for (let i = 0; i < state.pageCount; i += 1) {
        if (token !== state.loadToken) return;
        const card = state.cards[i];
        let canvas = card ? card.querySelector('.page-canvas') : null;
        let ratio = canvas ? detectGutterFromCanvas(canvas) : null;
        if (ratio == null && !canvas) {
          const offscreen = await renderPageOffscreenForDetect(i);
          ratio = detectGutterFromCanvas(offscreen);
          offscreen.width = 0;
          offscreen.height = 0;
        }
        nextAuto.set(i, ratio == null ? 0.5 : ratio);
        if (i % 3 === 2) await yieldToBrowser();
      }
      if (token !== state.loadToken) return;
      state.splitAuto = nextAuto;
      state.splitManual.clear();
      refreshAllSplitUI();
      showToast('已重新识别每页中缝，仍可在缩略图上拖动微调。', 'info', { duration: 3600 });
    } catch (err) {
      console.warn('[pdf-slicer] 自动识别中缝失败', err);
      if (token === state.loadToken) showToast('自动识别中缝时出了点问题，已保留原来的分割线。', 'error');
    } finally {
      if (token === state.loadToken) {
        state.splitWorking = false;
        hideBusy();
        syncExportUI();
        refreshAllSplitUI();
      }
    }
  }

  function resetAllSplitsToCenter() {
    if (!state.pdfDoc || state.exporting || state.splitWorking) return;
    state.splitManual.clear();
    const nextAuto = new Map();
    for (let i = 0; i < state.pageCount; i += 1) nextAuto.set(i, 0.5);
    state.splitAuto = nextAuto;
    refreshAllSplitUI();
    showToast('所有页面的分割线已重置到 50%。', 'info', { duration: 3000 });
  }

  function updateRatioFromPointer(event, overlay, index) {
    const rect = overlay.getBoundingClientRect();
    if (!rect || !(rect.width > 0)) return;
    const ratio = (event.clientX - rect.left) / rect.width;
    setManualRatio(index, ratio);
  }

  function handleSplitPointerDown(event) {
    if (!state.splitEnabled || state.exporting || state.splitWorking) return;
    const line = event.target && event.target.closest ? event.target.closest('.split-line') : null;
    if (!line) return;
    if (event.button !== undefined && event.button !== 0) return;
    const card = line.closest('.page-card');
    const overlay = line.closest('.split-overlay');
    if (!card || !overlay || !els.pagesGrid.contains(card)) return;
    const index = Number(card.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= state.pageCount) return;

    event.preventDefault();
    event.stopPropagation();
    try {
      line.setPointerCapture(event.pointerId);
    } catch {
      /* 某些浏览器不支持指针捕获也能继续拖动 */
    }
    state.splitDrag = { pointerId: event.pointerId, index, overlay, target: line };
    const paper = overlay.closest('.page-paper');
    if (paper) paper.classList.add('is-split-dragging');
    updateRatioFromPointer(event, overlay, index);
  }

  function handleSplitPointerMove(event) {
    const drag = state.splitDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    updateRatioFromPointer(event, drag.overlay, drag.index);
  }

  function endSplitDrag(event) {
    const drag = state.splitDrag;
    if (!drag) return;
    if (event && event.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
    state.splitDrag = null;
    const paper = drag.overlay.closest('.page-paper');
    if (paper) paper.classList.remove('is-split-dragging');
    try {
      if (drag.target.hasPointerCapture && drag.target.hasPointerCapture(drag.pointerId)) {
        drag.target.releasePointerCapture(drag.pointerId);
      }
    } catch {
      /* ignore */
    }
  }

  function handleSplitDoubleClick(event) {
    if (!state.splitEnabled) return;
    const line = event.target && event.target.closest ? event.target.closest('.split-line') : null;
    if (!line) return;
    const card = line.closest('.page-card');
    if (!card) return;
    const index = Number(card.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= state.pageCount) return;
    event.preventDefault();
    event.stopPropagation();
    endSplitDrag();
    resetSplitPageToAuto(index);
  }

  /* ------------------------------------------------------------------ */
  /* 缩略图懒加载渲染                                                    */
  /* ------------------------------------------------------------------ */

  function enqueueRender(index, epoch) {
    if (epoch !== renderState.epoch) return;
    if (renderState.requested.has(index)) return;
    renderState.requested.add(index);
    renderState.queue.push({ index, epoch });
    pumpRenderQueue();
  }

  function pumpRenderQueue() {
    while (renderState.active < RENDER_CONCURRENCY && renderState.queue.length) {
      const job = renderState.queue.shift();
      if (job.epoch !== renderState.epoch) continue;
      renderState.active += 1;
      renderThumbnail(job.index, job.epoch).finally(() => {
        renderState.active -= 1;
        pumpRenderQueue();
      });
    }
  }

  async function renderThumbnail(index, epoch) {
    const doc = state.pdfDoc;
    const card = state.cards[index];
    const paper = card ? card.querySelector('.page-paper') : null;
    if (!doc || !paper) return;

    try {
      const page = await doc.getPage(index + 1);
      if (epoch !== renderState.epoch) return;

      const baseViewport = page.getViewport({ scale: 1 });
      const scale = Math.min(THUMB_MAX_WIDTH / baseViewport.width, THUMB_MAX_HEIGHT / baseViewport.height);
      const viewport = page.getViewport({ scale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      canvas.className = 'page-canvas';
      canvas.setAttribute('aria-hidden', 'true');

      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) throw new Error('浏览器无法创建画布');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const task = page.render({ canvasContext: ctx, viewport, background: '#ffffff' });
      renderState.activeTasks.set(index, task);
      try {
        await task.promise;
      } finally {
        if (renderState.activeTasks.get(index) === task) renderState.activeTasks.delete(index);
      }
      if (epoch !== renderState.epoch) return;

      const oldCanvas = paper.querySelector('.page-canvas');
      if (oldCanvas) oldCanvas.remove();
      paper.prepend(canvas);
      paper.classList.remove('is-error');
      paper.classList.add('is-rendered');
      updateOverlayGeometry(index);
      if (!state.splitAuto.has(index)) storeAutoRatioFromCanvas(index, canvas);
      refreshSplitPage(index);
    } catch (err) {
      if (epoch !== renderState.epoch) return;
      if (err && (err.name === 'RenderingCancelledException' || /cancel/i.test(String(err.message || '')))) return;
      console.warn(`[pdf-slicer] 第 ${index + 1} 页缩略图渲染失败`, err);
      if (paper) {
        paper.classList.remove('is-rendered');
        paper.classList.add('is-error');
        updateOverlayGeometry(index);
      }
    }
  }

  function buildGrid(pageCount) {
    const fragment = document.createDocumentFragment();
    const cards = [];
    for (let i = 0; i < pageCount; i += 1) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'page-card';
      card.dataset.index = String(i);
      card.setAttribute('aria-pressed', 'false');
      card.setAttribute('aria-label', `第 ${i + 1} 页，未选中`);
      card.innerHTML =
        '<span class="page-paper">' +
          '<span class="page-skeleton" aria-hidden="true"></span>' +
          '<span class="page-error">这一页无法预览</span>' +
          '<span class="page-check" aria-hidden="true">' + CHECK_SVG + '</span>' +
          '<span class="split-overlay" aria-hidden="true" hidden>' +
            '<span class="split-tag split-tag-left">左</span>' +
            '<span class="split-tag split-tag-right">右</span>' +
            '<span class="split-line">' +
              '<span class="split-knob">' + SPLIT_ICON + '</span>' +
            '</span>' +
          '</span>' +
        '</span>' +
        '<span class="page-caption">第 ' + (i + 1) + ' 页</span>' +
        '<span class="page-split-info" hidden></span>';
      cards.push(card);
      fragment.appendChild(card);
    }
    els.pagesGrid.textContent = '';
    els.pagesGrid.appendChild(fragment);
    state.cards = cards;

    const epoch = renderState.epoch;
    if (typeof IntersectionObserver !== 'function') {
      cards.forEach((card) => enqueueRender(Number(card.dataset.index), epoch));
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.unobserve(entry.target);
          enqueueRender(Number(entry.target.dataset.index), renderState.epoch);
        }
      },
      { rootMargin: '600px 0px', threshold: 0.01 },
    );
    renderState.observer = observer;
    cards.forEach((card) => observer.observe(card));
  }

  /* ------------------------------------------------------------------ */
  /* 载入 PDF                                                            */
  /* ------------------------------------------------------------------ */

  function friendlyLoadError(err, passwordRequired) {
    if (passwordRequired || (err && (err.name === 'PasswordException' || err.message === 'PDF_PASSWORD'))) {
      return '这个 PDF 受密码保护，暂不支持截取。请先解除密码后再试。';
    }
    if (err && err.message === 'PDF_NO_PAGES') return '无法打开：这份 PDF 里没有任何页面。';
    if (err && (err.name === 'InvalidPDFException' || err.name === 'FormatError')) {
      return '无法打开：文件不是有效的 PDF，或者已经损坏。';
    }
    if (err && err.name === 'MissingPDFException') return '找不到文件内容，请重新选择一次。';
    const detail = err && err.message ? `（${err.message}）` : '';
    return `载入失败${detail}，请换一个文件试试。`;
  }

  function cancelOldRendering() {
    renderState.epoch += 1;
    renderState.queue.length = 0;
    renderState.requested.clear();
    if (renderState.observer) {
      renderState.observer.disconnect();
      renderState.observer = null;
    }
    for (const task of renderState.activeTasks.values()) {
      try {
        task.cancel();
      } catch {
        /* ignore */
      }
    }
    renderState.activeTasks.clear();
  }

  function applyLoadedDocument({ file, buffer, task, doc, pageCount }) {
    const oldTask = state.loadingTask;

    cancelOldRendering();
    clearToasts();
    clearLastDownload();
    els.pagesGrid.textContent = '';
    els.pagesGrid.classList.remove('only-selected');

    const rawBase = baseNameOf(file.name);
    const safeBase = RangeTool.sanitizeFilename(rawBase) || 'PDF';
    // 如果打开的是本工具之前导出的文件（带自动后缀），默认名称不再重复叠加后缀
    const stem = safeBase.replace(/(?:_(?:已截取|分页|左右分割|左右分页))+$/u, '').trim() || safeBase;

    state.loadingTask = task;
    pendingLoadTask = null;
    state.pdfDoc = doc;
    state.file = file;
    state.buffer = buffer;
    state.fileBase = rawBase;
    state.exportStem = stem.slice(0, 80).replace(/[. ]+$/g, '') || stem;
    state.fileName = file.name;
    state.fileSize = file.size;
    state.pageCount = pageCount;
    state.selected = new Set(Array.from({ length: pageCount }, (_, i) => i));
    state.anchor = null;
    state.onlySelected = false;
    state.exporting = false;
    state.splitWorking = false;
    state.mode = 'merge';
    state.splitEnabled = false;
    state.splitAuto = new Map();
    state.splitManual = new Map();
    state.splitDrag = null;
    state.defaultMergeName = `${stem}_已截取`;
    state.defaultSplitName = `${stem}_分页`;
    state.defaultMergeSplitName = `${stem}_左右分割`;
    state.defaultSplitSplitName = `${stem}_左右分页`;
    state.exportNameTouched = false;

    if (oldTask && oldTask !== task) {
      Promise.resolve()
        .then(() => oldTask.destroy())
        .catch(() => {});
    }

    // 界面复位
    els.fileName.textContent = file.name;
    els.fileName.title = file.name;
    els.fileMeta.textContent = `${pageCount} 页 · ${formatBytes(file.size)}`;
    els.onlySelected.checked = false;
    els.splitToggle.checked = false;
    els.modeRadios.forEach((radio) => {
      radio.checked = radio.value === 'merge';
    });
    els.filenameInput.value = state.defaultMergeName;

    document.title = `${file.name} · PDF 页面截取器`;
    els.emptyView.hidden = true;
    els.workspace.hidden = false;

    buildGrid(pageCount);
    renderSelection();
    syncExportUI();
    window.scrollTo(0, 0);
  }

  async function startLoad(file) {
    if (!file) return;
    if (state.exporting || state.splitWorking) {
      showToast(state.exporting ? '正在导出，请稍候再换文件。' : '正在识别中缝，请稍候再换文件。', 'info');
      return;
    }
    if (!isPdfFile(file)) {
      showToast('请选择 PDF 文件（.pdf）。', 'error');
      return;
    }
    if (file.size === 0) {
      showToast('这个文件是空的，请换一个 PDF。', 'error');
      return;
    }
    if (file.size > MAX_FILE_SIZE) {
      showToast(`文件超过 ${formatBytes(MAX_FILE_SIZE)}，太大了，暂不支持。`, 'error');
      return;
    }

    const token = ++state.loadToken;

    // 上一次还没载完的文件直接放弃；当前正在使用的文档先保留，等新文件成功后再替换
    if (pendingLoadTask) {
      const stale = pendingLoadTask;
      pendingLoadTask = null;
      stale.destroy().catch(() => {});
    }

    showBusy('正在读取 PDF…', file.name);

    let task = null;
    let doc = null;
    let buffer = null;
    let passwordRequired = false;

    try {
      buffer = await file.arrayBuffer();
      if (token !== state.loadToken) return;

      // PDF.js 会接管并转移传入的 ArrayBuffer，这里必须复制一份新缓冲区（slice），
      // 原始 buffer 留给后面的导出用，否则会被标记为 detached。
      const data = new Uint8Array(buffer.slice(0));
      task = pdfjsLib.getDocument({
        data,
        cMapUrl: new URL('vendor/cmaps/', document.baseURI).href,
        cMapPacked: true,
        standardFontDataUrl: new URL('vendor/standard_fonts/', document.baseURI).href,
        isEvalSupported: false,
      });
      pendingLoadTask = task;
      task.onPassword = () => {
        passwordRequired = true;
        task.destroy().catch(() => {});
      };

      doc = await task.promise;
      if (token !== state.loadToken) {
        if (pendingLoadTask === task) pendingLoadTask = null;
        task.destroy().catch(() => {});
        return;
      }
      if (pendingLoadTask === task) pendingLoadTask = null;

      if (passwordRequired) {
        const err = new Error('PDF_PASSWORD');
        err.name = 'PasswordException';
        throw err;
      }
      if (!doc.numPages) {
        const err = new Error('PDF_NO_PAGES');
        throw err;
      }

      applyLoadedDocument({ file, buffer, task, doc, pageCount: doc.numPages });
      hideBusy();
    } catch (err) {
      if (pendingLoadTask === task) pendingLoadTask = null;
      if (token !== state.loadToken) {
        // 已被更新的载入请求取代：只清理本次资源
        if (doc) doc.destroy().catch(() => {});
        if (task) task.destroy().catch(() => {});
        return;
      }
      if (doc) doc.destroy().catch(() => {});
      if (task) task.destroy().catch(() => {});
      hideBusy();
      // 损坏、加密等属于用户输入问题，用 warn 记录即可，不污染控制台错误
      console.warn('[pdf-slicer] 载入失败', err);
      showToast(friendlyLoadError(err, passwordRequired), 'error', { duration: 7500 });
    }
  }

  /* ------------------------------------------------------------------ */
  /* 导出                                                                */
  /* ------------------------------------------------------------------ */

  function stampOutput(out, title, source) {
    const now = new Date();
    out.setTitle(title);
    out.setCreator('PDF 页面截取器');
    out.setProducer('PDF 页面截取器 (pdf-lib)');
    out.setCreationDate(now);
    out.setModificationDate(now);
    try {
      const author = source.getAuthor();
      if (author) out.setAuthor(author);
    } catch {
      /* 元数据读取失败不影响导出 */
    }
  }

  function yieldToBrowser() {
    return new Promise((resolve) => {
      window.requestAnimationFrame(() => window.setTimeout(resolve, 0));
    });
  }

  // 取页面实际可见的裁切框：CropBox 与 MediaBox 的交集（与阅读器显示保持一致）
  function effectiveCropBox(page) {
    const valid = (box) => box && Number.isFinite(box.x) && Number.isFinite(box.y) && box.width > 0.01 && box.height > 0.01;
    let media = null;
    let crop = null;
    try {
      media = page.getMediaBox();
    } catch {
      /* ignore */
    }
    try {
      crop = page.getCropBox();
    } catch {
      /* ignore */
    }
    if (!valid(crop)) return valid(media) ? media : { x: 0, y: 0, width: 612, height: 792 };
    if (!valid(media)) return crop;
    const left = Math.max(crop.x, media.x);
    const bottom = Math.max(crop.y, media.y);
    const right = Math.min(crop.x + crop.width, media.x + media.width);
    const top = Math.min(crop.y + crop.height, media.y + media.height);
    if (right - left > 0.01 && top - bottom > 0.01) {
      return { x: left, y: bottom, width: right - left, height: top - bottom };
    }
    return crop;
  }

  // 把原页面的一块矩形区域作为 Form XObject 嵌入新页面；不重新编码图片，也不丢失矢量内容
  async function addSplitHalfPage(out, sourcePage, ratio, half) {
    const geometry = RangeTool.computeSplitHalves(effectiveCropBox(sourcePage), sourcePage.getRotation().angle, ratio);
    const halfGeo = half === 'left' ? geometry.left : geometry.right;
    const embedded = await out.embedPage(sourcePage, halfGeo.bbox);
    const [width, height] = halfGeo.size;
    const outPage = out.addPage([width, height]);
    outPage.drawPage(embedded, { x: 0, y: 0, width, height });
    if (halfGeo.rotation) outPage.setRotation(PDFLib.degrees(halfGeo.rotation));
    return outPage;
  }

  async function exportPdf() {
    if (state.exporting || state.splitWorking || !state.pdfDoc || !state.buffer || state.selected.size === 0) return;

    const pages = Array.from(state.selected).sort((a, b) => a - b);
    const mode = state.mode;
    const cut = state.splitEnabled;
    const base = RangeTool.sanitizeFilename(els.filenameInput.value) || 'PDF截取结果';
    const innerBase = state.exportStem || (RangeTool.sanitizeFilename(state.fileBase) || 'PDF').slice(0, 80).replace(/[. ]+$/g, '') || 'PDF';

    state.exporting = true;
    syncExportUI();
    const initialDetail = cut
      ? mode === 'split'
        ? `共 ${pages.length * 2} 个 PDF（${pages.length} 页左右对切），页面较多时需要一点时间`
        : `共 ${pages.length} 页，对切后 ${pages.length * 2} 页，请稍候`
      : `共 ${pages.length} 页${mode === 'split' ? '，页面较多时需要一点时间' : '，请稍候'}`;
    showBusy(mode === 'split' ? '正在逐页拆分并打包…' : '正在生成新 PDF…', initialDetail);
    await yieldToBrowser();

    try {
      let jobs = pages.map((pageIndex) => ({ pageIndex, half: null, ratio: null }));
      if (cut) {
        showBusy(
          mode === 'split' ? '正在识别中缝并打包…' : '正在识别中缝…',
          `已选 ${pages.length} 页；尚未预览过的页面会先识别中缝`,
        );
        await yieldToBrowser();
        const ratios = new Map();
        for (const pageIndex of pages) {
          let ratio = state.splitManual.get(pageIndex);
          if (ratio === undefined) ratio = state.splitAuto.get(pageIndex);
          if (ratio === undefined) ratio = await ensureAutoRatioFromPage(pageIndex);
          ratios.set(pageIndex, ratio);
        }
        jobs = [];
        for (const pageIndex of pages) {
          const ratio = ratios.get(pageIndex);
          jobs.push({ pageIndex, half: 'left', ratio }, { pageIndex, half: 'right', ratio });
        }
        showBusy(
          mode === 'split' ? '正在逐页拆分并打包…' : '正在生成新 PDF…',
          mode === 'split'
            ? `共 ${jobs.length} 个 PDF，页面较多时需要一点时间`
            : `共 ${jobs.length} 页（${pages.length} 页左右对切），请稍候`,
        );
        await yieldToBrowser();
      }

      const source = await PDFLib.PDFDocument.load(state.buffer, { updateMetadata: false });
      let blob;
      let filename;

      if (mode === 'merge') {
        const out = await PDFLib.PDFDocument.create();
        if (!cut) {
          const copied = await out.copyPages(source, pages);
          copied.forEach((page) => out.addPage(page));
        } else {
          for (let k = 0; k < jobs.length; k += 1) {
            const job = jobs[k];
            await addSplitHalfPage(out, source.getPage(job.pageIndex), job.ratio, job.half);
            if (k % 6 === 5) await yieldToBrowser();
          }
        }
        stampOutput(out, base, source);
        const bytes = await out.save({ useObjectStreams: true });
        blob = new Blob([bytes], { type: 'application/pdf' });
        filename = `${base}.pdf`;
      } else {
        const pad = Math.max(2, String(state.pageCount).length);
        const entries = {};
        for (let k = 0; k < jobs.length; k += 1) {
          const job = jobs[k];
          const out = await PDFLib.PDFDocument.create();
          if (!cut) {
            const [copiedPage] = await out.copyPages(source, [job.pageIndex]);
            out.addPage(copiedPage);
          } else {
            await addSplitHalfPage(out, source.getPage(job.pageIndex), job.ratio, job.half);
          }
          const pageNo = String(job.pageIndex + 1).padStart(pad, '0');
          const halfLabel = job.half === 'left' ? '左' : '右';
          const title = cut
            ? `${base} · 第 ${job.pageIndex + 1} 页 · ${halfLabel}`
            : `${base} · 第 ${job.pageIndex + 1} 页`;
          stampOutput(out, title, source);
          const bytes = await out.save({ useObjectStreams: true });
          const innerName = cut
            ? `${innerBase}_第${pageNo}页_${halfLabel}.pdf`
            : `${innerBase}_第${pageNo}页.pdf`;
          entries[innerName] = [bytes, { level: 0 }];
          if (k % 10 === 9) await yieldToBrowser();
        }
        const zipped = fflateLib.zipSync(entries, { level: 0 });
        blob = new Blob([zipped], { type: 'application/zip' });
        filename = `${base}.zip`;
      }

      const url = URL.createObjectURL(blob);
      clearToasts();
      clearLastDownload();
      state.lastDownload = { url, filename };
      triggerDownload(url, filename);

      const message = mode === 'split'
        ? `${jobs.length} 个 PDF 已打包成 ZIP（${formatBytes(blob.size)}）`
        : cut
          ? `已导出 ${jobs.length} 页（${pages.length} 页左右对切，${formatBytes(blob.size)}）`
          : `已导出 ${jobs.length} 页（${formatBytes(blob.size)}）`;
      showToast(message, 'success', {
        duration: 8000,
        action: {
          label: '再次下载',
          onClick: () => {
            if (state.lastDownload && state.lastDownload.url === url) triggerDownload(url, filename);
          },
        },
      });
    } catch (err) {
      console.error('[pdf-slicer] 导出失败', err);
      const raw = String((err && err.message) || '');
      let message = '导出失败，请重试。';
      if (/encrypt/i.test(raw)) message = '这个 PDF 受加密保护，无法重新写入。请先解除保护后再试。';
      else if (/password/i.test(raw)) message = '这个 PDF 受密码保护，无法导出。请先解除密码后再试。';
      else if (raw) message = `导出失败：${raw}`;
      showToast(message, 'error', { duration: 8000 });
    } finally {
      state.exporting = false;
      hideBusy();
      syncExportUI();
    }
  }

  /* ------------------------------------------------------------------ */
  /* 拖放 / 粘贴 / 文件选择                                               */
  /* ------------------------------------------------------------------ */

  function openPicker() {
    if (state.exporting || state.splitWorking) return;
    els.fileInput.value = '';
    els.fileInput.click();
  }

  let dragDepth = 0;

  function dragHasFiles(event) {
    const dt = event.dataTransfer;
    if (!dt) return false;
    const types = dt.types ? Array.from(dt.types) : [];
    return types.includes('Files');
  }

  function hideDropOverlay() {
    dragDepth = 0;
    els.dropOverlay.hidden = true;
  }

  function bindEvents() {
    els.pickBtn.addEventListener('click', openPicker);
    els.dropBtn.addEventListener('click', openPicker);
    els.changeFileBtn.addEventListener('click', openPicker);

    els.fileInput.addEventListener('change', () => {
      const file = els.fileInput.files && els.fileInput.files[0];
      if (file) startLoad(file);
      els.fileInput.value = '';
    });

    window.addEventListener('dragenter', (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      dragDepth += 1;
      els.dropOverlay.hidden = false;
    });
    window.addEventListener('dragover', (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', (event) => {
      if (dragDepth === 0) return;
      event.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) els.dropOverlay.hidden = true;
    });
    window.addEventListener('drop', (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      hideDropOverlay();
      const files = Array.from(event.dataTransfer.files || []);
      if (!files.length) {
        showToast('没有检测到文件，请重新拖入一个 PDF。', 'error');
        return;
      }
      const chosen = files.find(isPdfFile) || files[0];
      startLoad(chosen);
    });
    window.addEventListener('blur', () => {
      if (dragDepth > 0) hideDropOverlay();
    });
    document.addEventListener('dragend', () => {
      if (dragDepth > 0) hideDropOverlay();
    });

    document.addEventListener('paste', (event) => {
      const files = Array.from((event.clipboardData && event.clipboardData.files) || []);
      if (!files.length) return;
      const chosen = files.find(isPdfFile);
      if (!chosen) return;
      event.preventDefault();
      startLoad(chosen);
    });

    els.rangeInput.addEventListener('input', clearRangeError);
    els.rangeInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        applyRangeInput();
      } else if (event.key === 'Escape') {
        els.rangeInput.value = RangeTool.compactRanges(Array.from(state.selected, (i) => i + 1));
        clearRangeError();
        els.rangeInput.blur();
      }
    });
    els.rangeInput.addEventListener('focus', () => {
      if (window.matchMedia && window.matchMedia('(pointer: fine)').matches) els.rangeInput.select();
    });
    els.applyRangeBtn.addEventListener('click', applyRangeInput);

    els.quickActions.addEventListener('click', (event) => {
      const btn = event.target.closest ? event.target.closest('[data-action]') : null;
      if (btn) runQuickAction(btn.dataset.action);
    });

    els.pagesGrid.addEventListener('click', handleCardClick);
    els.pagesGrid.addEventListener('dblclick', handleSplitDoubleClick);
    els.pagesGrid.addEventListener('pointerdown', handleSplitPointerDown);
    els.pagesGrid.addEventListener('pointermove', handleSplitPointerMove);
    els.pagesGrid.addEventListener('pointerup', endSplitDrag);
    els.pagesGrid.addEventListener('pointercancel', endSplitDrag);
    els.pagesGrid.addEventListener('lostpointercapture', endSplitDrag);
    // 指针捕获不可用或拖到网格外松开时，也能结束拖动状态
    window.addEventListener('pointerup', endSplitDrag);
    window.addEventListener('pointercancel', endSplitDrag);
    els.onlySelected.addEventListener('change', updateOnlySelected);

    els.modeRadios.forEach((radio) => {
      radio.addEventListener('change', () => {
        if (radio.checked) setMode(radio.value);
      });
    });

    els.splitToggle.addEventListener('change', () => {
      setSplitEnabled(els.splitToggle.checked);
    });
    els.splitSlider.addEventListener('input', () => {
      if (state.exporting || state.splitWorking || state.selected.size === 0) return;
      const pct = Number(els.splitSlider.value);
      if (!Number.isFinite(pct)) return;
      const ratio = Math.round(RangeTool.clampRatio(pct / 100) * 10000) / 10000;
      for (const index of state.selected) {
        state.splitManual.set(index, ratio);
        refreshSplitPage(index);
      }
      updateSplitSliderSummary();
    });
    els.splitAutoBtn.addEventListener('click', () => {
      redetectAllGutters();
    });
    els.splitCenterBtn.addEventListener('click', () => {
      resetAllSplitsToCenter();
    });

    els.filenameInput.addEventListener('input', () => {
      state.exportNameTouched = true;
    });
    els.filenameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        exportPdf();
      }
    });

    els.exportBtn.addEventListener('click', exportPdf);

    window.addEventListener('beforeunload', () => {
      clearLastDownload();
      if (pendingLoadTask) {
        try {
          pendingLoadTask.destroy();
        } catch {
          /* ignore */
        }
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* 启动                                                                */
  /* ------------------------------------------------------------------ */

  function showFatal(message) {
    els.emptyView.hidden = true;
    els.workspace.hidden = true;
    showToast(message, 'error', { duration: 20000 });
  }

  function init() {
    if (!RangeTool || !PDFLib || !pdfjsLib || !fflateLib) {
      showFatal('页面资源没有加载完整，请刷新重试。如果仍然失败，请确认 public/vendor 目录完整。');
      return;
    }

    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('vendor/pdf.worker.min.js', document.baseURI).href;
    bindEvents();
    syncExportUI();
  }

  init();
})();
