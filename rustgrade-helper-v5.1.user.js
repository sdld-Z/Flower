// ==UserScript==
// @name         RustGrade Thermometer Helper v5.1 (Mobile + PC)
// @namespace    http://tampermonkey.net/
// @version      5.1
// @description  Градусник живой ленты RustGrade (0-100 FIRE) по последним 20 ставкам с автокалибровкой, мобильным UI и фиксом запуска
// @match        https://rustgrade.vip/*
// @match        https://*.rustgrade.vip/*
// @match        https://rustgrade.com/*
// @match        https://*.rustgrade.com/*
// @match        https://rustgrade.net/*
// @match        https://*.rustgrade.net/*
// @match        https://rustgrade.org/*
// @match        https://*.rustgrade.org/*
// @match        https://rustgrade.gg/*
// @match        https://*.rustgrade.gg/*
// @match        https://rustgrade.ru/*
// @match        https://*.rustgrade.ru/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    if (document.getElementById('rg-thermo-root')) return;

    // === НАСТРОЙКИ ===
    const CONFIG = {
        windowSize: 20,            // Активное окно: последние 20 ставок
        baselineMax: 200,          // Архив ставок для автокалибровки базы
        priorMean: 52,             // Стартовая база (%), пока копится история
        priorStd: 20,              // Стартовый разброс (%)
        priorWeight: 30,           // Вес стартовой базы для плавной калибровки
        sensitivity: 1.55,         // Чувствительность шкалы (меньше = резче доходит до 99 FIRE)
        lowChanceThreshold: 35,    // До какого % считать заход «лоу / жир»
        safeChanceThreshold: 65,   // От какого % считать заход «сейвовым»
        selectorKey: 'rg_thermo_selector_v5',
        uiStateKey: 'rg_thermo_uistate_v5',
        minWidth: 250,
        maxWidth: 520,
        minScale: 0.75,
        maxScale: 1.30
    };

    // === ЗАГРУЗКА СОХРАНЁННОГО СОСТОЯНИЯ UI ===
    function loadUiState() {
        const isMobile = window.innerWidth <= 640;
        const defaults = {
            width: isMobile ? Math.min(Math.round(window.innerWidth * 0.92), 340) : 340,
            scale: 1.0,
            collapsed: false,
            showLog: !isMobile,
            mode: 'wave',
            left: null,
            top: null
        };
        try {
            const raw = localStorage.getItem(CONFIG.uiStateKey);
            if (!raw) return defaults;
            const parsed = Object.assign(defaults, JSON.parse(raw));
            if (typeof parsed.width !== 'number' || !isFinite(parsed.width)) parsed.width = defaults.width;
            if (typeof parsed.scale !== 'number' || !isFinite(parsed.scale)) parsed.scale = defaults.scale;
            if (parsed.left !== null && (typeof parsed.left !== 'number' || !isFinite(parsed.left))) parsed.left = null;
            if (parsed.top !== null && (typeof parsed.top !== 'number' || !isFinite(parsed.top))) parsed.top = null;
            return parsed;
        } catch (e) {
            return defaults;
        }
    }

    const ui = loadUiState();

    function saveUiState() {
        try {
            localStorage.setItem(CONFIG.uiStateKey, JSON.stringify(ui));
        } catch (e) {}
    }

    // === СОСТОЯНИЕ ДАННЫХ ===
    let events = [];               // Активное окно (последние 20): { chance, label, isLow, isSafe, ts }
    let baselinePool = [];         // Более ранние ставки (до 200 шт.) для автокалибровки базы
    let scoreHistory = [];
    let observer = null;
    let isPicking = false;
    let demoTimer = null;
    const seenNodes = new WeakSet();

    // === ШКАЛА СТАТУСОВ (0–100) С УЧЁТОМ РЕЖИМА ===
    function getTier(score, mode) {
        const isWave = mode === 'wave';
        if (score >= 90) return { tag: 'FIRE',     sub: isWave ? 'Летят лоу %'    : 'Затяжные сейвы',  color: '#fbbf24', glow: 'rgba(251, 191, 36, 0.45)', icon: '🔥' };
        if (score >= 75) return { tag: 'VERY HOT', sub: isWave ? 'Горячая волна'  : 'Перегрев сейвов', color: '#fb923c', glow: 'rgba(251, 146, 60, 0.35)', icon: '🟠' };
        if (score >= 55) return { tag: 'HOT',      sub: 'Выше среднего',                               color: '#facc15', glow: 'rgba(250, 204, 21, 0.25)', icon: '🟡' };
        if (score >= 45) return { tag: 'NEUTRAL',  sub: 'По базе ленты',                               color: '#a5b4fc', glow: 'rgba(165, 180, 252, 0.15)', icon: '⚪' };
        if (score >= 25) return { tag: 'COLD',     sub: isWave ? 'Много сейвов'   : 'Уже отдаёт',      color: '#60a5fa', glow: 'rgba(96, 165, 250, 0.20)', icon: '🔵' };
        return                  { tag: 'ICE',      sub: isWave ? 'Одни сейвы'     : 'Лента выдала',    color: '#38bdf8', glow: 'rgba(56, 189, 248, 0.25)', icon: '❄️' };
    }

    // === ПАРСИНГ КАРТОЧКИ (СТРОГО С %) ===
    function extractChance(text) {
        if (!text) return null;
        const m = text.match(/(\d{1,3}(?:[.,]\d{1,2})?)\s*%/);
        if (!m) return null;
        const val = parseFloat(m[1].replace(',', '.'));
        if (isNaN(val) || val <= 0 || val > 100) return null;
        return val;
    }

    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function parseCard(node) {
        if (!(node instanceof HTMLElement) || seenNodes.has(node)) return null;
        if (root && root.contains(node)) return null;

        const text = (node.innerText || '').trim();
        const chance = extractChance(text);
        if (chance === null) return null;

        // Отсекаем крупные обёртки, в которых сразу несколько процентов
        const allPcts = text.match(/\d+(?:[.,]\d+)?\s*%/g);
        if (allPcts && allPcts.length > 2) return null;

        const lines = text
            .split('\n')
            .map(s => s.trim())
            .filter(s => s.length > 1 && !/^\d+(?:[.,]\d+)?\s*%$/.test(s) && !/^[\d\s.,$₽]+$/.test(s));

        const img = node.querySelector('img[alt]');
        let label = lines[0] || (img && img.alt && img.alt.trim()) || 'Upgrade';
        label = label.slice(0, 22);

        seenNodes.add(node);
        return {
            chance,
            label,
            isLow: chance <= CONFIG.lowChanceThreshold,
            isSafe: chance >= CONFIG.safeChanceThreshold,
            ts: Date.now()
        };
    }

    // === АВТОКАЛИБРОВКА БАЗЫ ЛЕНТЫ ===
    function getBaseline() {
        const pw = CONFIG.priorWeight;
        const pm = CONFIG.priorMean;
        const pv = CONFIG.priorStd * CONFIG.priorStd;

        const m = baselinePool.length;
        if (m === 0) {
            return { mean: pm, std: CONFIG.priorStd, count: 0 };
        }

        const sum = baselinePool.reduce((acc, v) => acc + v, 0);
        const totalW = pw + m;
        const mean = (pw * pm + sum) / totalW;

        // Комбинированная дисперсия (стартовая база + накопленные ставки ленты)
        let sqDiff = pw * (pv + (pm - mean) * (pm - mean));
        for (let i = 0; i < m; i++) {
            const d = baselinePool[i] - mean;
            sqDiff += d * d;
        }
        const std = Math.max(10, Math.min(32, Math.sqrt(sqDiff / totalW)));

        return { mean, std, count: m };
    }

    // === РАСЧЁТ SCORE (0–100) ПО ПОСЛЕДНИМ 20 СТАВКАМ ===
    function computeMetrics() {
        const base = getBaseline();
        const n = events.length;
        if (n === 0) {
            return {
                n: 0, score: 50, avgScore: 50, avgChance: 0,
                baseMean: base.mean, delta: 0, lowPct: 0, safePct: 0, pace: 0
            };
        }

        const avgChance = events.reduce((sum, e) => sum + e.chance, 0) / n;
        const lowCount = events.filter(e => e.isLow).length;
        const safeCount = events.filter(e => e.isSafe).length;
        const lowPct = (lowCount / n) * 100;
        const safePct = (safeCount / n) * 100;

        const spanMin = Math.max((events[n - 1].ts - events[0].ts) / 60000, 0.2);
        const pace = n > 1 ? n / spanMin : 0;

        // Линейное взвешивание внутри окна из 20 ставок (свежие чуть весомее: 0.65 -> 1.35)
        let wSum = 0;
        let wSqSum = 0;
        let wValSum = 0;
        for (let i = 0; i < n; i++) {
            const w = n > 1 ? (0.65 + (0.70 * i) / (n - 1)) : 1.0;
            wSum += w;
            wSqSum += w * w;
            wValSum += events[i].chance * w;
        }
        const weightedMean = wValSum / wSum;
        const kEff = (wSum * wSum) / wSqSum;

        // Стандартизованное отклонение (z-score) последних 20 ставок от базы ленты
        const se = base.std / Math.sqrt(kEff);
        const confidence = Math.min(1, Math.sqrt(n / 5)); // Плавный разгон на первых 5 ставках
        const z = ((weightedMean - base.mean) / se) * confidence;

        // Волна: ниже базы (летят лоу %) -> жара; Откат: выше базы (идут сейвы) -> жара
        const zDir = ui.mode === 'wave' ? -z : z;
        const rawScore = 50 + 50 * Math.tanh(zDir / CONFIG.sensitivity);
        const score = Math.max(0, Math.min(100, Math.round(rawScore)));

        const avgScore = scoreHistory.length
            ? scoreHistory.reduce((a, b) => a + b, 0) / scoreHistory.length
            : score;

        const delta = avgChance - base.mean;

        return { n, score, avgScore, avgChance, baseMean: base.mean, delta, lowPct, safePct, pace };
    }

    function pushEvent(ev, silent = false) {
        events.push(ev);
        if (events.length > CONFIG.windowSize) {
            const evicted = events.shift();
            // Вышедшая из окна 20 ставок запись уходит в долгосрочную базу для автокалибровки
            baselinePool.push(evicted.chance);
            if (baselinePool.length > CONFIG.baselineMax) baselinePool.shift();
        }

        const m = computeMetrics();
        scoreHistory.push(m.score);
        if (scoreHistory.length > CONFIG.windowSize) scoreHistory.shift();

        if (!silent) renderUI();
    }

    // === УНИВЕРСАЛЬНЫЙ ПОИСК ЛЕНТЫ (ПК И МОБИЛЬНАЯ ВЁРСТКА) ===
    function countChanceChildren(el) {
        if (!el || !el.children) return 0;
        let count = 0;
        for (const child of el.children) {
            const txt = (child.innerText || '').trim();
            if (extractChance(txt) !== null) {
                const allPcts = txt.match(/\d+(?:[.,]\d+)?\s*%/g);
                if (!allPcts || allPcts.length <= 2) count++;
            }
        }
        return count;
    }

    function autoFindFeed() {
        const candidates = [];
        const all = document.querySelectorAll('div, ul, section, aside');
        for (const el of all) {
            if ((root && root.contains(el)) || el.children.length < 3) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width < 50 || rect.height < 35) continue;

            // Отсекаем огромные корневые блоки на весь экран
            if (rect.width > window.innerWidth * 0.98 && rect.height > window.innerHeight * 0.6) continue;

            const validKids = countChanceChildren(el);
            if (validKids >= 3) {
                const isEdge = rect.top < 240 || rect.left < window.innerWidth * 0.35;
                candidates.push({ el, validKids, isEdge });
            }
        }
        if (!candidates.length) return null;
        candidates.sort((a, b) => {
            if (b.validKids !== a.validKids) return b.validKids - a.validKids;
            return (b.isEdge ? 1 : 0) - (a.isEdge ? 1 : 0);
        });
        return candidates[0].el;
    }

    function findFeedContainer(clickedEl) {
        let curr = clickedEl;
        for (let depth = 0; depth < 7 && curr && curr.parentElement; depth++) {
            const parent = curr.parentElement;
            if (parent !== document.body && countChanceChildren(parent) >= 2) {
                return parent;
            }
            curr = parent;
        }
        return clickedEl.parentElement || clickedEl;
    }

    function buildExactSelector(el) {
        const parts = [];
        let curr = el;
        while (curr && curr.nodeType === 1 && curr !== document.body && parts.length < 10) {
            if (curr.id) {
                parts.unshift(`#${CSS.escape(curr.id)}`);
                break;
            }
            const tag = curr.tagName.toLowerCase();
            let idx = 1;
            let sib = curr.previousElementSibling;
            while (sib) {
                if (sib.tagName === curr.tagName) idx++;
                sib = sib.previousElementSibling;
            }
            parts.unshift(`${tag}:nth-of-type(${idx})`);
            curr = curr.parentElement;
        }
        return parts.join(' > ');
    }

    function flashContainer(el) {
        el.classList.add('rgt-connected-flash');
        setTimeout(() => el.classList.remove('rgt-connected-flash'), 1600);
    }

    function attachToFeed(container) {
        if (!container) return;
        if (observer) observer.disconnect();
        stopDemo();

        events = [];
        baselinePool = [];
        scoreHistory = [];

        const initial = Array.from(container.children).slice(0, CONFIG.windowSize).reverse();
        for (const child of initial) {
            const ev = parseCard(child);
            if (ev) pushEvent(ev, true);
        }

        observer = new MutationObserver(mutations => {
            let added = false;
            for (const mut of mutations) {
                for (const node of mut.addedNodes) {
                    const ev = parseCard(node);
                    if (ev) {
                        pushEvent(ev, true);
                        added = true;
                    }
                }
            }
            if (added) renderUI();
        });

        observer.observe(container, { childList: true });
        flashContainer(container);
        setStatus(true, 'ПОДКЛЮЧЕНА');
        renderUI();
    }

    // === ДЕМО-РЕЖИМ ===
    const DEMO_SKINS = [
        'Glory AK47', 'Horror Bag', 'Midgard Door', 'Tempered Red',
        'Big Grin', 'Shard of True Ice', 'Neon Christmas', 'Alien Relic SMG'
    ];

    function toggleDemo() {
        if (demoTimer) {
            stopDemo();
            setStatus(false, 'ВЫБЕРИ ЛЕНТУ');
            return;
        }
        if (observer) observer.disconnect();
        setStatus(true, 'ДЕМО');
        btnDemo.classList.add('active');

        let phase = 0;
        demoTimer = setInterval(() => {
            phase++;
            const wave = Math.sin(phase / 7);
            let chance;
            if (wave > 0.3) {
                // Волна сейвов (для проверки нагрева в режиме Откат)
                chance = +(58 + Math.random() * 22).toFixed(2);
            } else if (wave < -0.3) {
                // Волна лоу % (для проверки нагрева в режиме Волна)
                chance = +(10 + Math.random() * 28).toFixed(2);
            } else {
                // Обычный поток вокруг 50%
                chance = +(30 + Math.random() * 44).toFixed(2);
            }
            const label = DEMO_SKINS[Math.floor(Math.random() * DEMO_SKINS.length)];

            pushEvent({
                chance,
                label,
                isLow: chance <= CONFIG.lowChanceThreshold,
                isSafe: chance >= CONFIG.safeChanceThreshold,
                ts: Date.now()
            });
        }, 650);
    }

    function stopDemo() {
        if (demoTimer) {
            clearInterval(demoTimer);
            demoTimer = null;
        }
        if (btnDemo) btnDemo.classList.remove('active');
    }

    // === ИНТЕРФЕЙС (MOBILE-FIRST + RESIZABLE) ===
    const root = document.createElement('div');
    root.id = 'rg-thermo-root';
    root.innerHTML = `
        <style>
            #rg-thermo-root {
                --s: 1;
                position: fixed;
                bottom: 14px;
                right: 12px;
                width: 340px;
                max-width: 96vw;
                background: linear-gradient(165deg, #161b47 0%, #0f1333 100%);
                color: #e8ecff;
                border: 1px solid #323d8f;
                border-radius: calc(14px * var(--s));
                font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                font-size: calc(12px * var(--s));
                z-index: 2147483647;
                box-shadow: 0 14px 36px rgba(4, 6, 22, 0.8), inset 0 1px 0 rgba(255,255,255,0.08);
                user-select: none;
                -webkit-user-select: none;
                overflow: hidden;
                box-sizing: border-box;
                touch-action: manipulation;
            }
            #rg-thermo-root * {
                box-sizing: border-box;
                -webkit-tap-highlight-color: transparent;
            }

            /* Свёрнутый режим — компактная мобильная пилюля */
            #rg-thermo-root.collapsed {
                width: auto !important;
                min-width: 132px;
                border-radius: 999px;
            }
            #rg-thermo-root.collapsed .rgt-full { display: none; }
            #rg-thermo-root:not(.collapsed) .rgt-pill { display: none; }

            .rgt-pill {
                display: flex;
                align-items: center;
                gap: 8px;
                padding: 10px 14px;
                min-height: 44px;
                cursor: grab;
                touch-action: none;
                font-weight: 800;
            }
            .rgt-pill-score {
                font-size: 18px;
                font-weight: 900;
                font-variant-numeric: tabular-nums;
            }
            .rgt-pill-tier {
                font-size: 11px;
                letter-spacing: 0.06em;
            }
            .rgt-pill-expand {
                margin-left: auto;
                width: 28px;
                height: 28px;
                border-radius: 50%;
                border: 1px solid #3c48a3;
                background: rgba(255,255,255,0.08);
                color: #fff;
                font-size: 16px;
                font-weight: 700;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
                padding: 0;
            }

            /* Шапка окна */
            .rgt-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 6px;
                padding: calc(8px * var(--s)) calc(10px * var(--s));
                background: rgba(10, 13, 36, 0.85);
                border-bottom: 1px solid #263070;
                cursor: grab;
                touch-action: none;
            }
            .rgt-header:active { cursor: grabbing; }
            .rgt-title-group {
                display: flex;
                align-items: center;
                gap: 6px;
                min-width: 0;
            }
            .rgt-brand {
                font-weight: 800;
                letter-spacing: 0.06em;
                font-size: calc(12px * var(--s));
                color: #fff;
                white-space: nowrap;
            }
            .rgt-brand span { color: #fbbf24; }
            .rgt-status-pill {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                padding: 3px 7px;
                border-radius: 999px;
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(255,255,255,0.12);
                font-size: calc(9.5px * var(--s));
                font-weight: 700;
                color: #94a3b8;
                white-space: nowrap;
            }
            .rgt-status-pill.online {
                color: #86efac;
                border-color: rgba(74, 222, 128, 0.4);
                background: rgba(34, 197, 94, 0.14);
            }
            .rgt-dot {
                width: 6px;
                height: 6px;
                border-radius: 50%;
                background: #64748b;
                flex-shrink: 0;
            }
            .rgt-status-pill.online .rgt-dot {
                background: #4ade80;
                box-shadow: 0 0 6px #4ade80;
            }

            /* Крупные кнопки управления размером и сворачивания в шапке */
            .rgt-head-actions {
                display: flex;
                align-items: center;
                gap: 5px;
                flex-shrink: 0;
            }
            .rgt-icon-btn {
                background: #202866;
                border: 1px solid #3a469e;
                color: #e2e8f0;
                min-width: 34px;
                height: 34px;
                border-radius: 8px;
                cursor: pointer;
                font-weight: 800;
                font-size: 14px;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                padding: 0 6px;
                touch-action: manipulation;
            }
            .rgt-icon-btn:active {
                transform: scale(0.94);
                background: #334099;
            }

            /* Основной контент */
            .rgt-content {
                padding: calc(10px * var(--s));
                display: flex;
                flex-direction: column;
                gap: calc(9px * var(--s));
            }

            .rgt-score-card {
                background: linear-gradient(180deg, #1d2461 0%, #151b4a 100%);
                border: 1px solid #354194;
                border-radius: calc(10px * var(--s));
                padding: calc(10px * var(--s)) calc(12px * var(--s));
            }
            .rgt-score-top {
                display: flex;
                align-items: center;
                justify-content: space-between;
                margin-bottom: 2px;
            }
            .rgt-score-label {
                font-size: calc(10px * var(--s));
                font-weight: 700;
                letter-spacing: 0.08em;
                color: #93a3e8;
                text-transform: uppercase;
            }
            .rgt-scale-badge {
                font-size: calc(10px * var(--s));
                color: #818cf8;
                font-weight: 700;
            }
            .rgt-score-main {
                display: flex;
                align-items: baseline;
                gap: calc(10px * var(--s));
            }
            .rgt-score-num {
                font-size: calc(42px * var(--s));
                font-weight: 900;
                line-height: 1;
                font-variant-numeric: tabular-nums;
                color: #fbbf24;
                transition: color 0.25s, text-shadow 0.25s;
            }
            .rgt-tier-wrap { display: flex; flex-direction: column; }
            .rgt-tier-tag {
                font-size: calc(15px * var(--s));
                font-weight: 900;
                letter-spacing: 0.05em;
                line-height: 1.1;
            }
            .rgt-tier-sub {
                font-size: calc(11px * var(--s));
                color: #c7d2fe;
                margin-top: 2px;
            }

            .rgt-bar-track {
                width: 100%;
                height: calc(7px * var(--s));
                background: #0d1130;
                border-radius: 999px;
                overflow: hidden;
                margin: calc(8px * var(--s)) 0;
                border: 1px solid #283278;
            }
            .rgt-bar-fill {
                height: 100%;
                width: 50%;
                background: linear-gradient(90deg, #38bdf8 0%, #fbbf24 60%, #f97316 100%);
                border-radius: 999px;
                transition: width 0.35s ease;
            }

            .rgt-stats {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 3px 8px;
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
                font-size: calc(10.5px * var(--s));
                line-height: 1.35;
                color: #cbd5e1;
            }
            .rgt-stats strong { color: #ffffff; font-weight: 700; }

            /* Выдвижной лог ленты */
            .rgt-log-wrap {
                background: rgba(11, 15, 42, 0.78);
                border: 1px solid #242d69;
                border-radius: calc(10px * var(--s));
                overflow: hidden;
            }
            .rgt-log-toggle {
                width: 100%;
                min-height: 38px;
                background: transparent;
                border: none;
                color: #a5b4fc;
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 8px 10px;
                font-size: calc(11px * var(--s));
                font-weight: 700;
                cursor: pointer;
                touch-action: manipulation;
            }
            .rgt-log-toggle:active { background: rgba(255,255,255,0.05); }
            .rgt-feed-list {
                max-height: calc(135px * var(--s));
                overflow-y: auto;
                -webkit-overflow-scrolling: touch;
                padding: 0 8px 8px;
                display: flex;
                flex-direction: column;
                gap: 5px;
            }
            .rgt-log-wrap.closed .rgt-feed-list { display: none; }
            .rgt-feed-item {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                padding: 6px 8px;
                border-radius: 7px;
                background: rgba(255,255,255,0.04);
                border-left: 3px solid #818cf8;
                font-size: calc(11px * var(--s));
            }
            .rgt-feed-item.low { background: rgba(251, 191, 36, 0.13); border-left-color: #fbbf24; }
            .rgt-feed-item.safe { border-left-color: #60a5fa; opacity: 0.85; }
            .rgt-feed-name {
                color: #cbd5e1;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .rgt-feed-pct {
                font-weight: 800;
                color: #f8fafc;
                flex-shrink: 0;
            }
            .rgt-feed-item.low .rgt-feed-pct { color: #fde68a; }

            /* Сетка крупных мобильных кнопок 2x2 */
            .rgt-controls {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 7px;
            }
            .rgt-btn {
                min-height: calc(42px * var(--s));
                background: #222b6e;
                color: #f1f5f9;
                border: 1px solid #3c48a3;
                border-radius: calc(9px * var(--s));
                padding: 8px 10px;
                font-size: calc(12px * var(--s));
                font-weight: 700;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: center;
                text-align: center;
                touch-action: manipulation;
                transition: transform 0.08s, background 0.15s;
            }
            .rgt-btn:active {
                transform: scale(0.96);
                background: #303d99;
            }
            .rgt-btn.active {
                background: #d97706;
                border-color: #fbbf24;
                color: #ffffff;
            }

            /* Нижняя панель + уголок ручного растягивания размера */
            .rgt-footer-row {
                position: relative;
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 6px 34px 6px 10px;
                background: rgba(9, 11, 31, 0.78);
                border-top: 1px solid #222a63;
                font-size: calc(9.5px * var(--s));
                color: #7c89bd;
                min-height: 30px;
            }
            .rgt-resize-handle {
                position: absolute;
                right: 0;
                bottom: 0;
                width: 34px;
                height: 34px;
                cursor: nwse-resize;
                touch-action: none;
                display: flex;
                align-items: flex-end;
                justify-content: flex-end;
                padding: 6px;
            }
            .rgt-resize-grip {
                width: 12px;
                height: 12px;
                border-right: 2.5px solid #818cf8;
                border-bottom: 2.5px solid #818cf8;
                border-radius: 0 0 3px 0;
                opacity: 0.9;
            }

            /* Плашка подсказки при ручном выборе ленты на телефоне */
            #rgt-pick-banner {
                position: fixed;
                top: 12px;
                left: 50%;
                transform: translateX(-50%);
                z-index: 2147483647;
                background: #d97706;
                color: #fff;
                padding: 10px 14px;
                border-radius: 12px;
                font-family: Inter, system-ui, sans-serif;
                font-size: 13px;
                font-weight: 700;
                box-shadow: 0 10px 30px rgba(0,0,0,0.6);
                display: none;
                align-items: center;
                gap: 10px;
                max-width: 94vw;
            }
            #rgt-pick-banner.show { display: flex; }
            #rgt-pick-cancel {
                background: rgba(0,0,0,0.3);
                color: #fff;
                border: 1px solid rgba(255,255,255,0.4);
                border-radius: 8px;
                padding: 6px 12px;
                font-size: 12px;
                font-weight: 700;
                min-height: 34px;
                cursor: pointer;
            }

            .rgt-highlight {
                outline: 2.5px solid #fbbf24 !important;
                outline-offset: 2px !important;
            }
            .rgt-connected-flash {
                outline: 3px solid #4ade80 !important;
                outline-offset: 2px !important;
            }
        </style>

        <!-- Свёрнутый вид (пилюля) -->
        <div class="rgt-pill" id="rgt-pill">
            <span id="rgt-pill-icon">⚪</span>
            <span class="rgt-pill-score" id="rgt-pill-score">50</span>
            <span class="rgt-pill-tier" id="rgt-pill-tier">NEUTRAL</span>
            <button class="rgt-pill-expand" id="rgt-expand" type="button" aria-label="Развернуть">+</button>
        </div>

        <!-- Развёрнутый вид -->
        <div class="rgt-full">
            <div class="rgt-header" id="rgt-drag">
                <div class="rgt-title-group">
                    <div class="rgt-brand">RG <span>HELPER</span></div>
                    <div class="rgt-status-pill" id="rgt-status">
                        <span class="rgt-dot"></span>
                        <span id="rgt-status-text">ПОИСК...</span>
                    </div>
                </div>
                <div class="rgt-head-actions">
                    <button class="rgt-icon-btn" id="rgt-zoom-out" type="button" title="Уменьшить">A−</button>
                    <button class="rgt-icon-btn" id="rgt-zoom-in" type="button" title="Увеличить">A+</button>
                    <button class="rgt-icon-btn" id="rgt-min" type="button" title="Свернуть в пилюлю">–</button>
                </div>
            </div>

            <div class="rgt-content">
                <div class="rgt-score-card">
                    <div class="rgt-score-top">
                        <div class="rgt-score-label">SCORE · <span id="rgt-mode-tag">ВОЛНА</span></div>
                        <div class="rgt-scale-badge" id="rgt-size-label">100%</div>
                    </div>
                    <div class="rgt-score-main">
                        <div class="rgt-score-num" id="rgt-score">50</div>
                        <div class="rgt-tier-wrap">
                            <div class="rgt-tier-tag" id="rgt-tier">NEUTRAL</div>
                            <div class="rgt-tier-sub" id="rgt-tier-sub">Ждём данные</div>
                        </div>
                    </div>
                    <div class="rgt-bar-track">
                        <div class="rgt-bar-fill" id="rgt-bar"></div>
                    </div>
                    <div class="rgt-stats" id="rgt-stats">
                        <div>n=<strong>0</strong>/${CONFIG.windowSize} · база <strong>52.0%</strong></div>
                        <div>ср.20 <strong>0.0%</strong></div>
                        <div>лоу <strong>0%</strong> · сейв <strong>0%</strong></div>
                        <div>темп <strong>0.0/м</strong></div>
                    </div>
                </div>

                <div class="rgt-log-wrap" id="rgt-log-wrap">
                    <button class="rgt-log-toggle" id="rgt-log-toggle" type="button">
                        <span>Последние ставки (n=<span id="rgt-feed-n">0</span>/${CONFIG.windowSize})</span>
                        <span id="rgt-log-arrow">▼</span>
                    </button>
                    <div class="rgt-feed-list" id="rgt-feed-list">
                        <div style="color:#64748b; font-size:11px; padding:4px 2px;">
                            Ищу ленту с процентами... Или нажми «Выбрать ленту».
                        </div>
                    </div>
                </div>

                <div class="rgt-controls">
                    <button class="rgt-btn" id="rgt-pick" type="button">Выбрать ленту</button>
                    <button class="rgt-btn" id="rgt-mode" type="button">Режим: Волна</button>
                    <button class="rgt-btn" id="rgt-demo" type="button">Демо</button>
                    <button class="rgt-btn" id="rgt-reset" type="button">Сброс</button>
                </div>
            </div>

            <div class="rgt-footer-row">
                <span>Окно 20 ставок · автокалибровка (не прогноз)</span>
                <div class="rgt-resize-handle" id="rgt-resize" title="Потяни, чтобы изменить размер">
                    <div class="rgt-resize-grip"></div>
                </div>
            </div>
        </div>
    `;

    const pickBanner = document.createElement('div');
    pickBanner.id = 'rgt-pick-banner';
    pickBanner.innerHTML = `
        <span>Нажми на карточку с % в ленте</span>
        <button id="rgt-pick-cancel" type="button">Отмена</button>
    `;

    function mount() {
        try {
            if (!document.body) return;
            if (!document.body.contains(root)) document.body.appendChild(root);
            if (!document.body.contains(pickBanner)) document.body.appendChild(pickBanner);
            initLogic();

            // Защита от SPA-перерисовки body
            setInterval(() => {
                if (document.body && !document.body.contains(root)) {
                    document.body.appendChild(root);
                }
                if (document.body && !document.body.contains(pickBanner)) {
                    document.body.appendChild(pickBanner);
                }
            }, 2000);
        } catch (err) {
            console.error('[RG Helper] Ошибка запуска:', err);
        }
    }

    // === ССЫЛКИ НА ЭЛЕМЕНТЫ ===
    let elStatus, elStatusText, elFeedN, elFeedList, elScore, elTier, elTierSub, elBar, elStats, elModeTag;
    let elPillIcon, elPillScore, elPillTier, elSizeLabel, elLogWrap, elLogArrow;
    let btnPick, btnMode, btnDemo, btnReset, btnMin, btnExpand, btnZoomIn, btnZoomOut, btnLogToggle, btnPickCancel;

    function setStatus(online, text) {
        if (!elStatus) return;
        elStatus.classList.toggle('online', online);
        elStatusText.textContent = text;
    }

    function applyGeometry(save = false) {
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        ui.scale = Math.max(CONFIG.minScale, Math.min(CONFIG.maxScale, +ui.scale.toFixed(2)));
        const maxAllowedW = Math.min(CONFIG.maxWidth, Math.round(vw * 0.96));
        ui.width = Math.max(CONFIG.minWidth, Math.min(maxAllowedW, Math.round(ui.width)));

        root.style.setProperty('--s', String(ui.scale));
        root.style.width = `${ui.width}px`;
        root.classList.toggle('collapsed', !!ui.collapsed);

        if (elSizeLabel) elSizeLabel.textContent = `${Math.round(ui.scale * 100)}%`;
        if (elLogWrap) {
            elLogWrap.classList.toggle('closed', !ui.showLog);
            elLogArrow.textContent = ui.showLog ? '▲' : '▼';
        }

        if (ui.left !== null && ui.top !== null) {
            root.style.right = 'auto';
            root.style.bottom = 'auto';
            const rect = root.getBoundingClientRect();
            const clampedLeft = Math.max(6, Math.min(vw - rect.width - 6, ui.left));
            const clampedTop = Math.max(6, Math.min(vh - rect.height - 6, ui.top));
            ui.left = Math.round(clampedLeft);
            ui.top = Math.round(clampedTop);
            root.style.left = `${ui.left}px`;
            root.style.top = `${ui.top}px`;
        }

        if (save) saveUiState();
    }

    function renderUI() {
        const m = computeMetrics();
        const tier = getTier(m.score, ui.mode);

        elFeedN.textContent = m.n;
        elScore.textContent = m.score;
        elScore.style.color = tier.color;
        elScore.style.textShadow = `0 0 18px ${tier.glow}`;

        elTier.textContent = tier.tag;
        elTier.style.color = tier.color;
        elTierSub.textContent = m.n === 0 ? 'Ждём данные' : tier.sub;
        elBar.style.width = `${m.score}%`;

        elPillIcon.textContent = tier.icon;
        elPillScore.textContent = m.score;
        elPillScore.style.color = tier.color;
        elPillTier.textContent = tier.tag;
        elPillTier.style.color = tier.color;

        const deltaSign = m.delta >= 0 ? '+' : '';
        const deltaStr = m.n > 0 ? ` (${deltaSign}${m.delta.toFixed(1)})` : '';

        elStats.innerHTML = `
            <div>n=<strong>${m.n}</strong>/${CONFIG.windowSize} · база <strong>${m.baseMean.toFixed(1)}%</strong></div>
            <div>ср.20 <strong>${m.avgChance.toFixed(1)}%</strong>${deltaStr}</div>
            <div>лоу <strong>${Math.round(m.lowPct)}%</strong> · сейв <strong>${Math.round(m.safePct)}%</strong></div>
            <div>темп <strong>+${m.pace.toFixed(1)}/м</strong></div>
        `;

        if (events.length > 0) {
            const slice = events.slice().reverse();
            elFeedList.innerHTML = slice.map(ev => {
                const cls = `rgt-feed-item ${ev.isLow ? 'low' : (ev.isSafe ? 'safe' : '')}`;
                const badge = ev.isLow ? '🔥 ' : '';
                return `
                    <div class="${cls}">
                        <span class="rgt-feed-name">${escapeHtml(ev.label)}</span>
                        <span class="rgt-feed-pct">${badge}${ev.chance.toFixed(2)}%</span>
                    </div>
                `;
            }).join('');
        }
    }

    function initLogic() {
        elStatus = root.querySelector('#rgt-status');
        elStatusText = root.querySelector('#rgt-status-text');
        elFeedN = root.querySelector('#rgt-feed-n');
        elFeedList = root.querySelector('#rgt-feed-list');
        elScore = root.querySelector('#rgt-score');
        elTier = root.querySelector('#rgt-tier');
        elTierSub = root.querySelector('#rgt-tier-sub');
        elBar = root.querySelector('#rgt-bar');
        elStats = root.querySelector('#rgt-stats');
        elModeTag = root.querySelector('#rgt-mode-tag');
        elPillIcon = root.querySelector('#rgt-pill-icon');
        elPillScore = root.querySelector('#rgt-pill-score');
        elPillTier = root.querySelector('#rgt-pill-tier');
        elSizeLabel = root.querySelector('#rgt-size-label');
        elLogWrap = root.querySelector('#rgt-log-wrap');
        elLogArrow = root.querySelector('#rgt-log-arrow');

        btnPick = root.querySelector('#rgt-pick');
        btnMode = root.querySelector('#rgt-mode');
        btnDemo = root.querySelector('#rgt-demo');
        btnReset = root.querySelector('#rgt-reset');
        btnMin = root.querySelector('#rgt-min');
        btnExpand = root.querySelector('#rgt-expand');
        btnZoomIn = root.querySelector('#rgt-zoom-in');
        btnZoomOut = root.querySelector('#rgt-zoom-out');
        btnLogToggle = root.querySelector('#rgt-log-toggle');
        btnPickCancel = pickBanner.querySelector('#rgt-pick-cancel');

        const modeLabel = ui.mode === 'wave' ? 'Волна' : 'Откат';
        btnMode.textContent = `Режим: ${modeLabel}`;
        elModeTag.textContent = modeLabel.toUpperCase();

        applyGeometry(false);
        renderUI();

        // === КНОПКИ МАСШТАБА (A− / A+) ===
        btnZoomOut.addEventListener('click', () => {
            ui.scale = Math.max(CONFIG.minScale, +(ui.scale - 0.1).toFixed(2));
            ui.width = Math.max(CONFIG.minWidth, Math.round(ui.width - 20));
            applyGeometry(true);
        });
        btnZoomIn.addEventListener('click', () => {
            ui.scale = Math.min(CONFIG.maxScale, +(ui.scale + 0.1).toFixed(2));
            ui.width = Math.min(CONFIG.maxWidth, Math.round(ui.width + 20));
            applyGeometry(true);
        });

        // === СВОРАЧИВАНИЕ / РАЗВОРАЧИВАНИЕ ===
        btnMin.addEventListener('click', () => {
            ui.collapsed = true;
            applyGeometry(true);
        });
        btnExpand.addEventListener('click', (e) => {
            e.stopPropagation();
            ui.collapsed = false;
            applyGeometry(true);
        });

        // === ЛОГ ЛЕНТЫ ===
        btnLogToggle.addEventListener('click', () => {
            ui.showLog = !ui.showLog;
            applyGeometry(true);
        });

        // === ОСНОВНЫЕ КНОПКИ ===
        btnMode.addEventListener('click', () => {
            ui.mode = ui.mode === 'wave' ? 'rebound' : 'wave';
            const lbl = ui.mode === 'wave' ? 'Волна' : 'Откат';
            btnMode.textContent = `Режим: ${lbl}`;
            elModeTag.textContent = lbl.toUpperCase();
            saveUiState();
            renderUI();
        });

        btnDemo.addEventListener('click', toggleDemo);

        btnReset.addEventListener('click', () => {
            events = [];
            baselinePool = [];
            scoreHistory = [];
            elFeedList.innerHTML = `<div style="color:#64748b; font-size:11px; padding:4px 2px;">Статистика очищена.</div>`;
            renderUI();
        });

        // === РУЧНОЙ ВЫБОР ЛЕНТЫ (ТАЧ И МЫШЬ) ===
        let hoveredEl = null;

        function onHover(e) {
            if (!isPicking || root.contains(e.target) || pickBanner.contains(e.target)) return;
            if (hoveredEl) hoveredEl.classList.remove('rgt-highlight');
            hoveredEl = e.target;
            hoveredEl.classList.add('rgt-highlight');
        }

        function onPickTap(e) {
            if (!isPicking) return;
            if (root.contains(e.target) || pickBanner.contains(e.target)) return;
            e.preventDefault();
            e.stopPropagation();

            if (hoveredEl) hoveredEl.classList.remove('rgt-highlight');
            stopPicking();

            const container = findFeedContainer(e.target);
            try {
                localStorage.setItem(CONFIG.selectorKey, buildExactSelector(container));
            } catch (err) {}
            attachToFeed(container);
        }

        function stopPicking() {
            isPicking = false;
            btnPick.classList.remove('active');
            btnPick.textContent = 'Выбрать ленту';
            pickBanner.classList.remove('show');
            document.removeEventListener('mouseover', onHover, true);
            document.removeEventListener('click', onPickTap, true);
        }

        btnPick.addEventListener('click', () => {
            if (isPicking) return stopPicking();
            isPicking = true;
            btnPick.classList.add('active');
            btnPick.textContent = 'Жми на ленту...';
            pickBanner.classList.add('show');
            document.addEventListener('mouseover', onHover, true);
            document.addEventListener('click', onPickTap, true);
        });

        btnPickCancel.addEventListener('click', stopPicking);

        // === ПЕРЕТАСКИВАНИЕ ПАЛЬЦЕМ И МЫШКОЙ (POINTER EVENTS) ===
        function enableDrag(handleEl, allowTapExpand = false) {
            let activeId = null;
            let startX = 0, startY = 0;
            let initLeft = 0, initTop = 0;
            let moved = false;

            handleEl.addEventListener('pointerdown', (e) => {
                if (e.target.closest('button')) return;
                activeId = e.pointerId;
                handleEl.setPointerCapture(activeId);
                const rect = root.getBoundingClientRect();
                startX = e.clientX;
                startY = e.clientY;
                initLeft = rect.left;
                initTop = rect.top;
                moved = false;
            });

            handleEl.addEventListener('pointermove', (e) => {
                if (e.pointerId !== activeId) return;
                const dx = e.clientX - startX;
                const dy = e.clientY - startY;
                if (Math.abs(dx) > 5 || Math.abs(dy) > 5) moved = true;
                if (!moved) return;

                ui.left = initLeft + dx;
                ui.top = initTop + dy;
                applyGeometry(false);
            });

            function endDrag(e) {
                if (e.pointerId !== activeId) return;
                activeId = null;
                if (moved) {
                    applyGeometry(true);
                } else if (allowTapExpand) {
                    ui.collapsed = false;
                    applyGeometry(true);
                }
            }

            handleEl.addEventListener('pointerup', endDrag);
            handleEl.addEventListener('pointercancel', endDrag);
        }

        enableDrag(root.querySelector('#rgt-drag'), false);
        enableDrag(root.querySelector('#rgt-pill'), true);

        // === РУЧНОЕ ИЗМЕНЕНИЕ РАЗМЕРА ЗА ПРАВЫЙ НИЖНИЙ УГОЛ ===
        const resizeHandle = root.querySelector('#rgt-resize');
        let resizeId = null, rStartX = 0, rStartW = 0;

        resizeHandle.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            resizeId = e.pointerId;
            resizeHandle.setPointerCapture(resizeId);
            const rect = root.getBoundingClientRect();
            ui.left = Math.round(rect.left);
            ui.top = Math.round(rect.top);
            rStartX = e.clientX;
            rStartW = rect.width;
        });

        resizeHandle.addEventListener('pointermove', (e) => {
            if (e.pointerId !== resizeId) return;
            const dx = e.clientX - rStartX;
            const newW = Math.max(CONFIG.minWidth, Math.min(Math.min(CONFIG.maxWidth, window.innerWidth * 0.96), rStartW + dx));
            ui.width = Math.round(newW);
            ui.scale = +(Math.max(CONFIG.minScale, Math.min(CONFIG.maxScale, newW / 340))).toFixed(2);
            applyGeometry(false);
        });

        function endResize(e) {
            if (e.pointerId !== resizeId) return;
            resizeId = null;
            applyGeometry(true);
        }
        resizeHandle.addEventListener('pointerup', endResize);
        resizeHandle.addEventListener('pointercancel', endResize);

        window.addEventListener('resize', () => applyGeometry(false));

        // === АВТОПОДКЛЮЧЕНИЕ К ЛЕНТЕ ===
        let attempts = 0;
        const autoTimer = setInterval(() => {
            attempts++;
            try {
                const saved = localStorage.getItem(CONFIG.selectorKey);
                if (saved) {
                    const savedEl = document.querySelector(saved);
                    if (savedEl && countChanceChildren(savedEl) >= 2) {
                        clearInterval(autoTimer);
                        attachToFeed(savedEl);
                        return;
                    }
                }
            } catch (e) {}

            const found = autoFindFeed();
            if (found) {
                clearInterval(autoTimer);
                attachToFeed(found);
                return;
            }

            if (attempts >= 15) {
                clearInterval(autoTimer);
                setStatus(false, 'ВЫБЕРИ ЛЕНТУ');
            }
        }, 1000);
    }

    function safeBoot() {
        if (document.body) {
            mount();
        } else {
            const waitBody = setInterval(() => {
                if (document.body) {
                    clearInterval(waitBody);
                    mount();
                }
            }, 150);
            setTimeout(() => clearInterval(waitBody), 15000);
        }
    }
    safeBoot();
})();
