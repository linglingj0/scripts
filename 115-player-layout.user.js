// ==UserScript==
// @name         115 播放页满屏布局
// @namespace    https://115.com/
// @version      1.0.0
// @description  让 115 新版视频播放页的视频区域铺满页面高度，播放列表固定在右侧并约占 20% 宽度
// @author       DeepSeek
// @match        https://115.com/players/video/*
// @match        https://*.115.com/players/video/*
// @run-at       document-start
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(() => {
  'use strict';

  if (window.top !== window.self) return;

  const STYLE_ID = 'tm115-fill-layout-style';
  const ATTR = 'data-tm115-fill-layout';
  const ACTIVE_CLASS = 'tm115-fill-layout-active';
  const ENABLED_KEY = 'tm115_fill_layout_enabled';

  let enabled = readEnabled();
  let applied = null;
  let observer = null;
  let scanTimer = null;
  let scanQueued = false;

  // =====================================
  // 1. 存储与菜单
  // =====================================

  function readEnabled() {
    try {
      if (typeof GM_getValue === 'function') {
        return GM_getValue(ENABLED_KEY, true) !== false;
      }
    } catch (_) { }

    try {
      return localStorage.getItem(ENABLED_KEY) !== '0';
    } catch (_) {
      return true;
    }
  }

  function writeEnabled(value) {
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(ENABLED_KEY, value);
        return;
      }
    } catch (_) { }

    try {
      localStorage.setItem(ENABLED_KEY, value ? '1' : '0');
    } catch (_) { }
  }

  function registerMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;

    try {
      GM_registerMenuCommand('启用 / 停用播放页满屏布局', () => {
        enabled = !enabled;
        writeEnabled(enabled);

        if (enabled) {
          observe();
          scan();
        } else {
          cleanup();
        }
      });
    } catch (_) { }
  }

  // =====================================
  // 2. 样式
  // =====================================

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;

    const style = document.createElement('style');
    style.id = STYLE_ID;

    style.textContent = `
            html.${ACTIVE_CLASS},
            html.${ACTIVE_CLASS} body {
                height: 100% !important;
                overflow: hidden !important;
            }

            [${ATTR}="root"] {
                height: 100vh !important;
                height: 100dvh !important;
                min-height: 0 !important;
                overflow: hidden !important;
            }

            [${ATTR}="page"] {
                width: 100% !important;
                height: 100% !important;
                min-height: 0 !important;
                max-width: none !important;
                margin-left: 0 !important;
                margin-right: 0 !important;
            }

            [${ATTR}="row"] {
                display: flex !important;
                flex-direction: row !important;
                flex-wrap: nowrap !important;
                width: 100% !important;
                height: 100% !important;
                min-width: 0 !important;
            }

            [${ATTR}="main"] {
                flex: 1 1 0% !important;
                width: auto !important;
                min-width: 0 !important;
                height: 100% !important;
                overflow-x: hidden !important;
                overflow-y: auto !important;
            }

            [${ATTR}="stage"] {
                flex: none !important;
                width: 100% !important;
                height: 100vh !important;
                height: 100dvh !important;
                aspect-ratio: auto !important;
            }

            [${ATTR}="aside"] {
                flex: 0 0 15vw !important;
                width: 15vw !important;
                min-width: 260px !important;
                max-width: none !important;
                height: 100vh !important;
                height: 100dvh !important;
                position: relative !important;
                top: auto !important;
                align-self: stretch !important;
            }

            [${ATTR}="aside"] > div {
                height: 100% !important;
            }
        `;

    (document.head || document.documentElement).appendChild(style);
  }

  // =====================================
  // 3. 页面结构识别
  // =====================================

  const normalizeText = text => (text || '').replace(/\s+/g, ' ').trim();

  function isVisible(element) {
    if (!element || !element.isConnected) return false;

    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);

    return (
      rect.width > 0 &&
      rect.height > 0 &&
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      Number(style.opacity || 1) > 0
    );
  }

  // 只找主播放页里的 h2，避免命中快捷键弹窗等其它区域
  function findPlaylistHeading() {
    const headings = document.querySelectorAll('h2');

    for (const heading of headings) {
      const text = normalizeText(heading.textContent);

      if (
        /^(播放列表|关联文件)(?:\s|\(|（|$)/.test(text) &&
        isVisible(heading)
      ) {
        return heading;
      }
    }

    return null;
  }

  function findVideo() {
    const videos = [...document.querySelectorAll('video')]
      .filter(video => video.isConnected);

    if (!videos.length) return null;

    videos.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();

      const scoreA =
        (ra.width * ra.height) +
        (a.paused ? 0 : 1e9) +
        (a.currentSrc ? 1e6 : 0);

      const scoreB =
        (rb.width * rb.height) +
        (b.paused ? 0 : 1e9) +
        (b.currentSrc ? 1e6 : 0);

      return scoreB - scoreA;
    });

    return videos[0];
  }

  function commonAncestor(a, b) {
    const chain = new Set();

    for (let node = a; node; node = node.parentElement) {
      chain.add(node);
    }

    for (let node = b; node; node = node.parentElement) {
      if (chain.has(node)) return node;
    }

    return null;
  }

  // 返回 ancestor 下、包含 node 的那一层直接子元素
  function directChildContaining(ancestor, node) {
    let current = node;

    while (
      current &&
      current.parentElement &&
      current.parentElement !== ancestor
    ) {
      current = current.parentElement;
    }

    return current &&
      current.parentElement === ancestor
      ? current
      : null;
  }

  function findLayout() {
    const heading = findPlaylistHeading();
    const video = findVideo();

    if (!heading || !video) return null;

    const row = commonAncestor(video, heading);

    if (
      !row ||
      row === document.body ||
      row === document.documentElement ||
      row.childElementCount < 2
    ) {
      return null;
    }

    const main = directChildContaining(row, video);
    const aside = directChildContaining(row, heading);

    if (!main || !aside || main === aside) return null;
    if (!main.contains(video) || !aside.contains(heading)) return null;

    const stage = directChildContaining(main, video);

    if (!stage || stage === main) return null;

    const page = row.parentElement;

    if (!page || page === document.body) return null;

    const root =
      page.closest('.min-h-screen') ||
      page.parentElement;

    if (
      !root ||
      root === document.body ||
      root === document.documentElement
    ) {
      return null;
    }

    return { root, page, row, main, stage, aside };
  }

  // =====================================
  // 4. 应用 / 还原
  // =====================================

  function cleanup() {
    document.documentElement.classList.remove(ACTIVE_CLASS);

    if (applied) {
      for (const element of Object.values(applied)) {
        element?.removeAttribute?.(ATTR);
      }
    }

    applied = null;
  }

  function applyLayout(layout) {
    if (
      applied &&
      applied.root === layout.root &&
      applied.page === layout.page &&
      applied.row === layout.row &&
      applied.main === layout.main &&
      applied.stage === layout.stage &&
      applied.aside === layout.aside
    ) {
      return;
    }

    cleanup();

    layout.root.setAttribute(ATTR, 'root');
    layout.page.setAttribute(ATTR, 'page');
    layout.row.setAttribute(ATTR, 'row');
    layout.main.setAttribute(ATTR, 'main');
    layout.stage.setAttribute(ATTR, 'stage');
    layout.aside.setAttribute(ATTR, 'aside');

    document.documentElement.classList.add(ACTIVE_CLASS);

    applied = layout;
  }

  function scan() {
    if (!enabled || !document.body) return;

    // 窄屏下保持官方纵向布局，避免右侧列表挤占视频
    if (window.innerWidth < 1024) {
      if (applied) cleanup();
      return;
    }

    // 布局已经生效且关键节点仍在页面里时，直接跳过。
    // 播放器控制栏的频繁 DOM 变更不应反复触发布局计算。
    if (
      applied &&
      applied.root.isConnected &&
      applied.stage.isConnected &&
      applied.aside.isConnected
    ) {
      return;
    }

    const layout = findLayout();

    if (layout) {
      applyLayout(layout);
    } else if (applied) {
      cleanup();
    }
  }

  function scheduleScan(delay = 80) {
    if (scanQueued) return;

    scanQueued = true;

    clearTimeout(scanTimer);

    scanTimer = setTimeout(() => {
      scanQueued = false;
      scan();
    }, delay);
  }

  // =====================================
  // 5. 监听页面变化
  // =====================================

  function observe() {
    if (observer || !document.documentElement) return;

    observer = new MutationObserver(() => {
      // 播放器按钮、时间、选集列表都会频繁更新；
      // 合并短时间内的多次变更，避免重复扫描
      scheduleScan(120);
    });

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true
    });

    window.addEventListener('resize', () => scheduleScan(160));
    window.addEventListener('popstate', () => scheduleScan(160));
    document.addEventListener('fullscreenchange', () => scheduleScan(160));
  }

  function start() {
    if (!enabled) return;

    injectStyle();
    observe();
    scan();

    // 首屏资源加载较慢时补扫一次，之后由 MutationObserver 接管
    setTimeout(scan, 800);
    setTimeout(scan, 2000);
  }

  registerMenu();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
