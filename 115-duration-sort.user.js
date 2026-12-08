// ==UserScript==
// @name         115 视频时长排序
// @namespace    https://115.com/
// @version      1.1.0
// @description  在 115 文件列表里按视频时长（play_long）排序，支持升降序、按文件名筛选、点击播放、批量删除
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

    // 删除接口：115 的「删除」是移入回收站，可在回收站还原
    const DELETE_API = 'https://webapi.115.com/rb/delete';

    // 一次删除请求带多少个文件；115 对写操作限频，
    // 批次之间必须留间隔，否则容易被临时限制
    const DELETE_CHUNK = 50;
    const DELETE_GAP = 1500;

    // 列表结果的本地缓存：同一个目录 6 小时内不重复拉取
    // v2 起每条记录多了 fid（批量删除要用），旧缓存直接废弃
    const CACHE_KEY = '115_duration_sort_cache_v2';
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
    let deleteBtn = null;
    let selectAllEl = null;
    let toastEl = null;
    let toastTimer = null;

    let cid = '';            // 当前目录 id
    let items = [];          // 当前目录下所有视频（含时长）
    let dir = -1;            // -1 降序（长的在前），1 升序
    let keyword = '';        // 文件名筛选
    let loading = false;
    let loadToken = 0;       // 防止旧请求覆盖新目录

    let selected = new Set(); // 勾选的文件 key（见 itemKey）
    let deleting = false;     // 删除进行中，防止重入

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
            .slice(0, CACHE_MAX_DIRS);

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
            fid: String(item.fid || ''),
            pc: String(item.pc || ''),
            n: String(item.n || '未命名'),
            s: Number(item.s) || 0,
            t: String(item.t || ''),
            play_long: Math.max(0, Math.floor(Number(item.play_long) || 0))
        };
    }

    // 勾选状态用 fid 标识（删除也用它）；
    // 万一某些视图没有 fid，退回 pickcode 或文件名
    function itemKey(item) {
        return String(item.fid || item.pc || item.n);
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
        if (deleting) return;

        if (clickInPage(item)) {
            showToast('已在列表中找到，正在播放：' + item.n);
            return;
        }

        showToast('列表里没有这一项，尝试用播放链接打开');
        openPlayer(item);
    }

    // =====================================
    // 8. 勾选与批量删除
    // =====================================

    function toggleSelect(item, on) {
        const key = itemKey(item);

        if (on) selected.add(key);
        else selected.delete(key);

        render();
    }

    function clearSelection() {
        selected.clear();

        if (selectAllEl) {
            selectAllEl.checked = false;
            selectAllEl.indeterminate = false;
        }
    }

    // 全选只作用于「当前筛选后可见」的条目，
    // 这样先筛选再全选删除，就是按条件批量删
    function toggleSelectAll(on) {
        for (const item of visibleItems()) {
            const key = itemKey(item);

            if (on) selected.add(key);
            else selected.delete(key);
        }

        render();
    }

    function selectedItems() {
        return items.filter(item => selected.has(itemKey(item)));
    }

    // 选中项可能因为刷新而消失，清掉悬空 key
    function pruneSelection() {
        const alive = new Set(items.map(itemKey));

        for (const key of [...selected]) {
            if (!alive.has(key)) selected.delete(key);
        }
    }

    function updateSelectAllState() {
        if (!selectAllEl) return;

        const list = visibleItems();
        const picked = list.filter(item => selected.has(itemKey(item))).length;

        selectAllEl.checked = Boolean(list.length) && picked === list.length;
        selectAllEl.indeterminate = picked > 0 && picked < list.length;
        selectAllEl.disabled = deleting || !list.length;
    }

    // 删除（移入回收站）。115 要求删除操作不能并发，
    // 所以这里串行分批，批与批之间 sleep
    async function deleteChunk(fids) {
        const body = new URLSearchParams();

        for (const id of fids) body.append('fid[]', id);

        body.set('pid', cid || '0');

        // 跳过「文件将移入回收站」之类的二次确认
        body.set('ignore_warn', '1');

        const resp = await fetch(DELETE_API, {
            method: 'POST',
            credentials: 'include',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                Accept: 'application/json, text/plain, */*'
            },
            body: body.toString()
        });

        if (!resp.ok) throw new Error('HTTP ' + resp.status);

        const json = await resp.json();

        if (!json || json.state === false) {
            throw new Error(
                (json && (json.error || json.msg)) || '删除接口返回失败'
            );
        }

        return json;
    }

    function setBusy(busy) {
        if (deleteBtn) {
            deleteBtn.disabled = busy;
            deleteBtn.textContent = busy ? '删除中…' : '删除选中';
        }

        if (selectAllEl) selectAllEl.disabled = busy || !visibleItems().length;
    }

    async function deleteSelected() {
        if (deleting || loading) return;

        const targets = selectedItems();

        if (!targets.length) {
            showToast('还没有选中任何视频');
            return;
        }

        if (targets.some(item => !item.fid)) {
            showToast('部分条目没有文件 id，请先点「刷新」重新拉取');
            return;
        }

        const count = targets.length;
        const totalDuration = targets.reduce((sum, item) => sum + item.play_long, 0);
        const totalSize = targets.reduce((sum, item) => sum + item.s, 0);

        const preview = targets.slice(0, 6).map(item =>
            '· ' + item.n +
            (item.play_long ? '（' + fmtDuration(item.play_long) + '）' : '')
        ).join('\n');

        const more = count > 6 ? '\n… 还有 ' + (count - 6) + ' 个' : '';

        const ok = confirm(
            '确定删除这 ' + count + ' 个视频吗？\n\n' +
            '合计时长 ' + fmtDuration(totalDuration) +
            ' · ' + fmtSize(totalSize) + '\n\n' +
            preview + more + '\n\n' +
            '删除后文件会进入 115 回收站，可以在回收站还原。'
        );

        if (!ok) return;

        // 数量大时再确认一次，避免手滑
        if (count >= 100) {
            const again = confirm(
                '本次要删除 ' + count + ' 个视频，数量较多，再确认一次？'
            );

            if (!again) return;
        }

        const fids = targets.map(item => String(item.fid));

        let done = 0;
        let lastError = '';

        deleting = true;
        setBusy(true);

        try {
            for (let i = 0; i < fids.length; i += DELETE_CHUNK) {
                const chunk = fids.slice(i, i + DELETE_CHUNK);

                setStatus(
                    '正在删除 ' +
                    Math.min(i + DELETE_CHUNK, fids.length) +
                    ' / ' + fids.length + '…'
                );

                try {
                    await deleteChunk(chunk);
                    done += chunk.length;

                    // 只移除这一批成功的条目，失败的原样保留方便重试
                    const gone = new Set(chunk);

                    items = items.filter(item => !gone.has(String(item.fid)));
                } catch (e) {
                    lastError = e && e.message ? e.message : String(e);
                }

                pruneSelection();
                render();

                if (i + DELETE_CHUNK < fids.length) await sleep(DELETE_GAP);
            }
        } finally {
            deleting = false;
            setBusy(false);
        }

        pruneSelection();
        saveCached(cid, items);
        render();

        if (done) {
            const failed = count - done;

            setStatus(
                '已删除 ' + done + ' 个视频' +
                (failed ? '，' + failed + ' 个失败：' + lastError : '') +
                '（可在 115 回收站还原，刷新原列表后同步）'
            );

            showToast(
                '已删除 ' + done + ' 个视频' +
                (failed ? '，' + failed + ' 个失败' : '') +
                '，可在回收站还原',
                failed ? 4000 : 2400
            );
        } else {
            setStatus('删除失败：' + lastError);
            showToast('删除失败：' + lastError, 4000);
        }
    }

    // =====================================
    // 9. 轻提示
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
    // 10. 渲染
    // =====================================

    function setStatus(text) {
        if (statusEl) statusEl.textContent = text;
    }

    function buildRow(item) {
        const row = document.createElement('div');

        const key = itemKey(item);
        const picked = selected.has(key);

        row.className = 'tm115-ds-row' + (picked ? ' tm115-ds-checked' : '');
        row.title = item.n + '\n点击播放，勾选后可批量删除';

        // 勾选框：点它只切换选中，不触发播放
        const box = document.createElement('input');

        box.type = 'checkbox';
        box.className = 'tm115-ds-check';
        box.checked = picked;
        box.disabled = deleting;
        box.title = '勾选后可批量删除';

        box.addEventListener('click', e => e.stopPropagation());
        box.addEventListener('change', () => toggleSelect(item, box.checked));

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

        row.append(box, dur, name, meta);

        row.addEventListener('click', () => playItem(item));

        return row;
    }

    // keepScroll=false 时回到顶部（换目录、排序、筛选时用），
    // 勾选 / 删除时保持当前位置，避免列表跳回顶上
    function render(keepScroll = true) {
        if (!listEl) return;

        const scrollTop = keepScroll ? listEl.scrollTop : 0;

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
        listEl.scrollTop = scrollTop;

        renderSummary();
        updateSelectAllState();

        if (deleteBtn) {
            deleteBtn.disabled = deleting || loading || !selected.size;
        }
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

        if (selected.size) {
            parts.push('已选 ' + selected.size + ' 个');
        }

        if (dirBtn) {
            dirBtn.textContent = dir === -1 ? '时长 ↓' : '时长 ↑';
        }

        summaryEl.textContent = parts.join(' · ');
    }

    // =====================================
    // 11. 载入目录
    // =====================================

    async function load(force) {
        const current = getCid();

        if (!current) {
            setStatus('没识别到当前目录，请进入 115 的文件列表后重试');
            return;
        }

        if (current !== cid) clearSelection();

        cid = current;

        const token = ++loadToken;

        if (!force) {
            const cached = getCached(cid);

            if (cached) {
                items = cached.items;
                pruneSelection();
                render(false);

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
        render(false);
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
            pruneSelection();
            render(false);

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

                if (items.length) render(false);
            }
        }
    }

    // =====================================
    // 12. 界面样式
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

                width: 470px;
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

            #${PANEL_ID} .tm115-ds-row.tm115-ds-checked {
                background: #2f3d52;
                box-shadow: inset 0 0 0 1px #3f6ea8;
            }

            #${PANEL_ID} .tm115-ds-check {
                flex: 0 0 auto;

                width: 14px;
                height: 14px;
                margin: 0;

                accent-color: #2878e5;
                cursor: pointer;
            }

            #${PANEL_ID} .tm115-ds-selectall {
                display: flex;
                align-items: center;
                gap: 4px;

                color: #cfd6e0;
                font-size: 12px;
                white-space: nowrap;

                cursor: pointer;
                user-select: none;
            }

            #${PANEL_ID} .tm115-ds-delete {
                flex: 0 0 auto;

                background: #8f2f38;
                white-space: nowrap;
            }

            #${PANEL_ID} .tm115-ds-delete:hover {
                background: #b83d48;
            }

            #${PANEL_ID} .tm115-ds-delete:disabled {
                color: #7b828d;
                background: #3a3f47;

                cursor: default;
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
    // 13. 创建界面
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
            render(false);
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
            render(false);
        });

        // 全选（只作用于当前筛选结果）
        const selectAllWrap = document.createElement('label');

        selectAllWrap.className = 'tm115-ds-selectall';
        selectAllWrap.title = '全选当前筛选结果';

        selectAllEl = document.createElement('input');

        selectAllEl.type = 'checkbox';
        selectAllEl.className = 'tm115-ds-check';
        selectAllEl.disabled = true;

        selectAllEl.addEventListener('change', () => {
            toggleSelectAll(selectAllEl.checked);
        });

        selectAllWrap.append(selectAllEl, document.createTextNode('全选'));

        // 批量删除
        deleteBtn = document.createElement('button');

        deleteBtn.className = 'tm115-ds-delete';
        deleteBtn.textContent = '删除选中';
        deleteBtn.title = '把勾选的视频移入 115 回收站';
        deleteBtn.disabled = true;

        deleteBtn.addEventListener('click', deleteSelected);

        toolbar.append(filterEl, selectAllWrap, deleteBtn);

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
    // 14. 显示控制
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
    // 15. 初始化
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
