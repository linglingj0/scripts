// ==UserScript==
// @name         115 视频时长排序
// @namespace    https://115.com/
// @version      1.0.0
// @description  在 115 文件列表里按视频时长（play_long）排序，支持升降序、按文件名筛选、点击播放
// @author       ChatGPT
// @match        https://115.com/*
// @match        https://*.115.com/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// ==/UserScript==

(() => {
    'use strict';

    // 不在 iframe 中运行，避免移动文件、预览等弹层里也出现界面
    if (window.top !== window.self) return;

    // =====================================
    // 0. 常量
    // =====================================

    // 115 的文件列表接口；play_long 就是视频时长（秒）
    const API = 'https://webapi.115.com/files';

    // 单次请求条数。115 对 limit 上限没有明确文档，
    // 取 200 既不会踩上限，几百个文件的目录也只要几次请求
    const PAGE_SIZE = 200;

    // 列表结果的本地缓存：同一个目录 6 小时内不重复拉取
    const CACHE_KEY = '115_duration_sort_cache_v1';
    const CACHE_TTL = 6 * 60 * 60 * 1000;
    const CACHE_MAX_DIRS = 20;

    const PANEL_ID = 'tm115-ds-panel';
    const STYLE_ID = 'tm115-ds-style';
    const BTN_ID = 'tm115-ds-btn';
    const TOAST_ID = 'tm115-ds-toast';

    // 没有 play_long 时，靠扩展名兜底判断是不是视频
    const VIDEO_EXT = /\.(mp4|mkv|avi|rmvb|rm|wmv|mov|flv|f4v|ts|m2ts|webm|m4v|mpg|mpeg|iso|3gp)$/i;

    // =====================================
    // 1. 状态
    // =====================================

    let panel = null;
    let btnEl = null;
    let listEl = null;
    let filterEl = null;
    let summaryEl = null;
    let statusEl = null;
    let dirBtn = null;
    let toastEl = null;
    let toastTimer = null;

    let cid = '';            // 当前目录 id
    let items = [];          // 当前目录下所有视频（含时长）
    let dir = -1;            // -1 降序（长的在前），1 升序
    let keyword = '';        // 文件名筛选
    let loading = false;
    let loadToken = 0;       // 防止旧请求覆盖新目录

    // =====================================
    // 2. 通用工具
    // =====================================

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    function fmtDuration(sec) {
        sec = Math.max(0, Math.floor(Number(sec) || 0));

        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = sec % 60;

        const mm = String(m).padStart(2, '0');
        const ss = String(s).padStart(2, '0');

        return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
    }

    function fmtSize(bytes) {
        bytes = Number(bytes) || 0;

        if (bytes >= 1024 ** 4) return (bytes / 1024 ** 4).toFixed(2) + ' TB';
        if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB';
        if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
        if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';

        return bytes + ' B';
    }

    // =====================================
    // 3. 识别当前目录
    // =====================================

    // URL 里可能带 cid，也可能是 SPA 的 hash 路由
    function readCidFromUrl() {
        const url = new URL(location.href);

        const sources = [url.search];

        if (url.hash) {
            const hash = url.hash.replace(/^#/, '');
            const q = hash.indexOf('?');

            if (q >= 0) sources.push(hash.slice(q + 1));
            else if (hash.includes('=')) sources.push(hash);
        }

        for (const raw of sources) {
            const params = new URLSearchParams(raw);

            for (const key of ['cid', 'file_id', 'folder_id']) {
                const value = params.get(key);

                if (value && /^\d+$/.test(value)) return value;
            }
        }

        return '';
    }

    // 兜底：从浏览器已经记录的列表请求里挖 cid
    // （115 的目录切换有时不改 URL，只走接口）
    function readCidFromRequests() {
        try {
            const entries = performance.getEntriesByType('resource');

            // 只扫最近一部分，避免每次同步都遍历上百条记录
            for (let i = entries.length - 1; i >= Math.max(0, entries.length - 300); i--) {
                const name = entries[i].name;

                if (!name || !name.includes('webapi.115.com/files')) continue;

                const value = new URL(name).searchParams.get('cid');

                if (value && /^\d+$/.test(value)) return value;
            }
        } catch (_) {}

        return '';
    }

    function getCid() {
        return readCidFromUrl() || readCidFromRequests();
    }

    // 是否在文件列表页（首页、播放页、分享页都不显示入口）
    function isFilePage() {
        if (!/(^|\.)115\.com$/i.test(location.hostname)) return false;

        const url = new URL(location.href);

        if (url.searchParams.get('ct') === 'file') return true;

        if (/^\/(file|files)(\/|$)/i.test(url.pathname)) return true;

        // 地址里直接带目录 id 的情况
        return Boolean(readCidFromUrl());
    }

    // =====================================
    // 4. 本地缓存
    // =====================================

    function readCache() {
        try {
            const data = GM_getValue(CACHE_KEY, {}) || {};

            return data && typeof data === 'object' ? data : {};
        } catch (e) {
            try {
                return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}') || {};
            } catch (_) {
                return {};
            }
        }
    }

    function writeCache(all) {
        try {
            GM_setValue(CACHE_KEY, all);
        } catch (e) {
            try {
                localStorage.setItem(CACHE_KEY, JSON.stringify(all));
            } catch (_) {}
        }
    }

    function getCached(cidValue) {
        const entry = readCache()[cidValue];

        if (!entry || !Array.isArray(entry.items)) return null;
        if (Date.now() - (entry.ts || 0) > CACHE_TTL) return null;

        return entry;
    }

    function saveCached(cidValue, list) {
        const all = readCache();

        all[cidValue] = { ts: Date.now(), items: list };

        const keys = Object.keys(all)
            .sort((a, b) => (all[b].ts || 0) - (all[a].ts || 0))
            .slice(CACHE_MAX_DIRS);

        const pruned = {};

        for (const key of keys) pruned[key] = all[key];

        writeCache(pruned);
    }

    // =====================================
    // 5. 拉取目录数据
    // =====================================

    async function fetchPage(cidValue, offset) {
        const url = new URL(API);

        url.searchParams.set('aid', '1');
        url.searchParams.set('cid', cidValue);
        url.searchParams.set('o', 'file_time');
        url.searchParams.set('asc', '0');
        url.searchParams.set('show_dir', '1');
        url.searchParams.set('offset', String(offset));
        url.searchParams.set('limit', String(PAGE_SIZE));

        const resp = await fetch(url.toString(), {
            credentials: 'include',
            headers: { Accept: 'application/json, text/plain, */*' }
        });

        if (!resp.ok) throw new Error('HTTP ' + resp.status);

        const json = await resp.json();

        if (!json || json.state === false) {
            throw new Error(
                (json && (json.error || json.msg)) || '接口返回失败，可能登录已失效'
            );
        }

        return json;
    }

    // 逐页拉完整个目录
    // 注意：115 可能把 limit 压到比请求值更小，所以不能用
    // 「本页条数 < PAGE_SIZE」来判断结束，否则只拿到第一页
    async function fetchAll(cidValue, onProgress) {
        const all = [];
        const seen = new Set();

        let offset = 0;
        let total = 0;
        let lastFirstKey = '';

        // 上限保护：防止接口异常时死循环
        for (let guard = 0; guard < 500; guard++) {
            const json = await fetchPage(cidValue, offset);
            const data = Array.isArray(json.data) ? json.data : [];

            if (typeof json.count === 'number') total = json.count;

            if (!data.length) break;

            const firstKey = String(data[0].fid || data[0].pc || '');

            // 接口忽略了 offset，重复返回同一页
            if (firstKey && firstKey === lastFirstKey) break;

            lastFirstKey = firstKey;

            for (const item of data) {
                const key = String(item.fid || item.pc || item.n);

                if (seen.has(key)) continue;

                seen.add(key);
                all.push(item);
            }

            offset += data.length;

            if (onProgress) onProgress(all.length, total);

            // 串行 + 间隔，避免触发 115 的频率限制
            await sleep(250);
        }

        return all;
    }

    function isVideo(item) {
        const duration = Number(item && item.play_long);

        if (Number.isFinite(duration) && duration > 0) return true;

        return VIDEO_EXT.test(String((item && item.n) || ''));
    }

    function normalize(item) {
        return {
            pc: String(item.pc || ''),
            n: String(item.n || '未命名'),
            s: Number(item.s) || 0,
            t: String(item.t || ''),
            play_long: Math.max(0, Math.floor(Number(item.play_long) || 0))
        };
    }

    // =====================================
    // 6. 排序与筛选
    // =====================================

    function sortedItems() {
        const known = [];
        const unknown = [];

        for (const item of items) {
            if (item.play_long > 0) known.push(item);
            else unknown.push(item);
        }

        const byName = (a, b) =>
            a.n.localeCompare(b.n, 'zh-CN', { numeric: true });

        known.sort((a, b) =>
            (a.play_long - b.play_long) * dir || byName(a, b)
        );

        unknown.sort(byName);

        // 没有时长的永远排在最后，不受升降序影响
        return known.concat(unknown);
    }

    function visibleItems() {
        const list = sortedItems();

        if (!keyword) return list;

        const key = keyword.toLowerCase();

        return list.filter(item => item.n.toLowerCase().includes(key));
    }

    // =====================================
    // 7. 点击播放
    // =====================================

    // 优先在 115 自己的列表里找到这一行并模拟双击，
    // 这样走的是官方播放逻辑，权限、进度、弹幕都正常
    function clickInPage(item) {
        const name = item.n;

        const candidates = document.querySelectorAll(
            '[data-pickcode], [data-pc], a, [class*="file"], [class*="item"], [class*="row"]'
        );

        let best = null;

        for (const el of candidates) {
            const code = el.getAttribute && (
                el.getAttribute('data-pickcode') ||
                el.getAttribute('data-pc')
            );

            if (code && code === item.pc) {
                best = el;
                break;
            }

            if (
                !best &&
                el.childElementCount === 0 &&
                el.textContent &&
                el.textContent.trim() === name
            ) {
                const rect = el.getBoundingClientRect();

                if (rect.width > 0 && rect.height > 0) best = el;
            }
        }

        if (!best) return false;

        const target = best.closest('a') || best;

        for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick']) {
            target.dispatchEvent(new MouseEvent(type, {
                bubbles: true,
                cancelable: true,
                view: window
            }));
        }

        return true;
    }

    // 兜底：115 的网页播放地址
    function openPlayer(item) {
        if (!item.pc) {
            showToast('这个文件没有 pickcode，无法定位');
            return;
        }

        window.open(
            'https://115.com/?ct=play&pickcode=' + encodeURIComponent(item.pc),
            '_blank'
        );
    }

    function playItem(item) {
        if (clickInPage(item)) {
            showToast('已在列表中找到，正在播放：' + item.n);
            return;
        }

        showToast('列表里没有这一项，尝试用播放链接打开');
        openPlayer(item);
    }

    // =====================================
    // 8. 轻提示
    // =====================================

    function showToast(message, duration = 2200) {
        if (!message || !document.body) return;

        injectStyle();

        if (!toastEl || !toastEl.isConnected) {
            toastEl = document.createElement('div');
            toastEl.id = TOAST_ID;
            toastEl.className = 'tm115-ds-toast';

            document.body.append(toastEl);
        }

        toastEl.textContent = message;

        toastEl.classList.remove('tm115-ds-toast-show');
        void toastEl.offsetWidth;
        toastEl.classList.add('tm115-ds-toast-show');

        clearTimeout(toastTimer);

        toastTimer = setTimeout(() => {
            toastEl && toastEl.classList.remove('tm115-ds-toast-show');
        }, duration);
    }

    // =====================================
    // 9. 渲染
    // =====================================

    function setStatus(text) {
        if (statusEl) statusEl.textContent = text;
    }

    function buildRow(item) {
        const row = document.createElement('div');

        row.className = 'tm115-ds-row';
        row.title = item.n + '\n点击播放';

        const dur = document.createElement('span');

        dur.className = 'tm115-ds-dur';

        if (item.play_long > 0) {
            dur.textContent = fmtDuration(item.play_long);

            // 一小时以上的标记一下，方便一眼看出长片
            if (item.play_long >= 3600) dur.classList.add('tm115-ds-long');
        } else {
            dur.textContent = '未知';
            dur.classList.add('tm115-ds-unknown');
        }

        const name = document.createElement('span');

        name.className = 'tm115-ds-name';
        name.textContent = item.n;

        const meta = document.createElement('span');

        meta.className = 'tm115-ds-meta';
        meta.textContent = fmtSize(item.s);

        row.append(dur, name, meta);

        row.addEventListener('click', () => playItem(item));

        return row;
    }

    function render() {
        if (!listEl) return;

        const list = visibleItems();
        const frag = document.createDocumentFragment();

        for (const item of list) frag.append(buildRow(item));

        if (!list.length) {
            const empty = document.createElement('div');

            empty.className = 'tm115-ds-empty';
            empty.textContent = items.length
                ? '没有匹配「' + keyword + '」的视频'
                : '当前目录没有视频';

            frag.append(empty);
        }

        listEl.replaceChildren(frag);
        listEl.scrollTop = 0;

        renderSummary();
    }

    function renderSummary() {
        if (!summaryEl) return;

        const total = items.reduce((sum, item) => sum + item.play_long, 0);

        const parts = [
            '共 ' + items.length + ' 个视频',
            '合计 ' + fmtDuration(total)
        ];

        if (keyword) {
            parts.push('匹配 ' + visibleItems().length + ' 个');
        }

        if (dirBtn) {
            dirBtn.textContent = dir === -1 ? '时长 ↓' : '时长 ↑';
        }

        summaryEl.textContent = parts.join(' · ');
    }

    // =====================================
    // 10. 载入目录
    // =====================================

    async function load(force) {
        const current = getCid();

        if (!current) {
            setStatus('没识别到当前目录，请进入 115 的文件列表后重试');
            return;
        }

        cid = current;

        const token = ++loadToken;

        if (!force) {
            const cached = getCached(cid);

            if (cached) {
                items = cached.items;
                render();

                const time = new Date(cached.ts).toLocaleTimeString('zh-CN', {
                    hour: '2-digit',
                    minute: '2-digit'
                });

                setStatus('本地缓存（' + time + ' 读取），点「刷新」重新拉取');
                return;
            }
        }

        loading = true;
        items = [];
        render();
        setStatus('正在读取目录…');

        try {
            const raw = await fetchAll(cid, (done, total) => {
                if (token !== loadToken) return;

                setStatus(
                    '正在读取 ' + done + (total ? ' / ' + total : '') + ' 项…'
                );
            });

            if (token !== loadToken) return;

            items = raw.filter(isVideo).map(normalize);
            saveCached(cid, items);
            render();

            setStatus(
                '已更新（' + new Date().toLocaleTimeString('zh-CN', {
                    hour: '2-digit',
                    minute: '2-digit'
                }) + '），' + items.length + ' 个视频'
            );
        } catch (e) {
            if (token !== loadToken) return;

            setStatus('读取失败：' + (e && e.message ? e.message : e));
        } finally {
            if (token === loadToken) {
                loading = false;

                if (items.length) render();
            }
        }
    }

    // =====================================
    // 11. 界面样式
    // =====================================

    function injectStyle() {
        if (document.getElementById(STYLE_ID)) return;

        const style = document.createElement('style');

        style.id = STYLE_ID;

        style.textContent = `
            #${BTN_ID} {
                position: fixed;
                left: 20px;
                bottom: 20px;
                z-index: 2147483000;

                display: none;
                align-items: center;
                gap: 5px;

                height: 34px;
                padding: 0 12px;

                border: 1px solid #3b6ea8;
                border-radius: 17px;

                color: #dce9fb;
                background: #1d2733;

                box-shadow: 0 4px 15px #0007;

                font-family: Arial, "Microsoft YaHei", sans-serif;
                font-size: 12px;

                cursor: pointer;
                user-select: none;

                transition: background .15s, border-color .15s;
            }

            #${BTN_ID}:hover {
                background: #26384b;
                border-color: #5b9df0;
            }

            #${PANEL_ID} {
                position: fixed;
                left: 20px;
                top: 80px;
                z-index: 2147483001;

                width: 430px;
                max-height: 72vh;

                display: none;
                flex-direction: column;

                color: #eee;
                background: #191b20;

                border: 1px solid #393d46;
                border-radius: 10px;

                box-shadow: 0 8px 30px #000a;

                font-family: Arial, "Microsoft YaHei", sans-serif;
                font-size: 13px;

                overflow: hidden;
            }

            #${PANEL_ID} * {
                box-sizing: border-box;
            }

            #${PANEL_ID} .tm115-ds-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;

                padding: 9px 12px;

                background: #242831;
                border-bottom: 1px solid #383d47;
            }

            #${PANEL_ID} .tm115-ds-title {
                font-weight: bold;
                user-select: none;
                white-space: nowrap;
            }

            #${PANEL_ID} .tm115-ds-actions {
                display: flex;
                gap: 5px;
            }

            #${PANEL_ID} button {
                border: none;
                cursor: pointer;
                border-radius: 5px;

                padding: 4px 8px;

                color: #fff;
                background: #414957;

                font-size: 12px;
            }

            #${PANEL_ID} button:hover {
                background: #596477;
            }

            #${PANEL_ID} .tm115-ds-close:hover {
                background: #b83d48;
            }

            #${PANEL_ID} .tm115-ds-toolbar {
                display: flex;
                align-items: center;
                gap: 8px;

                padding: 8px 12px;
                border-bottom: 1px solid #2c313a;
            }

            #${PANEL_ID} .tm115-ds-filter {
                flex: 1;
                min-width: 0;
                height: 28px;

                padding: 0 8px;

                color: #eee;
                background: #272b34;

                border: 1px solid #3a404b;
                border-radius: 5px;

                font-size: 12px;
                outline: none;
            }

            #${PANEL_ID} .tm115-ds-filter:focus {
                border-color: #2878e5;
            }

            #${PANEL_ID} .tm115-ds-summary {
                padding: 6px 12px;

                color: #9aa4b2;
                font-size: 11px;

                border-bottom: 1px solid #2c313a;
            }

            #${PANEL_ID} .tm115-ds-list {
                flex: 1;
                min-height: 80px;
                max-height: 52vh;

                overflow-y: auto;
                padding: 6px;
            }

            #${PANEL_ID} .tm115-ds-row {
                display: flex;
                align-items: center;
                gap: 9px;

                padding: 6px 7px;

                border-radius: 6px;
                background: #272b34;

                margin-bottom: 4px;

                cursor: pointer;
                transition: background .12s;
            }

            #${PANEL_ID} .tm115-ds-row:hover {
                background: #35445c;
            }

            #${PANEL_ID} .tm115-ds-dur {
                flex: 0 0 auto;
                min-width: 54px;

                color: #8fd0a0;
                font-weight: bold;
                font-size: 12px;

                font-variant-numeric: tabular-nums;
                text-align: right;
            }

            #${PANEL_ID} .tm115-ds-dur.tm115-ds-long {
                color: #f0b46a;
            }

            #${PANEL_ID} .tm115-ds-dur.tm115-ds-unknown {
                color: #6d7583;
                font-weight: normal;
            }

            #${PANEL_ID} .tm115-ds-name {
                flex: 1;
                min-width: 0;

                overflow: hidden;
                white-space: nowrap;
                text-overflow: ellipsis;
            }

            #${PANEL_ID} .tm115-ds-meta {
                flex: 0 0 auto;

                color: #8b94a3;
                font-size: 11px;

                font-variant-numeric: tabular-nums;
            }

            #${PANEL_ID} .tm115-ds-empty {
                color: #9299a5;
                text-align: center;

                padding: 26px 8px;
                font-size: 12px;
            }

            #${PANEL_ID} .tm115-ds-status {
                color: #8b94a3;
                font-size: 11px;

                padding: 7px 12px;
                min-height: 26px;

                border-top: 1px solid #2c313a;
            }

            #${TOAST_ID} {
                position: fixed;
                left: 20px;
                bottom: 66px;
                z-index: 2147483002;

                max-width: 320px;
                padding: 9px 14px;

                color: #fff;
                background: #2878e5;

                border-radius: 8px;
                box-shadow: 0 4px 15px #0007;

                font-family: Arial, "Microsoft YaHei", sans-serif;
                font-size: 13px;
                line-height: 1.4;

                pointer-events: none;

                opacity: 0;
                transform: translateY(6px);

                transition: opacity .18s, transform .18s;
            }

            #${TOAST_ID}.tm115-ds-toast-show {
                opacity: 1;
                transform: translateY(0);
            }
        `;

        document.head.append(style);
    }

    // =====================================
    // 12. 创建界面
    // =====================================

    function createButton() {
        if (btnEl) return;

        btnEl = document.createElement('div');

        btnEl.id = BTN_ID;
        btnEl.textContent = '⏱ 时长排序';
        btnEl.title = '按视频时长排序当前目录（Alt + D）';

        btnEl.addEventListener('click', togglePanel);

        document.body.append(btnEl);
    }

    function createPanel() {
        if (panel) return;

        injectStyle();

        panel = document.createElement('div');
        panel.id = PANEL_ID;

        // 头部
        const header = document.createElement('div');

        header.className = 'tm115-ds-header';

        const title = document.createElement('span');

        title.className = 'tm115-ds-title';
        title.textContent = '⏱ 视频时长排序';

        const actions = document.createElement('div');

        actions.className = 'tm115-ds-actions';

        dirBtn = document.createElement('button');
        dirBtn.textContent = '时长 ↓';
        dirBtn.title = '切换升序 / 降序';
        dirBtn.addEventListener('click', () => {
            dir = -dir;
            render();
        });

        const refreshBtn = document.createElement('button');

        refreshBtn.textContent = '刷新';
        refreshBtn.title = '重新拉取当前目录';

        refreshBtn.addEventListener('click', () => {
            if (loading) return;
            load(true);
        });

        const closeBtn = document.createElement('button');

        closeBtn.className = 'tm115-ds-close';
        closeBtn.textContent = '×';
        closeBtn.title = '关闭';

        closeBtn.addEventListener('click', hidePanel);

        actions.append(dirBtn, refreshBtn, closeBtn);
        header.append(title, actions);

        // 工具栏
        const toolbar = document.createElement('div');

        toolbar.className = 'tm115-ds-toolbar';

        filterEl = document.createElement('input');

        filterEl.className = 'tm115-ds-filter';
        filterEl.type = 'text';
        filterEl.placeholder = '筛选文件名…';

        filterEl.addEventListener('input', () => {
            keyword = filterEl.value.trim();
            render();
        });

        toolbar.append(filterEl);

        // 概要
        summaryEl = document.createElement('div');

        summaryEl.className = 'tm115-ds-summary';
        summaryEl.textContent = '共 0 个视频';

        // 列表
        listEl = document.createElement('div');

        listEl.className = 'tm115-ds-list';

        // 状态
        statusEl = document.createElement('div');

        statusEl.className = 'tm115-ds-status';
        statusEl.textContent = '准备就绪';

        panel.append(header, toolbar, summaryEl, listEl, statusEl);
        document.body.append(panel);
    }

    // =====================================
    // 13. 显示控制
    // =====================================

    function showPanel() {
        createPanel();

        panel.style.display = 'flex';

        load(false);
    }

    function hidePanel() {
        if (panel) panel.style.display = 'none';
    }

    function togglePanel() {
        createPanel();

        if (panel.style.display === 'flex') {
            hidePanel();
            return;
        }

        showPanel();
    }

    // 页面切换时同步入口的显示和面板里的目录
    function syncPage() {
        const filePage = isFilePage();

        if (btnEl) btnEl.style.display = filePage ? 'flex' : 'none';

        if (!filePage && panel) hidePanel();

        if (!filePage) return;

        const latest = getCid();

        if (panel && panel.style.display === 'flex' && latest && latest !== cid) {
            load(false);
        }
    }

    // =====================================
    // 14. 初始化
    // =====================================

    function init() {
        injectStyle();
        createButton();

        syncPage();

        // 115 是单页应用，目录切换不一定触发页面事件，
        // 用低频轮询兜住 URL 变化和 cid 变化
        setInterval(syncPage, 1000);

        // Alt + D 随时开关
        document.addEventListener('keydown', e => {
            if (!e.altKey || e.ctrlKey || e.metaKey) return;
            if (e.key.toLowerCase() !== 'd') return;

            e.preventDefault();

            if (!isFilePage()) {
                showToast('只在 115 文件列表页可用');
                return;
            }

            togglePanel();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }

})();
