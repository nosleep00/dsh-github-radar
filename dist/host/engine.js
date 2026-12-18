import { buildQueries, buildTrendingQueries, queryHash, publicErrorTerms, trendingHash, } from './query.js';
import { isDismissed, rankRepos } from './rank.js';
import { extractSignal, isSignalEmpty, isPublicTerm, isPreviewTerm, signalHash, } from './signals.js';
const CACHE_FRESH_MS = 30 * 60_000;
const MAX_QUERIES = 3;
const MAX_CANDIDATES = 60;
/** Search pages stay cheap, but anonymous quota is 10/min — five is plenty. */
const TREND_MAX_PAGE = 5;
function idleState() {
    return { status: 'idle', cards: [] };
}
export class RadarEngine {
    deps;
    sessions = new Map();
    retryAt = 0;
    /** sessionId -> hand-edited keywords/error, hydrated from signals.json. */
    overrides;
    disposed = false;
    now;
    setTimer;
    clearTimer;
    constructor(deps) {
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
        this.setTimer =
            deps.setTimer ??
                ((handler, ms) => {
                    const handle = setTimeout(handler, ms);
                    // Never keep the process alive just for a retry timer.
                    if (typeof handle.unref === 'function') {
                        ;
                        handle.unref();
                    }
                    return handle;
                });
        this.clearTimer =
            deps.clearTimer ??
                ((handle) => {
                    clearTimeout(handle);
                });
    }
    /** Stop all timers (plugin unload). */
    dispose() {
        this.disposed = true;
        this.invalidate();
        this.sessions.clear();
    }
    entry(sessionId) {
        const existing = this.sessions.get(sessionId);
        if (existing !== undefined)
            return existing;
        const created = { state: idleState(), lastKey: '', lastAt: 0, seen: [] };
        this.sessions.set(sessionId, created);
        return created;
    }
    /** Await the local preview or the current refresh so no stale preview is returned. */
    async get(sessionId) {
        if (sessionId.trim() === '')
            return idleState();
        const entry = this.entry(sessionId);
        if (entry.inflight !== undefined)
            return entry.inflight;
        const settings = this.deps.settings();
        const key = await this.keyFor(sessionId, settings);
        const stale = entry.state.status === 'idle' ||
            key !== entry.lastKey ||
            this.now() - entry.lastAt >= settings.refreshDebounceMs ||
            entry.state.status === 'rateLimited' ||
            entry.state.status === 'error';
        return stale ? this.refresh(sessionId) : entry.state;
    }
    plan(signal, override, settings) {
        const trending = isSignalEmpty(signal) && !override && !signal.filtered;
        const terms = signal.keywords.filter(term => isPublicTerm(term) || (override?.keywords !== undefined && isPreviewTerm(term)));
        const keywords = [...new Set([...publicErrorTerms(signal.errorText), ...terms])];
        const safe = { ...signal, keywords, errorText: undefined };
        const options = this.queryOptions(settings);
        const trendOptions = this.trendingOptions(settings);
        const queries = trending ? buildTrendingQueries(trendOptions) : buildQueries(safe, options);
        const hash = trending ? trendingHash(trendOptions) : queryHash(safe, options);
        return {
            trending, safe, options, queries, hash,
            confirm: settings.manualSearch || terms.some(term => !isPublicTerm(term)),
            key: [trending ? 'trend' : 'query', hash, signalHash(signal), settings.allowNetwork,
                settings.manualSearch, settings.enableAiSummary, settings.maxCards].join(':'),
        };
    }
    keyFor(sessionId, settings) {
        return this.signalFor(sessionId, settings).then(({ signal, override }) => this.plan(signal, override, settings).key);
    }
    trendingOptions(settings) {
        return {
            minStars: settings.minStars,
            languages: settings.languages.filter(isPublicTerm),
            chineseOnly: settings.chineseOnly,
            now: this.now(),
        };
    }
    /**
     * The signal actually used for queries: the extractor's output, unless the
     * user edited the chips. A user-provided keyword list *replaces* extraction
     * (that is the point of editing it), while a pasted error replaces only the
     * error line.
     */
    async signalFor(sessionId, settings) {
        const override = (await this.loadOverrides()).get(sessionId);
        const extracted = extractSignal(sessionId, this.deps.getEvents(sessionId), {
            languages: settings.languages.filter(isPublicTerm),
            now: this.now(),
        });
        // Unknown auto-extracted identifiers must not become manual terms when editing chips.
        const blocked = !isSignalEmpty(extracted);
        extracted.keywords = extracted.keywords.filter(isPublicTerm);
        extracted.filtered = blocked && isSignalEmpty(extracted);
        if (override === undefined)
            return { signal: extracted, override };
        const signal = { ...extracted, keywords: [...extracted.keywords] };
        if (override.keywords !== undefined)
            signal.keywords = override.keywords.slice(0, 5);
        if (override.errorText === null) {
            delete signal.errorText;
        }
        else if (typeof override.errorText === 'string' && override.errorText !== '') {
            signal.errorText = override.errorText;
        }
        return { signal, override };
    }
    async loadOverrides() {
        if (this.overrides !== undefined)
            return this.overrides;
        const map = new Map();
        try {
            const file = await this.deps.store.signals.read();
            for (const [sessionId, override] of Object.entries(file.sessions))
                map.set(sessionId, override);
        }
        catch (error) {
            this.log(`读取手动关键词失败：${error instanceof Error ? error.message : String(error)}`);
        }
        this.overrides ??= map;
        return this.overrides;
    }
    /** The panel-facing keyword/error fields, plus their edited-by-hand flags. */
    signalFields(signal, override) {
        return {
            keywords: signal.keywords,
            ...(signal.errorText === undefined ? {} : { errorText: signal.errorText }),
            ...(override?.keywords === undefined ? {} : { keywordsManual: true }),
            ...(override?.errorText === undefined ? {} : { errorManual: true }),
        };
    }
    /**
     * Add/drop keywords or set the error line for one session, then refresh so
     * the cards match the new signal immediately.
     */
    async setSignal(sessionId, patch) {
        if (sessionId.trim() === '')
            return idleState();
        const overrides = await this.loadOverrides();
        const previous = overrides.get(sessionId);
        if (patch.reset === true) {
            overrides.delete(sessionId);
        }
        else {
            const next = { at: this.now() };
            const keywords = patch.keywords === undefined
                ? previous?.keywords
                : [...new Set(patch.keywords.map((item) => item.trim()).filter((item) => item !== ''))].slice(0, 5);
            if (keywords !== undefined)
                next.keywords = keywords;
            const errorText = patch.errorText === undefined ? previous?.errorText : patch.errorText === null ? null : patch.errorText.slice(0, 200);
            if (errorText !== undefined)
                next.errorText = errorText;
            if (next.keywords === undefined && next.errorText === undefined)
                overrides.delete(sessionId);
            else
                overrides.set(sessionId, next);
        }
        try {
            await this.deps.store.signals.update(() => ({ sessions: Object.fromEntries(overrides) }));
            await this.deps.store.pruneSignals();
        }
        catch (error) {
            this.log(`保存手动关键词失败：${error instanceof Error ? error.message : String(error)}`);
        }
        // A new keyword list is a different query: force, so the debounce window
        // cannot serve the previous batch.
        const entry = this.entry(sessionId);
        entry.lastKey = '';
        entry.lastAt = 0;
        return this.refreshNow(sessionId);
    }
    queryOptions(settings) {
        return {
            minStars: settings.minStars,
            languages: settings.languages.filter(isPublicTerm),
            chineseOnly: settings.chineseOnly,
            maxQueries: MAX_QUERIES,
        };
    }
    log(message) {
        this.deps.log?.(message);
    }
    /** Force a new refresh (the panel's ⟳ button). */
    async refreshNow(sessionId, approved) {
        return this.refresh(sessionId, true, approved);
    }
    /** A refresh that honours the cache and debounce windows. */
    async refresh(sessionId, force = false, approved) {
        if (this.disposed || !sessionId.trim())
            return idleState();
        const settings = this.deps.settings();
        const entry = this.entry(sessionId);
        if (!force && entry.inflight !== undefined)
            return entry.inflight;
        if (entry.autoRetry !== undefined && this.retryAt <= this.now()) {
            this.clearTimer(entry.autoRetry);
            entry.autoRetry = undefined;
        }
        entry.controller?.abort();
        const controller = new AbortController();
        entry.controller = controller;
        const run = this.runRefresh(sessionId, settings, entry, force, controller.signal, approved).catch(() => {
            if (!controller.signal.aborted)
                entry.state = { status: 'error', cards: [], errorMessage: '刷新失败，请重试' };
            return entry.state;
        });
        entry.inflight = run;
        try {
            return await run;
        }
        finally {
            if (entry.inflight === run)
                entry.inflight = undefined;
        }
    }
    async runRefresh(sessionId, settings, entry, force, cancel, approved) {
        const now = this.now();
        const { signal, override } = await this.signalFor(sessionId, settings);
        const { trending, safe, options, queries, hash, key, confirm } = this.plan(signal, override, settings);
        const fields = {
            ...this.signalFields(signal, override), queries,
            requiresConfirmation: confirm && settings.allowNetwork,
            persistenceWarning: !this.deps.store.signals.persisted || !this.deps.store.feedback.persisted,
        };
        const approvedCurrent = entry.lastKey === key && entry.state.requiresConfirmation &&
            JSON.stringify(approved) === JSON.stringify(queries);
        cancel.throwIfAborted();
        const quota = this.deps.client.lastQuota;
        if (!force &&
            key === entry.lastKey &&
            entry.state.status === 'ready' &&
            now - entry.lastAt < settings.refreshDebounceMs) {
            return entry.state;
        }
        const cached = await this.readCache(hash);
        let feedback = await this.deps.store.feedback.read();
        cancel.throwIfAborted();
        const replay = (notice) => ({
            ...(cached ? this.cachedState(cached, settings, notice, feedback, safe) : { status: 'empty', cards: [], notice }),
            ...fields,
        });
        entry.lastAt = now;
        entry.lastKey = key;
        if (!settings.allowNetwork) {
            entry.state = cached ? replay('已关闭联网，显示本地缓存') :
                { ...fields, status: 'offline', cards: [], notice: '已关闭联网，且本地还没有缓存。' };
            return entry.state;
        }
        if (!queries.length) {
            entry.state = { ...fields, status: 'empty', cards: [], notice: '没有可公开搜索的技术词，请添加关键词。' };
            return entry.state;
        }
        if (confirm && !approvedCurrent) {
            entry.state = replay(approved ? '查询已变化，请重新确认。' : '仅在确认后向 GitHub 发送下列查询。');
            return entry.state;
        }
        if (!force && this.retryAt <= now && cached && now - cached.at < CACHE_FRESH_MS) {
            entry.state = replay('来自本地缓存');
            this.kickL2(sessionId, entry, hash, cached.at, cancel);
            return entry.state;
        }
        if (this.retryAt > now) {
            entry.state = { ...replay('GitHub 限速，请稍后重试'), status: 'rateLimited', retryAfterMs: this.retryAt - now };
            return entry.state;
        }
        entry.state = { ...fields, status: 'loading', cards: [], trending, quota };
        const candidates = new Map();
        let rateLimited;
        let lastError;
        let okCount = 0;
        let networkFailed = false;
        // Count physical requests, including a transport retry and any lower star floor.
        let remaining = MAX_QUERIES;
        const reserve = () => {
            if (remaining <= 0 || cancel.aborted || !this.deps.settings().allowNetwork)
                return false;
            remaining--;
            return true;
        };
        // Split out because trending mode can need a second page: `?page=N` is how
        // GitHub serves "the next batch", and the refresh cycle drains page 1.
        const collect = async (page) => {
            if (trending)
                remaining = MAX_QUERIES;
            for (const [queryIndex, query] of queries.entries()) {
                if (candidates.size >= MAX_CANDIDATES || !reserve())
                    break;
                const outcome = await this.deps.client.search(query, { page, signal: cancel, reserveRetry: reserve });
                cancel.throwIfAborted();
                if (outcome.kind === 'ok') {
                    okCount += 1;
                    if (outcome.repos.length === 0)
                        continue;
                    // The band index rides along in the source tag so the ranker can
                    // interleave the trending bands instead of returning the ceiling of one.
                    const source = trending
                        ? `trending:${queryIndex}`
                        : /in:readme/.test(query)
                            ? 'error'
                            : errorSourceOf(query, safe);
                    for (const repo of outcome.repos) {
                        if (typeof repo.full_name !== 'string' || repo.full_name === '')
                            continue;
                        if (repo.archived === true)
                            continue;
                        const existing = candidates.get(repo.full_name);
                        if (existing !== undefined) {
                            if (!existing.sources.includes(source))
                                existing.sources.push(source);
                            continue;
                        }
                        if (candidates.size >= MAX_CANDIDATES)
                            break;
                        candidates.set(repo.full_name, { repo, sources: [source] });
                    }
                    continue;
                }
                if (outcome.kind === 'rateLimited') {
                    this.retryAt = this.now() + outcome.retryAfterMs;
                    rateLimited = outcome;
                    break;
                }
                if (outcome.kind === 'error') {
                    lastError = outcome.message;
                    if (/网络请求失败/.test(outcome.message))
                        networkFailed = true;
                }
            }
        };
        await collect(1);
        // A niche topic may have no repository above `minStars` at all, and `empty`
        // is the honest-but-useless answer there. One relaxed retry gives the small
        // projects a chance without spending the whole per-refresh query budget.
        let relaxed = false;
        if (!confirm && !rateLimited && okCount > 0 && candidates.size === 0 &&
            safe.keywords.length > 0 && settings.minStars > 0) {
            const relaxedOptions = { ...options, minStars: 0, maxQueries: 1 };
            for (const query of buildQueries(safe, relaxedOptions)) {
                if (!reserve())
                    break;
                const outcome = await this.deps.client.search(query, { signal: cancel, reserveRetry: reserve });
                cancel.throwIfAborted();
                if (outcome.kind === 'rateLimited') {
                    this.retryAt = this.now() + outcome.retryAfterMs;
                    rateLimited = outcome;
                }
                if (outcome.kind !== 'ok')
                    break;
                okCount += 1;
                const source = errorSourceOf(query, safe);
                for (const repo of outcome.repos) {
                    if (typeof repo.full_name !== 'string' || repo.full_name === '')
                        continue;
                    if (repo.archived === true)
                        continue;
                    if (candidates.size >= MAX_CANDIDATES)
                        break;
                    if (!candidates.has(repo.full_name))
                        candidates.set(repo.full_name, { repo, sources: [source] });
                }
                if (candidates.size > 0)
                    break;
            }
            relaxed = candidates.size > 0;
        }
        feedback = await this.deps.store.feedback.read();
        cancel.throwIfAborted();
        if (candidates.size === 0 && rateLimited !== undefined) {
            const retryAfterMs = Math.max(1_000, rateLimited.retryAfterMs);
            entry.state = {
                ...replay('GitHub 限速'),
                status: 'rateLimited',
                retryAfterMs,
                notice: `GitHub 暂时限速，约 ${Math.round(retryAfterMs / 1000)} 秒后重试`,
                ...(rateLimited.quota === undefined ? {} : { quota: rateLimited.quota }),
                ...(settings.githubToken.trim() === ''
                    ? { errorMessage: '配置一个只读令牌可以把额度从每分钟 10 次提升到 30 次' }
                    : {}),
            };
            if (!confirm)
                this.scheduleAutoRetry(sessionId, retryAfterMs);
            return entry.state;
        }
        if (okCount === 0) {
            if (cached !== undefined) {
                entry.state = replay(`连不上 GitHub，显示缓存于 ${this.minutesAgo(cached.at)}前的推荐`);
                entry.lastKey = key;
                entry.lastAt = now;
                entry.state.status = 'offline';
                return entry.state;
            }
            entry.state = {
                status: networkFailed ? 'offline' : 'error',
                cards: [],
                ...fields,
                ...(lastError === undefined ? {} : { errorMessage: lastError }),
                ...(networkFailed ? { notice: '网络不可用，检查代理或稍后再试' } : {}),
            };
            return entry.state;
        }
        cancel.throwIfAborted();
        const shownBefore = trending ? (entry.trendShown ?? []) : [];
        const rankNow = (seen, pool) => rankRepos([...pool.values()], {
            signal: safe,
            settings,
            feedback,
            seen,
            now,
            trending,
        });
        // In trending mode the batch is a fixed list of what is hot today: hiding
        // the cards already shown is what turns ⟳ into "the next five", and once
        // page 1 is drained the next page continues the rotation.
        let ranked = rankNow(trending ? shownBefore : entry.seen, candidates);
        // Revalidation can return exactly the previous page. Seen is a preference,
        // unlike a dismissal, so retain eligible cards when the new pool is small.
        if (!trending && ranked.cards.length < settings.maxCards && entry.seen.length) {
            const all = rankNow([], candidates);
            const fresh = new Set(ranked.cards.map(card => card.fullName));
            const owners = new Set(ranked.cards.map(card => card.fullName.split('/')[0]));
            for (const card of all.cards) {
                const owner = card.fullName.split('/')[0];
                if (ranked.cards.length >= settings.maxCards)
                    break;
                if (fresh.has(card.fullName) || owners.has(owner))
                    continue;
                ranked.cards.push(card);
                owners.add(owner);
            }
        }
        if (!rateLimited && trending && ranked.cards.length < settings.maxCards && shownBefore.length > 0) {
            const nextPage = (entry.trendPage ?? 1) + 1;
            if (nextPage <= TREND_MAX_PAGE) {
                entry.trendPage = nextPage;
                entry.trendShown = [];
                candidates.clear();
                okCount = 0;
                rateLimited = undefined;
                await collect(nextPage);
                feedback = await this.deps.store.feedback.read();
                cancel.throwIfAborted();
                if (candidates.size > 0)
                    ranked = rankNow([], candidates);
            }
            else {
                // GitHub search stops serving results past ~1000; cycle back to page 1.
                entry.trendPage = 1;
                entry.trendShown = [];
                candidates.clear();
                await collect(1);
                feedback = await this.deps.store.feedback.read();
                cancel.throwIfAborted();
                if (candidates.size > 0)
                    ranked = rankNow([], candidates);
            }
        }
        if (trending && !ranked.cards.length && rateLimited) {
            entry.state = { ...replay('GitHub 限速，暂时保留上一批'), status: 'rateLimited', retryAfterMs: rateLimited.retryAfterMs };
            if (!confirm)
                this.scheduleAutoRetry(sessionId, rateLimited.retryAfterMs);
            return entry.state;
        }
        const quotaNow = this.deps.client.lastQuota;
        const anonymous = settings.githubToken.trim() === '';
        const state = {
            status: ranked.cards.length === 0 ? 'empty' : 'ready',
            cards: ranked.cards,
            updatedAt: now,
            ...fields,
            ...(trending ? { trending: true } : {}),
            anonymous,
            ...(quotaNow === undefined ? {} : { quota: quotaNow }),
        };
        if (ranked.cards.length === 0) {
            state.notice = settings.chineseOnly
                ? '只保留中文社区项目，这一轮没有命中。看看「关掉这个开关」？'
                : '这一轮没有找到合适的项目，稍后再试或换个话题。';
        }
        else if (trending) {
            state.notice = '会话里还没有足够的线索，先给你看最近热门的项目；点 ⟳ 换一批，或「＋ 加关键词」按你的方向找';
        }
        else if (relaxed && settings.minStars > 0 && ranked.cards.every((card) => card.stars < settings.minStars)) {
            // Be honest about what the relaxed retry did: these are early-stage repos,
            // not the 30★+ ones the settings asked for.
            state.notice = `没有找到 ${settings.minStars} 星以上的仓库，下面是刚起步但相关的项目`;
        }
        else if (settings.chineseOnly) {
            state.notice = '仅看中文项目 · 覆盖范围较窄，结果可能变少';
        }
        else if (rateLimited !== undefined) {
            state.notice = `部分查询被限速，结果可能偏少（约 ${Math.round(rateLimited.retryAfterMs / 1000)} 秒后恢复）`;
        }
        entry.state = state;
        entry.lastKey = key;
        entry.lastAt = now;
        if (!trending) {
            entry.seen = [...new Set([...entry.seen, ...ranked.cards.map((card) => card.fullName)])].slice(-80);
        }
        else {
            const base = entry.trendShown ?? [];
            entry.trendShown = [...new Set([...base, ...ranked.cards.map((card) => card.fullName)])].slice(-150);
        }
        await this.writeCache({
            at: now,
            queryHash: hash,
            keywords: safe.keywords,
            cards: ranked.cards,
            ...(trending ? { trending: true } : {}),
            ...(quotaNow === undefined ? {} : { quota: quotaNow }),
        }, cancel);
        if (!cancel.aborted && !this.deps.store.cache.persisted)
            entry.state.persistenceWarning = true;
        if (settings.enableAiSummary && this.deps.l2 !== undefined && ranked.cards.length > 0) {
            this.kickL2(sessionId, entry, hash, now, cancel);
        }
        return entry.state;
    }
    minutesAgo(at) {
        const minutes = Math.max(0, Math.round((this.now() - at) / 60_000));
        return minutes <= 0 ? '刚刚' : `${minutes} 分钟`;
    }
    cachedState(cached, settings, notice, feedback, safe) {
        const sameTerms = JSON.stringify(cached.keywords) === JSON.stringify(safe.keywords);
        const cards = cached.cards.filter(card => !isDismissed(card.fullName, feedback, this.now()) && !card.archived &&
            (!settings.chineseOnly || card.zh !== '')).slice(0, settings.maxCards)
            .map(card => sameTerms || cached.trending ? card : { ...card, why: '来自当前查询的本地缓存' });
        if (!cards.length && cached.cards.length)
            notice = '本批项目已全部隐藏，请换一批或调整筛选。';
        return {
            status: cards.length === 0 ? 'empty' : 'ready',
            cards,
            updatedAt: cached.at,
            keywords: cached.keywords,
            cached: true,
            ...(cached.trending === true ? { trending: true } : {}),
            anonymous: settings.githubToken.trim() === '',
            notice: cached.trending === true ? `近期热门 · ${notice}` : notice,
            ...(cached.quota === undefined ? {} : { quota: cached.quota }),
        };
    }
    scheduleAutoRetry(sessionId, ms) {
        const entry = this.entry(sessionId);
        if (entry.autoRetry !== undefined)
            this.clearTimer(entry.autoRetry);
        const key = entry.lastKey;
        entry.autoRetry = this.setTimer(() => {
            entry.autoRetry = undefined;
            if (this.disposed || entry.lastKey !== key || entry.inflight || !this.deps.settings().allowNetwork ||
                this.deps.settings().manualSearch || entry.state.status !== 'rateLimited')
                return;
            void this.keyFor(sessionId, this.deps.settings()).then(current => {
                if (current === key && entry.lastKey === key && !entry.inflight && !this.disposed) {
                    return this.refresh(sessionId, true);
                }
            }).catch((error) => {
                this.log(`限速后重试失败：${error instanceof Error ? error.message : String(error)}`);
            });
        }, Math.min(ms + 500, 2_147_483_647));
    }
    kickL2(sessionId, entry, hash, at, cancel) {
        const runner = this.deps.l2;
        if (runner === undefined)
            return;
        if (cancel.aborted || !this.deps.settings().allowNetwork || !this.deps.settings().enableAiSummary)
            return;
        // Cached renders re-enter here on every cache hit; one batch per minute is
        // plenty because the answer is memoised in summaries.json anyway.
        const now = this.now();
        if (entry.l2At !== undefined && now - entry.l2At < 60_000)
            return;
        const cards = entry.state.cards.filter((card) => card.zhSource === 'template');
        if (cards.length === 0)
            return;
        entry.l2At = now;
        void runner
            .run(cards, sessionId, (rows) => {
            if (this.disposed || cancel.aborted)
                return;
            const byName = new Map(rows.map((row) => [row.fullName, row.zh]));
            let changed = false;
            const next = entry.state.cards.map((card) => {
                const zh = byName.get(card.fullName);
                if (zh === undefined || zh === card.zh)
                    return card;
                changed = true;
                return { ...card, zh, zhSource: 'llm' };
            });
            if (!changed)
                return;
            entry.state = { ...entry.state, cards: next };
            void this.deps.store.cache.update(file => {
                const cached = file.entries[hash];
                if (cancel.aborted || !cached || cached.at !== at)
                    return;
                cached.cards = cached.cards.map(card => {
                    const zh = byName.get(card.fullName);
                    return zh ? { ...card, zh, zhSource: 'llm' } : card;
                });
                return file;
            });
        }, cancel)
            .catch(() => {
            this.log('AI 摘要失败');
        });
    }
    async readCache(hash) {
        try {
            const file = await this.deps.store.cache.read();
            return file.entries[hash];
        }
        catch {
            return undefined;
        }
    }
    async writeCache(entry, cancel) {
        try {
            await this.deps.store.cache.update(file => {
                if (cancel.aborted)
                    return;
                file.entries[entry.queryHash] = entry;
                return file;
            });
            await this.deps.store.pruneCache(this.now());
        }
        catch (error) {
            this.log(`写入缓存失败：${error instanceof Error ? error.message : String(error)}`);
        }
    }
    async dismiss(fullName, sessionId) {
        const name = fullName.trim().toLowerCase();
        if (!name)
            return undefined;
        const file = this.deps.store.feedback;
        await file.update(feedback => {
            feedback.dismissed[name] = this.now();
            return feedback;
        });
        let affected;
        for (const [id, entry] of this.sessions) {
            const cards = entry.state.cards.filter(card => card.fullName.toLowerCase() !== name);
            if (cards.length !== entry.state.cards.length) {
                entry.state = { ...entry.state, cards };
                if (!cards.length && entry.state.status !== 'loading') {
                    entry.state.status = 'empty';
                    entry.state.notice = '本批项目已全部隐藏，请换一批。';
                }
            }
            if (id === sessionId || sessionId === undefined)
                affected = entry.state;
        }
        return file.persisted ? affected : { ...(affected ?? idleState()), persistenceWarning: true };
    }
    async recordClick(fullName) {
        const name = fullName.trim();
        if (!name)
            return;
        await this.deps.store.feedback.update(feedback => {
            feedback.clicked[name] = (feedback.clicked[name] ?? 0) + 1;
            return feedback;
        });
    }
    async clearLocalData() {
        this.invalidate();
        this.sessions.clear();
        this.overrides = new Map();
        const { cache, summaries, feedback, signals } = this.deps.store;
        await Promise.all([
            cache.write({ entries: {} }), summaries.write({ entries: {} }),
            feedback.write({ dismissed: {}, clicked: {}, stars: {} }), signals.write({ sessions: {} }),
        ]);
        return [cache, summaries, feedback, signals].every(file => file.persisted);
    }
    invalidate(sessionId) {
        for (const [id, entry] of this.sessions) {
            if (sessionId !== undefined && id !== sessionId)
                continue;
            entry.controller?.abort();
            if (entry.autoRetry !== undefined)
                this.clearTimer(entry.autoRetry);
            entry.autoRetry = undefined;
            entry.inflight = undefined;
            entry.lastKey = '';
            entry.l2At = undefined;
            entry.lastAt = 0;
            entry.state = idleState();
        }
    }
}
function errorSourceOf(query, signal) {
    const keyword = signal.keywords.find((kw) => query.includes(kw));
    return keyword === undefined ? 'keyword:' : `keyword:${keyword}`;
}
