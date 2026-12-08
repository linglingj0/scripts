
// ==UserScript==
// @name         色花堂新帖监控 v6
// @namespace    https://www.sehuatang.org/
// @version      6.6.1
// @description  多关键词监控、搜索/最新发表双模式、板块排除、只检查新主题、通知点击打开帖子、失败冷却
// @match        *://www.sehuatang.org/*
// @match        *://sehuatang.org/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        GM_registerMenuCommand
// @grant        GM_openInTab
// @connect      www.sehuatang.org
// @connect      sehuatang.org
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const BASE = 'https://www.sehuatang.org';

    const CONFIG_KEY = 'sth_monitor_config_v5';
    const HISTORY_KEY = 'sth_monitor_history_v3';

    // 跨标签页互斥：Web Locks API，同一个锁名在同一来源下全局唯一，
    // 页面关闭或崩溃时锁会自动释放，不需要手动超时清理
    const LOCK_NAME = 'sth_monitor_check';

    // 上次开始检查的时间，用来让「刚打开的新标签页」跳过检查
    const LAST_CHECK_KEY = 'sth_monitor_last_check_v6';

    // formhash 会话内稳定，缓存起来避免每个关键词都先请求一次搜索首页
    const FORMHASH_KEY = 'sth_monitor_formhash_v6';
    const FORMHASH_TTL = 30 * 60 * 1000;

    // 最近命中列表与上一轮检查结果，持久化后新标签页也能看到
    const RECENT_KEY = 'sth_monitor_recent_v6';
    const STATE_KEY = 'sth_monitor_state_v6';
    const RECENT_LIMIT = 30;

    // 健康状态：连续失败计数与冷却截止时间（跨标签页共享）
    const HEALTH_KEY = 'sth_monitor_health_v6';
    const COOLDOWN_MINUTES = {
        login: 60,
        challenge: 30,
        blocked: 15
    };

    // Web Locks 不可用（非安全上下文/旧浏览器）时的降级租约
    const FALLBACK_LOCK_KEY = 'sth_monitor_lease_v6';
    const FALLBACK_LEASE_MS = 5 * 60 * 1000;

    const TAB_ID =
        Math.random().toString(36).slice(2) +
        Date.now().toString(36);

    // 每个关键词保留的历史 ID 上限、单次最多通知条数
    const HISTORY_LIMIT = 1000;
    const NOTIFY_LIMIT = 10;

    const DEFAULT_CONFIG = {
        keywords: ['小痛仰', '白虎喵'],
        interval: 5,
        enabled: true,

        // search：站内搜索，能匹配正文/回复，每个关键词一次请求
        // guide：最新发表列表，每轮只请求一次，但只匹配标题
        source: 'search',

        // 板块名包含这些词的帖子直接跳过
        excludeBoards: ['求片问答悬赏区']
    };

    // 旧版本可能存了字符串间隔或空关键词，统一归一化
    function normalizeConfig(raw) {
        const merged = Object.assign({}, DEFAULT_CONFIG, raw || {});

        const keywords = Array.isArray(merged.keywords)
            ? merged.keywords
                .map(x => String(x).trim())
                .filter(Boolean)
            : DEFAULT_CONFIG.keywords;

        const excludeBoards = Array.isArray(merged.excludeBoards)
            ? merged.excludeBoards
                .map(x => String(x).trim())
                .filter(Boolean)
            : DEFAULT_CONFIG.excludeBoards;

        return {
            keywords: keywords.length ? keywords : DEFAULT_CONFIG.keywords,
            interval: Number(merged.interval) || DEFAULT_CONFIG.interval,
            enabled: merged.enabled !== false,
            source: merged.source === 'guide' ? 'guide' : 'search',
            excludeBoards
        };
    }

    let config = normalizeConfig(GM_getValue(CONFIG_KEY, {}));

    let timer = null;
    let checking = false;
    let panel = null;

    // 同一轮检查里同一个帖子只通知一次：多个关键词可能同时命中它
    const notifiedThisRun = new Set();

    const storedState = GM_getValue(STATE_KEY, null) || {};

    let statusText = '监控已启动';

    // 旧版本只把「上次检查」存成格式化字符串；新版本改成只认时间戳，
    // 这里仅作为迁移时的兜底文案
    let legacyLastCheckText = storedState.lastCheck || '';

    let detailText = storedState.detail || '';

    const sleep = ms =>
        new Promise(resolve => setTimeout(resolve, ms));

    function saveConfig() {
        GM_setValue(CONFIG_KEY, config);
    }

    function cleanKeywords(text) {
        return [...new Set(
            text.split(/\r?\n/)
                .map(x => x.trim())
                .filter(Boolean)
        )];
    }

    function escapeHtml(value) {
        return String(value == null ? '' : value).replace(
            /[&<>"']/g,
            ch => ({
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#39;'
            }[ch])
        );
    }

    // 把上一轮结果写进 GM 存储，新标签页打开也能看到
    function saveState() {
        GM_setValue(STATE_KEY, {
            lastCheck: lastCheckLabel(),
            detail: detailText,
            ts: Date.now()
        });
    }

    function getRecent() {
        const value = GM_getValue(RECENT_KEY, []);
        return Array.isArray(value) ? value : [];
    }

    function addRecent(keyword, posts) {
        if (!posts.length) return;

        const now = Date.now();
        const atText = new Date(now).toLocaleString();
        const current = getRecent();
        const seen = new Set(current.map(item => item.tid));

        const fresh = posts
            .filter(post => !seen.has(post.tid || post.id))
            .map(post => ({
                tid: post.tid || post.id,
                keyword,
                title: post.title,
                url: post.url,
                publishTime: post.publishTime || '',
                at: now,
                atText
            }));

        if (!fresh.length) return;

        GM_setValue(
            RECENT_KEY,
            [...fresh, ...current].slice(0, RECENT_LIMIT)
        );
    }

    // 删掉不再监控的关键词留下的历史，避免 GM 存储无限增长
    function pruneHistory(keywords) {
        const history = getHistory();
        const keep = new Set(keywords);

        let changed = false;

        for (const keyword of Object.keys(history)) {
            if (!keep.has(keyword)) {
                delete history[keyword];
                changed = true;
            }
        }

        if (changed) GM_setValue(HISTORY_KEY, history);
    }

    function checkError(kind, message) {
        const error = new Error(message);
        error.kind = kind;
        return error;
    }

    const HEALTH_DEFAULTS = {
        cooldownUntil: 0,
        reason: '',
        consecutiveFailures: 0,
        alertSent: false
    };

    function getHealth() {
        const value = GM_getValue(HEALTH_KEY, null);

        return Object.assign(
            {},
            HEALTH_DEFAULTS,
            value && typeof value === 'object' ? value : {}
        );
    }

    function saveHealth(patch) {
        GM_setValue(HEALTH_KEY, Object.assign(getHealth(), patch));
    }

    function cooldownRemaining() {
        return Math.max(
            0,
            Number(getHealth().cooldownUntil || 0) - Date.now()
        );
    }

    // 冷却结束后重置提醒标记，下一次再出问题还能提醒一次
    function clearExpiredCooldown() {
        const health = getHealth();

        if (health.cooldownUntil && Date.now() >= health.cooldownUntil) {
            saveHealth({
                cooldownUntil: 0,
                reason: '',
                alertSent: false
            });
        }
    }

    // 其他标签页保存设置后同步到本页
    function applyRemoteConfig(rawConfig) {
        config = normalizeConfig(rawConfig);

        syncPanelFields();
        restartTimer();

        // 正在检查时不要把进度提示覆盖掉
        if (!checking) {
            statusText = '设置已由其他标签页更新';
        }

        updatePanel();
    }

    function watchConfigChanges() {
        if (typeof GM_addValueChangeListener !== 'function') return;

        GM_addValueChangeListener(
            CONFIG_KEY,
            (name, oldValue, newValue, remote) => {
                // 本标签页自己的写入不需要再处理一次
                if (!remote) return;

                applyRemoteConfig(newValue);
            }
        );
    }

    function request(url, method = 'GET', data = '') {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method,
                url,
                data: data || undefined,
                timeout: 30000,

                headers: {
                    'Referer': BASE + '/',
                    ...(data ? {
                        'Content-Type':
                            'application/x-www-form-urlencoded'
                    } : {})
                },

                onload: response => {
                    if (
                        response.status >= 200 &&
                        response.status < 300
                    ) {
                        resolve(response.responseText);
                        return;
                    }

                    const error = checkError(
                        'http',
                        'HTTP ' + response.status
                    );

                    error.status = response.status;
                    reject(error);
                },

                onerror: () =>
                    reject(checkError('network', '网络请求失败')),

                ontimeout: () =>
                    reject(checkError('timeout', '请求超时'))
            });
        });
    }

    function extractFormhash(html) {
        const doc = new DOMParser().parseFromString(
            html,
            'text/html'
        );

        const input = doc.querySelector(
            'input[name="formhash"]'
        );

        if (input && input.value) {
            return input.value;
        }

        const match = html.match(
            /name=["']formhash["'][^>]*value=["']([^"']+)["']/i
        );

        return match ? match[1] : null;
    }

    function getCachedFormhash() {
        const cached = GM_getValue(FORMHASH_KEY, null);

        if (
            cached &&
            cached.value &&
            Date.now() - Number(cached.ts || 0) < FORMHASH_TTL
        ) {
            return cached.value;
        }

        return null;
    }

    async function fetchFormhash() {
        const html = await request(BASE + '/search.php?mod=forum');
        const formhash = extractFormhash(html);

        if (!formhash) {
            throw checkError(
                'login',
                '无法获取 formhash，可能需要登录或页面结构改变'
            );
        }

        GM_setValue(FORMHASH_KEY, {
            value: formhash,
            ts: Date.now()
        });

        return formhash;
    }

    // formhash 失效时清掉缓存，下一次请求重新取
    function invalidateFormhash() {
        GM_setValue(FORMHASH_KEY, null);
    }

    async function searchKeyword(keyword) {
        // 缓存命中就直接搜，省掉每个关键词一次搜索首页请求
        const formhash =
            getCachedFormhash() ||
            await fetchFormhash();

        const params = new URLSearchParams({
            mod: 'forum',
            srchtxt: keyword,
            formhash,
            searchsubmit: 'true',
            orderby: 'lastpost',
            ascdesc: 'desc'
        });

        const url = BASE + '/search.php?' + params.toString();

        try {
            const html = await request(url);

            if (looksLikeChallenge(html)) {
                invalidateFormhash();
                throw checkError(
                    'challenge',
                    '返回了验证页面，可能触发网站限制'
                );
            }

            return html;

        } catch (error) {
            // 已经是验证页/登录问题，直接上抛，不再重试
            if (error.kind === 'challenge' || error.kind === 'login') {
                throw error;
            }

            // 403/429 说明已经被限制，重试只会让情况更糟
            if (error.status === 403 || error.status === 429) {
                throw checkError(
                    'blocked',
                    'HTTP ' + error.status + '，可能触发了访问限制'
                );
            }

            // 请求失败可能意味着 formhash 已失效（重新登录、会话过期）
            invalidateFormhash();

            await sleep(15000);

            // POST 前尝试换一个新的 formhash，拿不到就退回旧的
            let postFormhash = formhash;

            try {
                postFormhash = await fetchFormhash();
            } catch (_) {
                postFormhash = formhash;
            }

            const postData = new URLSearchParams({
                srchtxt: keyword,
                formhash: postFormhash,
                searchsubmit: 'yes'
            }).toString();

            const html = await request(
                BASE + '/search.php?mod=forum',
                'POST',
                postData
            );

            if (looksLikeChallenge(html)) {
                throw checkError('challenge', 'POST 返回验证页面');
            }

            return html;
        }
    }

    // 「最新发表」列表：一次请求覆盖所有关键词，只包含新主题
    async function fetchGuideHtml() {
        let html;

        try {
            html = await request(
                BASE + '/forum.php?mod=guide&view=newthread'
            );
        } catch (error) {
            if (error.status === 403 || error.status === 429) {
                throw checkError(
                    'blocked',
                    'HTTP ' + error.status + '，可能触发了访问限制'
                );
            }

            throw error;
        }

        if (looksLikeChallenge(html)) {
            throw checkError(
                'challenge',
                '最新发表页返回了验证页面'
            );
        }

        return html;
    }

    function looksLikeChallenge(html) {
        return /验证码|安全验证|访问过于频繁|人机验证|captcha/i.test(
            html.slice(0, 15000)
        );
    }

    function getTid(href) {
        const patterns = [
            /thread-(\d+)-/i,
            /[?&]tid=(\d+)/i,
            /[?&]ptid=(\d+)/i
        ];

        for (const pattern of patterns) {
            const match = href.match(pattern);
            if (match) return match[1];
        }

        return null;
    }

    // 从帖子结果附近提取时间
    function extractPostTime(link) {
        const container = link.closest(
            'li.pbw, .pbw, .bm_c, .tl, tr, li'
        ) || link.parentElement;

        if (!container) {
            return '未获取到发布时间';
        }

        // 优先读取机器可识别的时间属性
        const timeElements = [
            ...container.querySelectorAll(
                'time[datetime], time[title], ' +
                '[data-time], [datetime]'
            )
        ];

        for (const el of timeElements) {
            const value =
                el.getAttribute('datetime') ||
                el.getAttribute('data-time') ||
                el.getAttribute('title');

            if (value) {
                const formatted = formatTime(value);
                if (formatted) return formatted;
            }
        }

        // 再尝试读取常见 Discuz 时间元素
        const candidates = [
            ...container.querySelectorAll(
                '.xg1, .xi1, .by, .authi, em, span, cite'
            )
        ];

        const timeRegex =
            /\b(20\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?|\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}|今天\s*\d{1,2}:\d{2}|昨天\s*\d{1,2}:\d{2})\b/;

        for (const el of candidates) {
            const text = (el.textContent || '').trim();
            const match = text.match(timeRegex);

            if (match) {
                return match[1];
            }
        }

        // 最后在帖子结果区域文本中寻找时间
        const text = container.textContent || '';
        const match = text.match(timeRegex);

        if (match) return match[1];

        return '未获取到发布时间';
    }

    function formatTime(value) {
        if (!value) return null;

        const text = String(value).trim();

        // 处理常见时间格式
        const match = text.match(
            /(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/
        );

        if (match) {
            const year = match[1];
            const month = match[2].padStart(2, '0');
            const day = match[3].padStart(2, '0');

            if (match[4]) {
                return `${year}-${month}-${day} ${match[4].padStart(2, '0')}:${match[5]}`;
            }

            return `${year}-${month}-${day}`;
        }

        // ISO 日期格式
        const date = new Date(text);

        if (!Number.isNaN(date.getTime())) {
            return date.toLocaleString();
        }

        return null;
    }

    // 结果列表容器：搜索结果 .slst、版块列表 #threadlist 等。
    // 锚定容器可以避开侧栏「热帖 / 相关帖子 / 最新回复」里的链接。
    const CONTAINER_SELECTORS = [
        '.slst',
        '#threadlist',
        '#threadlisttableid',
        '.tl',
        'table.datatable'
    ];

    // 多个候选容器时选主题链接最多的那个；一个链接都没有就取第一个存在的，
    // 这样「0 结果」页不会被误判成「结构变了」
    function pickResultContainer(doc) {
        let best = null;
        let bestCount = 0;
        let first = null;

        for (const selector of CONTAINER_SELECTORS) {
            const el = doc.querySelector(selector);

            if (!el) continue;

            if (!first) first = el;

            let count = 0;

            for (const link of el.querySelectorAll('a[href]')) {
                if (getTid(link.getAttribute('href') || '')) count++;
            }

            if (count > bestCount) {
                best = el;
                bestCount = count;
            }
        }

        return best || first;
    }

    // 同一个 tid 可能对应多个链接（标题、作者、图标），
    // 标题链接一般是 a.xst / 位于 h3 内，用打分挑最像标题的那个
    function linkScore(link) {
        const text = (link.textContent || '').trim();
        let score = 0;

        if (text.length >= 4) score += 1;
        if (text.length >= 8) score += 1;

        if (
            typeof link.matches === 'function' &&
            link.matches('a.xst')
        ) {
            score += 3;
        }

        if (
            typeof link.closest === 'function' &&
            link.closest('h3, h2')
        ) {
            score += 2;
        }

        return score;
    }

    // 搜索结果每一行都带版块链接：
    //   <li class="pbw"><h3><a>标题</a></h3>
    //     <p><span>时间</span> - <span>作者</span> -
    //        <span><a href="forum.php?mod=forumdisplay&fid=N">版块名</a></span></p></li>
    // 找不到版块信息时返回空字符串，不会误排除
    function extractBoard(link) {
        const row = link.closest('li.pbw, .pbw, tr, tbody')
            || link.parentElement;

        if (!row || typeof row.querySelector !== 'function') {
            return '';
        }

        const boardLink = row.querySelector('a[href*="forumdisplay"]');

        if (!boardLink) return '';

        return (boardLink.textContent || '')
            .trim()
            .replace(/\s+/g, ' ');
    }

    function collectPosts(root) {
        const found = new Map();

        const links = [...root.querySelectorAll('a[href]')];

        for (const link of links) {
            const href = link.getAttribute('href') || '';
            const tid = getTid(href);

            if (!tid) continue;

            let title = (link.textContent || '')
                .trim()
                .replace(/\s+/g, ' ');

            if (!title || title.length < 2) {
                const parent = link.closest(
                    'h3, h2, .xst, .pbw'
                );

                if (parent) {
                    title = parent.textContent
                        .trim()
                        .replace(/\s+/g, ' ');
                }
            }

            if (!title || title.length < 2) continue;

            if (/^(查看|回复|引用|收藏|举报|分享|支持)$/i.test(title)) {
                continue;
            }

            let url;

            try {
                url = new URL(href, BASE).href;
            } catch (_) {
                continue;
            }

            const score = linkScore(link);
            const existing = found.get(tid);

            if (existing && existing.score >= score) continue;

            found.set(tid, {
                id: tid,
                title,
                url,
                publishTime: extractPostTime(link),
                board: extractBoard(link),
                score
            });
        }

        return [...found.values()].map(post => ({
            id: post.id,
            title: post.title,
            url: post.url,
            publishTime: post.publishTime,
            board: post.board
        }));
    }

    function parsePosts(html) {
        const doc = new DOMParser().parseFromString(
            html,
            'text/html'
        );

        const pageTitle = doc.title || '(无标题)';

        // 用 textContent 兜底：DOMParser 生成的文档里 innerText 不一定可用
        const pageText = (
            doc.body?.textContent ||
            doc.body?.innerText ||
            ''
        ).replace(/\s+/g, ' ').trim();

        const box = pickResultContainer(doc);

        const scoped = !!box;
        let posts = box ? collectPosts(box) : [];

        // 没有列表容器时，先确认页面确实不是「无结果」，
        // 再退回全页扫描；否则 0 结果页会命中侧栏推荐位，误报成新帖
        const noResult =
            /没有找到|没有匹配|无相关|无搜索结果/.test(pageText);

        // 登录页同样不能走全页兜底，否则登录提示页里的链接会被当成结果
        const loginLike =
            /请先登录|立即登录|尚未登录|登录后才能|您还未登录/.test(pageText);

        if (!box && !noResult && !loginLike) {
            posts = collectPosts(doc);
        }

        return {
            posts,
            scoped,
            loginLike,
            pageTitle,
            pageText: pageText.slice(0, 350)
        };
    }

    function getHistory() {
        const value = GM_getValue(HISTORY_KEY, {});

        return value && typeof value === 'object' && !Array.isArray(value)
            ? value
            : {};
    }

    // 兼容三种历史格式：
    //   旧版       keyword -> [tid, ...]
    //   上一版     keyword -> { ids, updated }
    //   本版       keyword -> { ids, notified, updated }
    function normalizeHistoryEntry(entry) {
        if (Array.isArray(entry)) {
            return { ids: entry, notified: {} };
        }

        if (entry && Array.isArray(entry.ids)) {
            return {
                ids: entry.ids,

                notified:
                    entry.notified &&
                    typeof entry.notified === 'object'
                        ? entry.notified
                        : {}
            };
        }

        return null;
    }

    function pruneNotified(notified) {
        return Object.fromEntries(
            Object.entries(notified)
                .sort((a, b) => b[1] - a[1])
                .slice(0, HISTORY_LIMIT)
        );
    }

    function openPost(url) {
        if (!url) return;

        GM_openInTab(url, {
            active: true,
            insert: true
        });
    }

    // 新帖通知：标题 + 发布时间，点击直接打开帖子
    function notifyNewPost(keyword, post) {
        const publishTime = post.publishTime ||
            '未获取到发布时间';

        GM_notification({
            title: '色花堂新帖：' + keyword,

            text:
                post.title +
                '\n发布时间：' +
                publishTime,

            timeout: 15000,
            silent: false,

            onclick: function () {
                openPost(post.url);
            }
        });
    }

    function notifyTest() {
        GM_notification({
            title: '色花堂监控测试',
            text: '通知功能正常。点击测试通知不会打开帖子。',
            timeout: 10000,
            silent: false
        });

        statusText = '已发送测试通知';
        updatePanel();
    }

    // 板块名包含任一排除词就跳过
    function isExcludedBoard(board) {
        if (!board) return false;

        const name = String(board).toLowerCase();

        return config.excludeBoards.some(term =>
            name.includes(String(term).toLowerCase())
        );
    }

    async function checkKeyword(keyword, preloadedHtml) {
        try {
            const html = preloadedHtml != null
                ? preloadedHtml
                : (config.source === 'guide'
                    ? await fetchGuideHtml()
                    : await searchKeyword(keyword));

            const parsed = parsePosts(html);

            const history = getHistory();
            const entry = normalizeHistoryEntry(history[keyword]);

            let allPosts = parsed.posts;

            // 最新发表模式只有标题可匹配
            if (config.source === 'guide') {
                const needle = keyword.toLowerCase();

                allPosts = allPosts.filter(post =>
                    (post.title || '')
                        .toLowerCase()
                        .includes(needle)
                );
            }

            const excludedCount = allPosts.filter(
                post => isExcludedBoard(post.board)
            ).length;

            const posts = allPosts.filter(
                post => !isExcludedBoard(post.board)
            );

            const excludedNote = excludedCount
                ? '（已排除 ' + excludedCount + ' 条指定板块）'
                : '';

            // 行里没有版块链接时排除规则无法生效，提示一下
            const boardNote = (
                config.excludeBoards.length &&
                posts.length &&
                !posts.some(post => post.board)
            ) ? '（未识别到板块信息，排除规则可能未生效）' : '';

            const scopedNote = parsed.scoped
                ? ''
                : '（未识别到列表容器，已退回全页解析）';

            if (posts.length === 0) {
                if (parsed.loginLike) {
                    return {
                        success: false,
                        keyword,
                        count: 0,
                        newCount: 0,
                        kind: 'login',

                        message:
                            '页面要求登录，登录状态可能已失效'
                    };
                }

                // 命中的帖子全在排除板块里：不算异常，也不写入历史
                if (excludedCount > 0) {
                    if (!entry) {
                        history[keyword] = {
                            ids: [],
                            notified: {},
                            updated: Date.now()
                        };

                        GM_setValue(HISTORY_KEY, history);
                    }

                    return {
                        success: true,
                        keyword,
                        count: 0,
                        newCount: 0,

                        message: '命中的 ' + excludedCount +
                            ' 条都在排除板块内，已跳过'
                    };
                }

                // 首次检查就没有命中：先建空基线，
                // 否则该关键词以后的第一条新帖会被当成基线吞掉
                if (!entry && parsed.scoped) {
                    history[keyword] = {
                        ids: [],
                        notified: {},
                        updated: Date.now()
                    };

                    GM_setValue(HISTORY_KEY, history);

                    return {
                        success: true,
                        keyword,
                        count: 0,
                        newCount: 0,
                        message: '首次检查，暂无匹配'
                    };
                }

                return {
                    success: false,
                    keyword,
                    count: 0,
                    newCount: 0,
                    kind: 'empty',

                    message:
                        '未识别到帖子。页面标题：' +
                        parsed.pageTitle +
                        '；页面内容：' +
                        parsed.pageText
                };
            }

            const currentIds = posts.map(p => p.id);

            // 第一次运行建立基线
            if (!entry) {
                history[keyword] = {
                    ids: currentIds.slice(0, HISTORY_LIMIT),
                    notified: {},
                    updated: Date.now()
                };

                GM_setValue(HISTORY_KEY, history);

                return {
                    success: true,
                    keyword,
                    count: posts.length,
                    newCount: 0,
                    message: '首次检查，已建立历史基线' +
                        excludedNote + boardNote + scopedNote
                };
            }

            const oldIds = entry.ids;
            const oldSet = new Set(oldIds);
            const notified = { ...entry.notified };

            // 只通知「没见过、也没通知过」的帖子
            const newPosts = posts.filter(
                post => !oldSet.has(post.id) && !notified[post.id]
            );

            // 搜索模式会命中老帖里的新回复：用 tid 判断是否新主题。
            // 最新发表列表本身就是新主题，不需要再过滤
            let candidates = newPosts;

            if (config.source === 'search') {
                const maxSeen = oldIds.reduce(
                    (max, id) => Math.max(max, Number(id) || 0),
                    0
                );

                candidates = newPosts.filter(
                    post => (Number(post.id) || 0) > maxSeen
                );
            }

            // 同一轮里已经被别的关键词通知过的帖子不再重复推送
            const toNotify = candidates
                .filter(post => !notifiedThisRun.has(post.id))
                .slice(0, NOTIFY_LIMIT);

            // 先把「已通知」写进共享历史，再发通知：
            // 即使本标签页在通知循环中被关掉，其他标签页也不会重复推送
            const now = Date.now();

            for (const post of toNotify) {
                notified[post.id] = now;
                notifiedThisRun.add(post.id);
            }

            history[keyword] = {
                ids: [...new Set([
                    ...currentIds,
                    ...oldIds
                ])].slice(0, HISTORY_LIMIT),

                notified: pruneNotified(notified),
                updated: now
            };

            GM_setValue(HISTORY_KEY, history);

            // 发送新帖通知
            for (const post of toNotify) {
                notifyNewPost(keyword, post);
                await sleep(500);
            }

            // 通知过的帖子记进「最近命中」，面板里可以点开
            addRecent(keyword, toNotify);

            const foundText = candidates.length
                ? '发现 ' + candidates.length + ' 条新帖'
                : '无新帖';

            return {
                success: true,
                keyword,
                count: posts.length,
                newCount: candidates.length,

                message: foundText +
                    excludedNote + boardNote + scopedNote
            };

        } catch (error) {
            return {
                success: false,
                keyword,
                count: 0,
                newCount: 0,
                kind: error.kind || 'unknown',
                message: error.message
            };
        }
    }

    function notifyHealth(title, text) {
        GM_notification({
            title,
            text,
            timeout: 20000,
            silent: false
        });
    }

    // 记录一次检查结果：成功清零；验证页/限流/登录失效进冷却；
    // 其他失败累计，连续 3 次才提醒一次
    function recordResult(result) {
        const health = getHealth();

        if (result.success) {
            if (
                health.consecutiveFailures ||
                health.cooldownUntil ||
                health.alertSent
            ) {
                saveHealth({
                    consecutiveFailures: 0,
                    cooldownUntil: 0,
                    reason: '',
                    alertSent: false
                });
            }

            return;
        }

        // 0 结果既不是成功也不是故障，不累计失败
        if (result.kind === 'empty') return;

        const minutes = COOLDOWN_MINUTES[result.kind];

        if (minutes) {
            saveHealth({
                cooldownUntil: Date.now() + minutes * 60000,
                reason: result.message,
                consecutiveFailures: health.consecutiveFailures + 1,
                alertSent: true
            });

            if (!health.alertSent) {
                notifyHealth(
                    '色花堂监控已暂停',
                    result.message +
                    '\n自动检查暂停 ' + minutes + ' 分钟。'
                );
            }

            return;
        }

        const count = health.consecutiveFailures + 1;
        const shouldAlert = count >= 3 && !health.alertSent;

        saveHealth({
            consecutiveFailures: count,
            alertSent: health.alertSent || shouldAlert
        });

        if (shouldAlert) {
            notifyHealth(
                '色花堂监控连续失败',
                '已连续 ' + count + ' 次检查失败：' + result.message
            );
        }
    }

    function getLocks() {
        try {
            return (
                typeof navigator !== 'undefined' &&
                navigator.locks &&
                typeof navigator.locks.request === 'function'
            ) ? navigator.locks : null;

        } catch (_) {
            // 极端情况下（沙盒代理）访问 navigator.locks 可能抛错
            return null;
        }
    }

    // 「上一次检查完成」的时间戳，是唯一可信来源：
    // 跳过判断和面板显示的「上次检查」都读它，两处不会再各写各的时间。
    // 未来的时间戳（系统时间被回拨）会让跳过逻辑永久生效，按无效处理。
    function readLastCheckTs() {
        const last = Number(GM_getValue(LAST_CHECK_KEY, 0)) || 0;

        if (!last || last > Date.now() + 60000) return 0;

        return last;
    }

    function lastCheckLabel() {
        const last = readLastCheckTs();

        if (!last) {
            return legacyLastCheckText || '尚未检查';
        }

        return new Date(last).toLocaleString();
    }

    // 距离上次检查完成不足一个间隔的 80%（至少 60 秒）就不再检查，
    // 避免「批量打开几个帖子页」时每个新标签页都全量跑一遍
    function isRecentlyChecked() {
        const last = readLastCheckTs();

        if (!last) return false;

        const threshold = Math.max(
            60000,
            config.interval * 60 * 1000 * 0.8
        );

        return Date.now() - last < threshold;
    }

    // 只在一次检查真正结束后调用：中途被关页/刷新打断的检查不写时间戳，
    // 否则后续标签页会误以为「刚刚查过」而一直跳过
    function markCheckTime() {
        const now = Date.now();

        GM_setValue(LAST_CHECK_KEY, now);
        legacyLastCheckText = new Date(now).toLocaleString();
    }

    function acquireFallbackLock() {
        try {
            const now = Date.now();
            const raw = localStorage.getItem(FALLBACK_LOCK_KEY);
            const lease = raw ? JSON.parse(raw) : null;

            if (
                lease &&
                lease.owner !== TAB_ID &&
                Number(lease.expires) > now
            ) {
                return false;
            }

            localStorage.setItem(
                FALLBACK_LOCK_KEY,
                JSON.stringify({
                    owner: TAB_ID,
                    expires: now + FALLBACK_LEASE_MS
                })
            );

            // 回读确认没有被同时写入的另一个标签页抢占
            const current = JSON.parse(
                localStorage.getItem(FALLBACK_LOCK_KEY) || 'null'
            );

            return !!current && current.owner === TAB_ID;

        } catch (_) {
            // localStorage 不可用时放弃跨页签互斥，只保留页内检查
            return true;
        }
    }

    // 检查过程中续租，防止长时间检查被别的标签页判定为超时
    function touchFallbackLock() {
        try {
            const raw = localStorage.getItem(FALLBACK_LOCK_KEY);
            const lease = raw ? JSON.parse(raw) : null;

            if (!lease || lease.owner !== TAB_ID) return;

            localStorage.setItem(
                FALLBACK_LOCK_KEY,
                JSON.stringify({
                    owner: TAB_ID,
                    expires: Date.now() + FALLBACK_LEASE_MS
                })
            );

        } catch (_) { /* 忽略 */ }
    }

    function releaseFallbackLock() {
        try {
            const raw = localStorage.getItem(FALLBACK_LOCK_KEY);
            const lease = raw ? JSON.parse(raw) : null;

            if (lease && lease.owner === TAB_ID) {
                localStorage.removeItem(FALLBACK_LOCK_KEY);
            }

        } catch (_) { /* 忽略 */ }
    }

    async function runAllChecks() {
        // 快照关键词：检查途中其他标签页改配置也不会把循环搞乱
        const keywords = [...config.keywords];

        // 新一轮开始，跨关键词的通知去重清空
        notifiedThisRun.clear();

        statusText = '正在检查……';
        detailText = '';
        updatePanel();
        renderRecent();

        // 最新发表模式所有关键词共用一页，只请求一次
        let sharedHtml = null;

        if (config.source === 'guide' && keywords.length) {
            try {
                sharedHtml = await fetchGuideHtml();
            } catch (error) {
                recordResult({
                    success: false,
                    kind: error.kind || 'unknown',
                    message: error.message,
                    count: 0,
                    newCount: 0
                });

                detailText =
                    '最新发表页：检查异常，' + error.message + '\n\n';

                statusText = cooldownRemaining() > 0
                    ? '已暂停自动检查（约 ' +
                        Math.ceil(cooldownRemaining() / 60000) +
                        ' 分钟）'
                    : '检查异常：' + error.message;

                markCheckTime();
                saveState();
                updatePanel();
                return;
            }
        }

        for (let i = 0; i < keywords.length; i++) {
            const keyword = keywords[i];

            touchFallbackLock();

            const result = await checkKeyword(keyword, sharedHtml);

            detailText +=
                keyword + '：' +
                (result.success ? '请求成功' : '检查异常') +
                '，抓取 ' + result.count +
                ' 条，新增 ' + result.newCount +
                ' 条。\n' +
                result.message + '\n\n';

            updatePanel();
            renderRecent();

            recordResult(result);

            // 已经进入冷却（验证页/限流/登录失效）就没必要继续请求了
            if (cooldownRemaining() > 0) {
                detailText +=
                    '已暂停自动检查：' +
                    getHealth().reason + '\n\n';
                break;
            }

            // 关键词之间等待15秒：只有逐个请求的搜索模式需要
            if (
                config.source === 'search' &&
                i < keywords.length - 1
            ) {
                await sleep(15000);
            }
        }

        const errors = keywords.filter(keyword =>
            detailText.includes(keyword + '：检查异常')
        ).length;

        const remaining = cooldownRemaining();

        statusText = remaining > 0
            ? '已暂停自动检查（约 ' +
                Math.ceil(remaining / 60000) +
                ' 分钟）'
            : (errors
                ? '检查完成，' + errors + ' 个关键词异常'
                : '检查完成');

        // 检查真正跑完才记录：中断的检查不会让后续标签页误跳过
        markCheckTime();
        saveState();
    }
    async function checkAll(force = false) {
        // 页内互斥：同一标签页的定时器不会叠加检查
        if (checking) {
            statusText = '检查任务正在运行';
            updatePanel();
            return;
        }

        if (!config.enabled && !force) return;

        clearExpiredCooldown();

        const remaining = cooldownRemaining();

        // 冷却中不再请求；手动「立即检查」可以强行试一次
        if (remaining > 0 && !force) {
            statusText =
                '冷却中，约 ' +
                Math.ceil(remaining / 60000) +
                ' 分钟后恢复自动检查';
            updatePanel();
            return;
        }

        // 自动检查（定时器 / 新标签页加载）遇到刚检查过就跳过；
        // 手动「立即检查」不受此限制
        if (!force && isRecentlyChecked()) {
            statusText =
                '最近已检查过，本次跳过（上次 ' +
                lastCheckLabel() +
                '）';
            updatePanel();
            return;
        }

        checking = true;

        const locks = getLocks();

        if (!locks) {
            // 降级：没有 Web Locks 时用 localStorage 租约
            if (!acquireFallbackLock()) {
                checking = false;
                statusText = '其他标签页正在检查';
                updatePanel();
                return;
            }

            try {
                await runAllChecks();
            } catch (error) {
                statusText = '检查异常：' + error.message;
            } finally {
                checking = false;
                releaseFallbackLock();
                saveState();
                updatePanel();
            }

            return;
        }

        try {
            let acquired = false;

            // 自动检查：拿不到锁立即放弃，不排队
            await locks.request(
                LOCK_NAME,
                { ifAvailable: true },
                async lock => {
                    if (!lock) return;

                    acquired = true;
                    await runAllChecks();
                }
            );

            if (!acquired && force) {
                // 手动「立即检查」：排队等前面的检查结束再执行
                statusText = '等待其他标签页检查结束……';
                updatePanel();

                await locks.request(LOCK_NAME, async () => {
                    await runAllChecks();
                });
            } else if (!acquired) {
                statusText = '其他标签页正在检查';
            }

        } catch (error) {
            statusText = '检查异常：' + error.message;

        } finally {
            // 锁由 Web Locks 自动释放，不在这里写时间戳清零
            checking = false;
            saveState();
            updatePanel();
            renderRecent();
        }
    }

    function restartTimer() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }

        if (config.enabled) {
            timer = setInterval(
                () => checkAll(false),
                config.interval * 60 * 1000
            );
        }
    }

    function updatePanel() {
        if (!panel) return;

        const set = (id, value) => {
            const el = panel.querySelector('#' + id);
            if (el) el.textContent = value;
        };

        set('sth-status', statusText);
        set('sth-last', lastCheckLabel());
        set('sth-detail', detailText || '暂无检查记录');
    }

    // 其他标签页改了配置后，把面板上的输入框同步过来
    function syncPanelFields() {
        if (!panel) return;

        const keywords = panel.querySelector('#sth-keywords');
        if (keywords) keywords.value = config.keywords.join('\n');

        const exclude = panel.querySelector('#sth-exclude');
        if (exclude) exclude.value = config.excludeBoards.join('\n');

        const source = panel.querySelector('#sth-source');
        if (source) source.value = config.source;

        const interval = panel.querySelector('#sth-interval');
        if (interval) interval.value = String(config.interval);

        const enabled = panel.querySelector('#sth-enabled');
        if (enabled) enabled.checked = config.enabled;
    }

    function renderRecent() {
        if (!panel) return;

        const box = panel.querySelector('#sth-recent');
        if (!box) return;

        const items = getRecent();

        if (!items.length) {
            box.innerHTML =
                '<div style="color:#999">暂无命中</div>';
            return;
        }

        box.innerHTML = items.map(item => `
            <div style="border-bottom:1px dashed #e5e5e5;
                        padding:4px 0">
                <a href="${escapeHtml(item.url)}"
                   data-url="${escapeHtml(item.url)}"
                   target="_blank"
                   rel="noopener noreferrer"
                   style="color:#1677ff;text-decoration:none">
                    ${escapeHtml(item.title)}
                </a>
                <div style="font-size:12px;color:#999">
                    ${escapeHtml(item.keyword)}
                    · ${escapeHtml(item.publishTime || '时间未知')}
                    · ${escapeHtml(item.atText || '')}
                </div>
            </div>
        `).join('');

        for (const link of box.querySelectorAll('a[data-url]')) {
            link.addEventListener('click', event => {
                event.preventDefault();
                openPost(link.getAttribute('data-url'));
            });
        }
    }

    function openPanel() {
        if (panel) {
            panel.remove();
            panel = null;
            return;
        }

        panel = document.createElement('div');
        panel.id = 'sth-monitor-panel';

        panel.style.cssText = `
            position:fixed;
            right:20px;
            bottom:70px;
            z-index:999999;
            width:360px;
            max-height:80vh;
            overflow:auto;
            background:white;
            color:#222;
            border:1px solid #aaa;
            border-radius:10px;
            padding:15px;
            box-shadow:0 4px 20px #0004;
            font:14px/1.6 Arial,sans-serif;
        `;

        panel.innerHTML = `
            <b style="font-size:17px">
                🔔 色花堂监控 v6.6.1
            </b>

            <span id="sth-close"
                style="float:right;cursor:pointer">✖</span>

            <p>关键词（每行一个）：</p>

            <textarea id="sth-keywords"
                style="width:100%;height:85px;box-sizing:border-box">
            </textarea>

            <p>检查方式：</p>

            <select id="sth-source"
                style="width:100%;padding:5px">
                <option value="search">
                    站内搜索（更全面，每个关键词一次请求）
                </option>
                <option value="guide">
                    最新发表（省请求，每轮 1 次，只匹配标题）
                </option>
            </select>

            <p>排除板块（每行一个，板块名包含即跳过）：</p>

            <textarea id="sth-exclude"
                style="width:100%;height:60px;box-sizing:border-box">
            </textarea>

            <p>检查间隔：</p>

            <select id="sth-interval"
                style="width:100%;padding:5px">
                <option value="3">3分钟</option>
                <option value="5">5分钟</option>
                <option value="10">10分钟</option>
                <option value="15">15分钟</option>
                <option value="30">30分钟</option>
            </select>

            <p>
                <label>
                    <input type="checkbox" id="sth-enabled">
                    启用自动监控
                </label>
            </p>

            <button id="sth-save">保存设置</button>
            <button id="sth-check">立即检查</button>
            <button id="sth-test">测试通知</button>

            <hr>

            <b>状态：</b>
            <span id="sth-status"></span>

            <p>
                <b>上次检查：</b>
                <span id="sth-last"></span>
            </p>

            <b>检查详情：</b>

            <pre id="sth-detail"
                style="
                    white-space:pre-wrap;
                    word-break:break-all;
                    background:#f4f4f4;
                    padding:8px;
                    max-height:220px;
                    overflow:auto;
                ">
            </pre>

            <div style="display:flex;justify-content:space-between;
                        align-items:center;margin-top:10px">
                <b>最近命中：</b>
                <button id="sth-clear"
                    style="font-size:12px;padding:2px 8px">
                    清空记录
                </button>
            </div>

            <div id="sth-recent"
                style="max-height:200px;overflow:auto;font-size:13px">
            </div>

            <div style="font-size:12px;color:#777;margin-top:8px">
                点击新帖桌面通知或上面的标题可直接打开帖子。
                发布时间来自搜索结果页面，未提供时会显示未获取到。
                排除板块按板块名包含匹配，命中的帖子不会通知也不会记入历史。
                「站内搜索」能匹配正文/回复，每个关键词一次请求；
                「最新发表」每轮只请求 1 次，但只匹配标题，且只覆盖最新一页。
                两种方式都只检查新创建的主题（搜索模式按 tid 判断）。
                <br>
                多标签页共用同一把检查锁，同一时间只会有一个标签页在请求，
                新开的标签页在刚检查过后会自动跳过。
                <br>
                遇到验证页、429/403 或登录失效会自动暂停自动检查
                （15~60 分钟），冷却结束后恢复；「立即检查」可以手动重试。
            </div>
        `;

        document.body.appendChild(panel);

        syncPanelFields();

        panel.querySelector('#sth-close').onclick = () => {
            panel.remove();
            panel = null;
        };

        panel.querySelector('#sth-save').onclick = () => {
            const keywords = cleanKeywords(
                panel.querySelector('#sth-keywords').value
            );

            if (!keywords.length) {
                statusText = '关键词不能为空';
                updatePanel();
                return;
            }

            config.keywords = keywords;

            config.interval =
                Number(panel.querySelector('#sth-interval').value) ||
                DEFAULT_CONFIG.interval;

            config.enabled =
                panel.querySelector('#sth-enabled').checked;

            config.excludeBoards = cleanKeywords(
                panel.querySelector('#sth-exclude').value
            );

            config.source =
                panel.querySelector('#sth-source').value === 'guide'
                    ? 'guide'
                    : 'search';

            saveConfig();

            // 删掉的关键词，历史记录也不再保留
            pruneHistory(config.keywords);

            restartTimer();

            statusText = '设置已保存';
            updatePanel();
        };

        panel.querySelector('#sth-check').onclick = () => {
            checkAll(true);
        };

        panel.querySelector('#sth-test').onclick = () => {
            notifyTest();
        };

        panel.querySelector('#sth-clear').onclick = () => {
            const ok = typeof confirm === 'function'
                ? confirm(
                    '确定清空历史基线和最近命中？' +
                    '下次检查会重新建立基线。'
                )
                : true;

            if (!ok) return;

            GM_setValue(HISTORY_KEY, {});
            GM_setValue(RECENT_KEY, []);
            GM_setValue(STATE_KEY, {});
            GM_setValue(HEALTH_KEY, {});
            GM_setValue(LAST_CHECK_KEY, 0);

            detailText = '';
            legacyLastCheckText = '';
            statusText = '记录已清空';

            updatePanel();
            renderRecent();
        };

        updatePanel();
        renderRecent();
    }

    function addButton() {
        if (document.getElementById('sth-monitor-button')) {
            return;
        }

        const button = document.createElement('button');

        button.id = 'sth-monitor-button';
        button.textContent = '🔔 新帖监控';

        button.style.cssText = `
            position:fixed;
            right:20px;
            bottom:20px;
            z-index:999998;
            padding:10px 15px;
            border:0;
            border-radius:20px;
            background:#1677ff;
            color:white;
            cursor:pointer;
        `;

        button.onclick = openPanel;
        document.body.appendChild(button);
    }

    GM_registerMenuCommand(
        '打开色花堂新帖监控设置',
        openPanel
    );

    addButton();
    watchConfigChanges();
    restartTimer();

    // 页面加载后立即检查一次
    checkAll(false);

})();
