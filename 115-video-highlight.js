
// ==UserScript==
// @name         115 高能时刻管理器
// @namespace    https://115.com/
// @version      1.6.0
// @description  115视频高能时刻收藏、持久化保存和快速跳转（支持旧版与新版 /players/video 播放页）
// @author       ChatGPT
// @match        https://115.com/*
// @match        https://*.115.com/*
// @match        https://115vod.com/*
// @match        https://*.115vod.com/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// ==/UserScript==

(() => {
    'use strict';

    // 不在 iframe 中运行，避免移动文件弹窗等嵌入页面出现功能
    if (window.top !== window.self) return;

    const STORE_KEY = '115_high_energy_bookmarks_v2';
    const OLD_STORE_KEY = '115_high_energy_bookmarks_v1';

    const PANEL_ID = 'tm115-he-panel';
    const STYLE_ID = 'tm115-he-style';
    const BALL_ID = 'tm115-he-ball';
    const TOAST_ID = 'tm115-he-toast';

    // 新版播放页把视频标识放在路径里：
    // https://115.com/players/video/<pick_code>
    const NEW_PLAYER_PATH = /^\/players\/video\/([^/?#]+)/;

    // 只有地址栏中带有这些参数的页面才认定为视频播放页
    // 115 官网首页（https://115.com/）等页面即使出现宣传视频，
    // 也不会显示高能时刻界面
    const VIDEO_ID_PARAMS = [
        'pickcode',
        'pick_code',
        'pickCode',
        'file_id',
        'fileid',
        'fileId',
        'vid'
    ];

    let activeVideo = null;
    let activeKey = '';
    let panel = null;
    let ball = null;
    let listNode = null;
    let statusNode = null;
    let toastNode = null;
    let toastTimer = null;
    let lastSignature = '';
    let observer = null;
    let scanTimer = null;
    let lastAddTime = 0;

    // =====================================
    // 1. 数据存储
    // =====================================

    function readStore() {
        try {
            return GM_getValue(STORE_KEY, {}) || {};
        } catch (e) {
            try {
                return JSON.parse(
                    localStorage.getItem(STORE_KEY) || '{}'
                );
            } catch (_) {
                return {};
            }
        }
    }

    function writeStore(data) {
        try {
            GM_setValue(STORE_KEY, data);
        } catch (e) {
            try {
                localStorage.setItem(
                    STORE_KEY,
                    JSON.stringify(data)
                );
            } catch (_) {
                setStatus('保存失败，请检查存储空间');
            }
        }
    }

    function readOldStore() {
        try {
            return GM_getValue(OLD_STORE_KEY, {}) || {};
        } catch (e) {
            try {
                return JSON.parse(
                    localStorage.getItem(OLD_STORE_KEY) || '{}'
                );
            } catch (_) {
                return {};
            }
        }
    }

    // =====================================
    // 2. 时间格式化
    // =====================================

    function formatTime(seconds) {
        seconds = Math.max(
            0,
            Math.floor(Number(seconds) || 0)
        );

        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = seconds % 60;

        if (h > 0) {
            return [
                String(h).padStart(2, '0'),
                String(m).padStart(2, '0'),
                String(s).padStart(2, '0')
            ].join(':');
        }

        return [
            String(m).padStart(2, '0'),
            String(s).padStart(2, '0')
        ].join(':');
    }

    // =====================================
    // 2.5 判断当前是否为 115 视频播放页
    // 115 官网首页、文件列表等页面不显示界面
    // =====================================

    function getPageParams() {
        const url = new URL(location.href);

        const params = new URLSearchParams(url.search);

        // 部分单页应用把参数放在 hash 中，
        // 例如 #/video?pickcode=xxxx
        if (url.hash) {
            const hash = url.hash.replace(/^#/, '');

            const queryIndex = hash.indexOf('?');

            const query = queryIndex >= 0
                ? hash.slice(queryIndex + 1)
                : hash;

            if (query) {
                new URLSearchParams(query).forEach(
                    (value, name) => {
                        if (value && !params.has(name)) {
                            params.set(name, value);
                        }
                    }
                );
            }
        }

        return params;
    }

    // 返回 "pickcode:d02hotvlplpxaxx0u" 这样的标识
    function getVideoPageId() {
        // 新版播放页：/players/video/<pick_code>
        // 路径里的标识优先，保证切换视频时书签跟着切换
        const pathMatch = location.pathname.match(NEW_PLAYER_PATH);

        if (pathMatch) {
            let code = pathMatch[1];

            try {
                code = decodeURIComponent(code);
            } catch (_) {}

            if (code) return 'pickcode:' + code;
        }

        const params = getPageParams();

        for (const name of VIDEO_ID_PARAMS) {
            const value = params.get(name);

            if (value) {
                return name + ':' + value;
            }
        }

        return '';
    }

    // 只有在 115 视频播放页（地址中带视频标识）才启用功能
    function isVideoPage() {
        if (!/(^|\.)(115|115vod)\.com$/i.test(location.hostname)) {
            return false;
        }

        return Boolean(getVideoPageId());
    }

    // =====================================
    // 3. 检测视频播放器
    // =====================================

    function isVisibleVideo(video) {
        if (!video || !video.isConnected) return false;

        const rect = video.getBoundingClientRect();
        const style = getComputedStyle(video);

        return (
            rect.width >= 300 &&
            rect.height >= 150 &&
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            Number(style.opacity || 1) > 0
        );
    }

    // 检测是否存在移动文件等弹窗
    function hasBlockingDialog() {
        const selectors = [
            '[role="dialog"]',
            '.layui-layer',
            '.layui-layer-shade',
            '.ant-modal',
            '.el-dialog',
            '.modal-dialog',
            '.weui-dialog'
        ];

        for (const selector of selectors) {
            const elements = document.querySelectorAll(selector);

            for (const el of elements) {
                const rect = el.getBoundingClientRect();
                const style = getComputedStyle(el);

                if (
                    rect.width > 150 &&
                    rect.height > 100 &&
                    style.display !== 'none' &&
                    style.visibility !== 'hidden' &&
                    Number(style.opacity || 1) > 0
                ) {
                    return true;
                }
            }
        }

        return false;
    }

    function getVideo() {
        // 非视频播放页（如 115 官网首页）一律不启用，
        // 避免把首页的宣传视频误认成播放器
        if (!isVideoPage()) return null;

        // 弹窗打开时不创建或显示高能时刻功能
        if (hasBlockingDialog()) return null;

        const videos = [
            ...document.querySelectorAll('video')
        ].filter(isVisibleVideo);

        if (!videos.length) return null;

        // 优先选择正在播放的视频
        const playing = videos.find(v =>
            !v.paused &&
            !v.ended &&
            v.readyState > 0
        );

        if (playing) return playing;

        // 其次选择可见面积最大的视频
        videos.sort((a, b) => {
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();

            return rb.width * rb.height -
                ra.width * ra.height;
        });

        return videos[0] || null;
    }

    // =====================================
    // 4. 获取视频唯一标识
    // =====================================

    function getVideoKey() {
        const url = new URL(location.href);

        const fileId = getVideoPageId();

        if (fileId) {
            return '115-file:' + fileId;
        }

        const page = url.origin + url.pathname;

        const title = (document.title || '')
            .replace(/\s*[-_|].*$/, '')
            .trim();

        return '115-page:' + page +
            '|title:' + title;
    }

    // =====================================
    // 5. 旧版本数据迁移
    // =====================================

    function migrateOldData(newKey) {
        const current = readStore();

        if (current[newKey]) return;

        const old = readOldStore();

        if (!old || !Object.keys(old).length) return;

        const url = new URL(location.href);
        const page = url.origin + url.pathname;

        const title = (document.title || '')
            .replace(/\s*[-_|].*$/, '')
            .trim();

        const oldPrefix = page + '|' + title + '|';

        const candidates = Object.keys(old).filter(
            key => key.startsWith(oldPrefix)
        );

        if (candidates.length === 1) {
            current[newKey] = old[candidates[0]];
            writeStore(current);
        }
    }

    // =====================================
    // 6. 书签数据操作
    // =====================================

    function getItems() {
        if (!activeKey) return [];

        const store = readStore();

        return Array.isArray(store[activeKey])
            ? store[activeKey]
            : [];
    }

    function saveItems(items) {
        if (!activeKey) return;

        const store = readStore();

        store[activeKey] = items;

        writeStore(store);
        renderList();
    }

    function setStatus(message) {
        if (statusNode) {
            statusNode.textContent = message;
        }
    }

    // =====================================
    // 6.5 轻提示 Toast
    // =====================================

    function showToast(message, duration = 1800) {
        if (!message || !document.body) return;

        // Toast 样式与面板共用同一个 style 标签，
        // 界面被移除后再次提示时补上样式
        injectStyle();

        if (!toastNode || !toastNode.isConnected) {
            toastNode = document.createElement('div');
            toastNode.id = TOAST_ID;
            toastNode.className = 'tm115-toast';

            document.body.append(toastNode);
        }

        toastNode.textContent = message;

        // 先移除再用 reflow 重新加上，连续提示时动画可以重新播放
        toastNode.classList.remove('tm115-toast-show');
        void toastNode.offsetWidth;
        toastNode.classList.add('tm115-toast-show');

        clearTimeout(toastTimer);

        toastTimer = setTimeout(() => {
            toastNode?.classList.remove('tm115-toast-show');
        }, duration);
    }

    // =====================================
    // 7. 添加高能时刻
    // =====================================

    function addBookmark() {
        if (!activeVideo || !activeVideo.isConnected) {
            scanVideo();
        }

        if (!activeVideo) {
            setStatus('尚未检测到视频');
            showToast('尚未检测到视频');
            return;
        }

        const now = Date.now();

        // 防止按钮和快捷键短时间重复触发
        if (now - lastAddTime < 500) return;
        lastAddTime = now;

        const time = Math.floor(
            activeVideo.currentTime || 0
        );

        const items = getItems();

        // 防止短时间内重复收藏
        if (items.some(x =>
            Math.abs(x.time - time) < 2
        )) {
            setStatus('附近已经存在一个书签');
            showToast('附近已经存在一个书签');
            return;
        }

        // 自动生成默认名称，不再弹出输入框
        let index = 1;

        while (items.some(x =>
            x.name === '高能时刻 ' + index
        )) {
            index++;
        }

        items.push({
            id: Date.now() + '_' +
                Math.random().toString(36).slice(2, 8),
            time: time,
            name: '高能时刻 ' + index
        });

        items.sort((a, b) => a.time - b.time);

        saveItems(items);

        setStatus('已保存：' + formatTime(time));

        // 不论面板是否展开，都用 Toast 反馈保存结果
        showToast('书签已保存：' + formatTime(time));
    }

    // =====================================
    // 8. 点击书签跳转
    // =====================================

    function jumpTo(time) {
        if (!activeVideo || !activeVideo.isConnected) {
            scanVideo();
        }

        if (!activeVideo) {
            setStatus('未检测到视频');
            return;
        }

        try {
            const target = Math.max(
                0,
                Number(time) || 0
            );

            if (Number.isFinite(activeVideo.duration)) {
                activeVideo.currentTime = Math.min(
                    target,
                    activeVideo.duration
                );
            } else {
                activeVideo.currentTime = target;
            }

            const result = activeVideo.play();

            if (result && result.catch) {
                result.catch(() => {});
            }

            setStatus(
                '已跳转至 ' + formatTime(target)
            );

        } catch (e) {
            setStatus('跳转失败，请检查播放器');
        }
    }

    // =====================================
    // 9. 编辑书签名称
    // =====================================

    function editBookmark(id) {
        const items = getItems();
        const item = items.find(x => x.id === id);

        if (!item) return;

        const name = prompt(
            '请输入新的书签名称：',
            item.name || '高能时刻'
        );

        if (name === null) return;

        item.name = name.trim() || item.name || '高能时刻';

        saveItems(items);
        setStatus('书签名称已修改');
    }

    // =====================================
    // 10. 删除书签
    // =====================================

    function deleteBookmark(id) {
        const items = getItems();
        const item = items.find(x => x.id === id);

        if (!item) return;

        if (!confirm(
            '确定删除书签「' + item.name + '」吗？'
        )) {
            return;
        }

        saveItems(
            items.filter(x => x.id !== id)
        );

        setStatus('书签已删除');
    }

    // =====================================
    // 11. 简约书签列表
    // =====================================

    function renderList() {
        if (!listNode) return;

        listNode.replaceChildren();

        const items = getItems();

        if (!items.length) {
            const empty = document.createElement('div');

            empty.className = 'tm115-empty';
            empty.textContent =
                '暂无书签，点击上方按钮添加';

            listNode.append(empty);

            return;
        }

        items.forEach(item => {
            const row = document.createElement('div');

            row.className = 'tm115-bookmark';

            const time = document.createElement('span');

            time.className = 'tm115-time';
            time.textContent = formatTime(item.time);

            const name = document.createElement('span');

            name.className = 'tm115-name';
            name.textContent = item.name || '高能时刻';

            const editBtn = document.createElement('button');

            editBtn.className = 'tm115-item-btn';
            editBtn.textContent = '编辑';
            editBtn.title = '修改书签名称';

            const deleteBtn = document.createElement('button');

            deleteBtn.className = 'tm115-item-btn tm115-delete';
            deleteBtn.textContent = '删除';
            deleteBtn.title = '删除这个书签';

            // 时间和名称点击均跳转
            time.addEventListener('click', () => {
                jumpTo(item.time);
            });

            name.addEventListener('click', () => {
                jumpTo(item.time);
            });

            // 独立编辑按钮
            editBtn.addEventListener('click', e => {
                e.stopPropagation();
                editBookmark(item.id);
            });

            // 独立删除按钮
            deleteBtn.addEventListener('click', e => {
                e.stopPropagation();
                deleteBookmark(item.id);
            });

            row.append(
                time,
                name,
                editBtn,
                deleteBtn
            );

            row.title = '单击时间或名称跳转';

            listNode.append(row);
        });
    }

    // =====================================
    // 12. 界面样式
    // 保留原 v1.2.0 面板样式
    // =====================================

    function injectStyle() {
        if (document.getElementById(STYLE_ID)) return;

        const style = document.createElement('style');

        style.id = STYLE_ID;

        style.textContent = `
            #${PANEL_ID} {
                position: fixed;
                right: 20px;
                bottom: 20px;
                width: 290px;
                max-height: 430px;
                z-index: 2147483000;

                color: #eee;
                background: #191b20;

                border: 1px solid #393d46;
                border-radius: 10px;

                box-shadow: 0 5px 25px #0008;

                font-family: Arial, "Microsoft YaHei", sans-serif;
                font-size: 13px;

                overflow: hidden;
            }

            #${PANEL_ID} * {
                box-sizing: border-box;
            }

            #${PANEL_ID} .tm115-header {
                height: 42px;

                display: flex;
                align-items: center;
                justify-content: space-between;

                padding: 0 12px;

                background: #242831;
                border-bottom: 1px solid #383d47;
            }

            #${PANEL_ID} .tm115-title {
                font-weight: bold;
                user-select: none;
            }

            #${PANEL_ID} .tm115-actions {
                display: flex;
                gap: 5px;
            }

            #${PANEL_ID} button {
                border: none;
                cursor: pointer;
                border-radius: 5px;

                padding: 5px 9px;

                color: white;
                background: #414957;

                font-size: 12px;
            }

            #${PANEL_ID} button:hover {
                background: #596477;
            }

            #${PANEL_ID} .tm115-body {
                padding: 10px;
            }

            #${PANEL_ID} .tm115-add {
                width: 100%;
                height: 34px;

                background: #2878e5;

                font-size: 13px;
                margin-bottom: 9px;
            }

            #${PANEL_ID} .tm115-add:hover {
                background: #3989f5;
            }

            #${PANEL_ID} .tm115-list {
                display: flex;
                flex-direction: column;
                gap: 4px;

                max-height: 310px;
                overflow-y: auto;
            }

            #${PANEL_ID} .tm115-bookmark {
                display: flex;
                align-items: center;
                gap: 7px;

                padding: 7px 6px;

                border-radius: 6px;
                background: #272b34;

                transition: background .15s;
            }

            #${PANEL_ID} .tm115-bookmark:hover {
                background: #35445c;
            }

            #${PANEL_ID} .tm115-time {
                color: #78b4ff;
                font-weight: bold;

                font-variant-numeric: tabular-nums;
                min-width: 57px;
                cursor: pointer;
            }

            #${PANEL_ID} .tm115-name {
                color: #eee;
                flex: 1;
                min-width: 0;

                overflow: hidden;
                white-space: nowrap;
                text-overflow: ellipsis;
                cursor: pointer;
            }

            #${PANEL_ID} .tm115-name:hover,
            #${PANEL_ID} .tm115-time:hover {
                color: #a6d0ff;
            }

            #${PANEL_ID} .tm115-item-btn {
                flex: 0 0 auto;
                padding: 4px 6px;
                font-size: 11px;
            }

            #${PANEL_ID} .tm115-delete:hover {
                background: #b83d48;
            }

            #${PANEL_ID} .tm115-empty {
                color: #9299a5;
                text-align: center;

                padding: 18px 5px;
                font-size: 12px;
            }

            #${PANEL_ID} .tm115-status {
                color: #9299a5;
                font-size: 11px;

                margin-top: 8px;
                min-height: 14px;
            }

            /* 悬浮球 */
            #${BALL_ID} {
                position: fixed;
                right: 22px;
                bottom: 22px;

                width: 44px;
                height: 44px;

                display: none;
                align-items: center;
                justify-content: center;

                z-index: 2147483001;

                border-radius: 50%;
                border: 1px solid #5b9df0;

                color: #fff;
                background: #2878e5;

                box-shadow: 0 4px 15px #0007;

                font-family: Arial, "Microsoft YaHei", sans-serif;
                font-size: 21px;
                font-weight: bold;

                cursor: pointer;
                user-select: none;

                transition:
                    background .15s,
                    transform .15s,
                    box-shadow .15s;
            }

            #${BALL_ID}:hover {
                background: #3989f5;
                transform: scale(1.08);
                box-shadow: 0 5px 18px #0009;
            }

            /* 轻提示 Toast */
            #${TOAST_ID} {
                position: fixed;
                right: 22px;
                bottom: 80px;

                max-width: 260px;
                padding: 9px 14px;

                z-index: 2147483002;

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

                transition:
                    opacity .18s,
                    transform .18s;
            }

            #${TOAST_ID}.tm115-toast-show {
                opacity: 1;
                transform: translateY(0);
            }
        `;

        document.head.append(style);
    }

    // =====================================
    // 13. 创建界面
    // =====================================

    function createUI() {
        if (document.getElementById(PANEL_ID)) return;

        injectStyle();

        // 悬浮球
        ball = document.createElement('div');

        ball.id = BALL_ID;
        ball.textContent = '✦';
        ball.title = '打开高能时刻';

        ball.addEventListener('click', () => {
            showPanel();
        });

        document.body.append(ball);

        // 主面板
        panel = document.createElement('div');

        panel.id = PANEL_ID;

        const header = document.createElement('div');

        header.className = 'tm115-header';

        const title = document.createElement('span');

        title.className = 'tm115-title';
        title.textContent = '✦ 高能时刻';

        const actions = document.createElement('div');

        actions.className = 'tm115-actions';

        // 隐藏按钮
        const hideBtn = document.createElement('button');

        hideBtn.textContent = '隐藏';

        hideBtn.addEventListener('click', hidePanel);

        actions.append(hideBtn);
        header.append(title, actions);

        // 主体
        const body = document.createElement('div');

        body.className = 'tm115-body';

        // 收藏按钮
        const addBtn = document.createElement('button');

        addBtn.className = 'tm115-add';
        addBtn.textContent = '+ 收藏当前播放位置';

        addBtn.addEventListener('click', addBookmark);

        // 书签列表
        listNode = document.createElement('div');

        listNode.className = 'tm115-list';

        // 状态提示
        statusNode = document.createElement('div');

        statusNode.className = 'tm115-status';
        statusNode.textContent = '等待检测视频';

        body.append(
            addBtn,
            listNode,
            statusNode
        );

        panel.append(header, body);

        document.body.append(panel);

        renderList();

        // 默认隐藏面板，只显示悬浮球
        // 避免面板遮挡 115 播放器控件
        hidePanel();
    }

    // =====================================
    // 14. 面板和悬浮球显示控制
    // =====================================

    function showPanel() {
        if (!panel || !ball) return;

        panel.style.display = 'block';
        ball.style.display = 'none';

        renderList();
    }

    function hidePanel() {
        if (!panel || !ball) return;

        panel.style.display = 'none';
        ball.style.display = 'flex';
    }

    function togglePanel() {
        if (!panel || !ball) return;

        const hidden =
            getComputedStyle(panel).display === 'none';

        if (hidden) {
            showPanel();
        } else {
            hidePanel();
        }
    }

    function removeUI() {
        document.getElementById(PANEL_ID)?.remove();
        document.getElementById(BALL_ID)?.remove();
        document.getElementById(TOAST_ID)?.remove();
        document.getElementById(STYLE_ID)?.remove();

        panel = null;
        ball = null;
        listNode = null;
        statusNode = null;
        toastNode = null;

        clearTimeout(toastTimer);
        toastTimer = null;
    }

    // =====================================
    // 15. 绑定当前视频
    // =====================================

    function bindVideo(video) {
        if (!video) {
            activeVideo = null;
            activeKey = '';
            lastSignature = '';

            removeUI();

            return;
        }

        const key = getVideoKey();

        const signature =
            key + '|' + (video.currentSrc || '');

        if (
            video === activeVideo &&
            key === activeKey &&
            signature === lastSignature
        ) {
            if (!panel) createUI();
            return;
        }

        activeVideo = video;
        activeKey = key;
        lastSignature = signature;

        migrateOldData(key);

        if (!panel) {
            createUI();
        } else {
            renderList();
        }

        setStatus(
            '已载入 ' + getItems().length + ' 个书签'
        );
    }

    // =====================================
    // 16. 视频扫描
    // =====================================

    function scanVideo() {
        const video = getVideo();
        bindVideo(video);
    }

    // =====================================
    // 17. 快捷键
    // =====================================

    document.addEventListener('keydown', e => {
        if (
            e.repeat ||
            e.ctrlKey ||
            e.altKey ||
            e.metaKey ||
            e.shiftKey
        ) {
            return;
        }

        const tag = (
            e.target?.tagName || ''
        ).toLowerCase();

        if (
            ['input', 'textarea', 'select'].includes(tag) ||
            e.target?.isContentEditable
        ) {
            return;
        }

        // B：收藏当前播放位置
        if (
            e.key.toLowerCase() === 'b'
        ) {
            e.preventDefault();
            addBookmark();
        }

        // V：显示 / 隐藏面板
        if (
            e.key.toLowerCase() === 'v'
        ) {
            e.preventDefault();

            if (!panel) {
                scanVideo();
            }

            togglePanel();
        }
    });

    // =====================================
    // 18. 初始化
    // =====================================

    function init() {
        // 首次检查，只有视频页面才创建界面
        scanVideo();

        // 监听播放器动态加载和页面变化
        observer = new MutationObserver(() => {
            clearTimeout(scanTimer);

            scanTimer = setTimeout(scanVideo, 400);
        });

        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['src', 'class', 'style']
        });

        // 定时扫描，兼容115动态播放器
        setInterval(scanVideo, 1500);

        // 播放器开始播放时重新检测
        document.addEventListener('play', e => {
            if (e.target?.tagName === 'VIDEO') {
                scanVideo();
            }
        }, true);

        // 点击面板以外的任何区域收起面板，只留下悬浮球
        // 捕获阶段监听，115 页面自身的 stopPropagation 也无法阻止
        const closeOnOutsideEvent = e => {
            if (!panel || panel.style.display === 'none') return;

            const target = e.target;

            if (!(target instanceof Node)) return;

            // 点在面板内部（按钮、列表、滚动条）时不收起
            if (panel.contains(target)) return;

            hidePanel();
        };

        // pointerdown 响应更及时，click 作为兜底
        document.addEventListener('pointerdown', closeOnOutsideEvent, true);
        document.addEventListener('click', closeOnOutsideEvent, true);

        // 页面切换时重新检测
        window.addEventListener('popstate', scanVideo);

        // 单页应用（pushState / replaceState）切换页面时立即重新判断，
        // 从播放页回到首页等情况会马上移除界面
        for (const method of ['pushState', 'replaceState']) {
            const original = history[method];

            if (typeof original !== 'function') continue;

            history[method] = function (...args) {
                const result = original.apply(this, args);

                clearTimeout(scanTimer);
                scanTimer = setTimeout(scanVideo, 0);

                return result;
            };
        }

        window.addEventListener('pageshow', () => {
            setTimeout(scanVideo, 500);
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener(
            'DOMContentLoaded',
            init,
            { once: true }
        );
    } else {
        init();
    }

})();
