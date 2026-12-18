export const DEFAULT_BASE_URL = 'https://api.github.com';
export const USER_AGENT = 'dsh-github-radar/0.1.1';
const PER_PAGE = 20;
const ANON_INTERVAL_MS = 2_000;
const TOKEN_INTERVAL_MS = 1_000;
const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 2_147_480_000;
function headerOf(response, name) {
    const headers = response.headers;
    if (headers === null || headers === undefined)
        return undefined;
    const get = headers.get;
    if (typeof get === 'function') {
        const value = get.call(headers, name);
        return value === null || value === undefined ? undefined : value;
    }
    const record = headers;
    const direct = record[name] ?? record[name.toLowerCase()];
    return typeof direct === 'string' ? direct : undefined;
}
function parseQuota(response, now) {
    const remainingRaw = headerOf(response, 'x-ratelimit-remaining');
    const limitRaw = headerOf(response, 'x-ratelimit-limit');
    const resetRaw = headerOf(response, 'x-ratelimit-reset');
    const remaining = remainingRaw === undefined ? Number.NaN : Number.parseInt(remainingRaw, 10);
    const limit = limitRaw === undefined ? Number.NaN : Number.parseInt(limitRaw, 10);
    const resetAt = resetRaw === undefined ? Number.NaN : Number.parseInt(resetRaw, 10);
    if (Number.isNaN(remaining) || Number.isNaN(limit))
        return undefined;
    return {
        remaining,
        limit,
        resetAt: Number.isNaN(resetAt) ? Math.floor(now / 1000) + 60 : resetAt,
    };
}
function retryAfterMs(response, quota, now) {
    const retryAfter = headerOf(response, 'retry-after');
    if (retryAfter !== undefined) {
        const seconds = Number.parseFloat(retryAfter);
        if (Number.isFinite(seconds)) {
            return Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_MS, Math.round(seconds * 1000)));
        }
        const at = Date.parse(retryAfter);
        if (!Number.isNaN(at))
            return Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_MS, at - now));
    }
    if (quota !== undefined) {
        const wait = quota.resetAt * 1000 - now;
        if (Number.isFinite(wait) && wait > 0)
            return Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_MS, wait));
    }
    return 60_000;
}
const defaultSleep = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
});
/** Lazily build an undici ProxyAgent; `undefined` when undici is unavailable. */
export async function createProxyDispatcher(proxyUrl) {
    if (proxyUrl.trim() === '')
        return undefined;
    try {
        // Non-literal specifier: `undici` is optional, so it must not be a build-time
        // dependency of this package's types.
        const specifier = 'undici';
        const undici = (await import(specifier));
        if (typeof undici.ProxyAgent !== 'function')
            return undefined;
        return new undici.ProxyAgent(proxyUrl);
    }
    catch {
        return undefined;
    }
}
export class GithubClient {
    chain = Promise.resolve();
    lastStart = 0;
    pages = new Map();
    retryAt = 0;
    epoch = 0;
    now;
    sleep;
    fetchImpl;
    baseUrl;
    userAgent;
    explicitInterval;
    token;
    dispatcher;
    quota;
    constructor(options = {}) {
        this.token = (options.token ?? '').trim();
        this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
        this.userAgent = options.userAgent ?? USER_AGENT;
        this.now = options.now ?? (() => Date.now());
        this.sleep = options.sleep ?? defaultSleep;
        this.explicitInterval = options.minIntervalMs;
        this.dispatcher = options.proxy?.dispatcher;
        this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    }
    /** Swap the token without rebuilding the queue. */
    setToken(token) {
        if (this.token !== token.trim()) {
            this.clearPages();
            this.quota = undefined;
        }
        this.token = (token ?? '').trim();
    }
    clearPages() {
        this.pages.clear();
        this.epoch++;
    }
    hasToken() {
        return this.token !== '';
    }
    /** Attach (or clear) the connection dispatcher used for proxy support. */
    setProxy(dispatcher) {
        this.dispatcher = dispatcher;
    }
    get minIntervalMs() {
        if (this.explicitInterval !== undefined)
            return this.explicitInterval;
        return this.hasToken() ? TOKEN_INTERVAL_MS : ANON_INTERVAL_MS;
    }
    /** Last known quota (may be undefined before the first request). */
    get lastQuota() {
        return this.quota;
    }
    enqueue(task, signal) {
        const run = this.chain.then(async () => {
            if (signal?.aborted)
                return task();
            const wait = this.lastStart + this.minIntervalMs - this.now();
            if (wait > 0)
                await this.sleep(wait);
            this.lastStart = this.now();
            return task();
        });
        // Keep the chain alive even when a task rejects.
        this.chain = run.then(() => undefined, () => undefined);
        return run;
    }
    headers(extra = {}) {
        const headers = {
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            'user-agent': this.userAgent,
            ...extra,
        };
        if (this.hasToken())
            headers.authorization = `Bearer ${this.token}`;
        return headers;
    }
    /** `GET /search/repositories` for one query. */
    async search(query, options = {}) {
        const trimmed = query.trim();
        if (trimmed === '')
            return { kind: 'error', message: '空查询' };
        const page = Number.isFinite(options.page) ? Math.max(1, Math.floor(options.page)) : 1;
        const epoch = this.epoch;
        return this.enqueue(() => this.searchOnce(trimmed, options.signal, options.reserveRetry ?? (() => true), page, epoch), options.signal);
    }
    async searchOnce(query, signal, reserveRetry, page, epoch) {
        const cancelled = () => signal?.aborted || epoch !== this.epoch;
        if (cancelled())
            return { kind: 'error', message: '请求已取消' };
        const wait = this.retryAt - this.now();
        if (wait > 0)
            return { kind: 'rateLimited', retryAfterMs: wait, message: 'GitHub 限速' };
        const pageParam = page > 1 ? `&page=${page}` : '';
        const url = `${this.baseUrl}/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=${PER_PAGE}${pageParam}`;
        // Page 2 has its own ETag: reusing page 1's validator would hand back 304.
        const cached = this.pages.get(url);
        const etag = cached?.etag;
        const init = {
            method: 'GET',
            headers: this.headers(etag === undefined ? {} : { 'if-none-match': etag }),
        };
        if (signal !== undefined)
            init.signal = signal;
        if (this.dispatcher !== undefined)
            init.dispatcher = this.dispatcher;
        let response;
        try {
            response = await this.fetchImpl(url, init);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { kind: 'error', message: `网络请求失败：${message}` };
        }
        if (cancelled())
            return { kind: 'error', message: '请求已取消' };
        const status = typeof response.status === 'number'
            ? response.status
            : 0;
        const quota = parseQuota(response, this.now());
        if (quota !== undefined)
            this.quota = quota;
        if (quota?.remaining === 0)
            this.retryAt = quota.resetAt * 1000;
        if (status === 304) {
            if (!cached) {
                if (reserveRetry?.()) {
                    await this.sleep(this.minIntervalMs);
                    this.lastStart = this.now();
                    return this.searchOnce(query, signal, undefined, page, epoch);
                }
                return { kind: 'error', message: 'GitHub 返回 304 但本地没有对应数据', status };
            }
            this.pages.delete(url);
            this.pages.set(url, cached);
            return { kind: 'ok', repos: cached.repos, etag: cached.etag, quota };
        }
        if (status === 403 || status === 429) {
            this.retryAt = Math.max(this.retryAt, this.now() + retryAfterMs(response, quota, this.now()));
            const resetHint = quota === undefined ? '' : `（额度 ${Math.max(0, quota.remaining)}/${quota.limit}）`;
            return {
                kind: 'rateLimited',
                retryAfterMs: this.retryAt - this.now(),
                message: `GitHub 限速${resetHint}`,
                ...(quota === undefined ? {} : { quota }),
            };
        }
        if (status >= 500) {
            if (reserveRetry?.()) {
                await this.sleep(Math.max(1_000, this.minIntervalMs));
                this.lastStart = this.now();
                return this.searchOnce(query, signal, undefined, page, epoch);
            }
            return { kind: 'error', message: `GitHub 服务异常（HTTP ${status}）`, status };
        }
        if (status !== 200) {
            const message = await this.readMessage(response);
            return {
                kind: 'error',
                message: message === '' ? `GitHub 返回 HTTP ${status}` : `GitHub 返回 HTTP ${status}：${message}`,
                status,
            };
        }
        let payload;
        try {
            payload = await response.json();
        }
        catch {
            return { kind: 'error', message: 'GitHub 返回的内容无法解析', status };
        }
        const items = payload.items;
        const repos = Array.isArray(items)
            ? items.filter(item => item !== null && typeof item === 'object' &&
                item.private !== true && (!item.visibility || item.visibility === 'public'))
            : [];
        const newEtag = headerOf(response, 'etag');
        if (cancelled())
            return { kind: 'error', message: '请求已取消' };
        this.pages.delete(url);
        if (newEtag) {
            this.pages.set(url, { etag: newEtag, repos });
            if (this.pages.size > 40)
                this.pages.delete(this.pages.keys().next().value);
        }
        return { kind: 'ok', repos, ...(quota === undefined ? {} : { quota }), ...(newEtag === undefined ? {} : { etag: newEtag }) };
    }
    async readMessage(response) {
        try {
            const json = response.json;
            if (typeof json === 'function') {
                const payload = (await json.call(response));
                if (typeof payload.message === 'string')
                    return payload.message.slice(0, 120);
            }
        }
        catch {
            // fall through
        }
        return '';
    }
    /** `GET /rate_limit` — used by the settings page's 「测试连接」 button. */
    async rateLimit(signal) {
        return this.enqueue(async () => {
            if (signal?.aborted)
                return { ok: false };
            const init = { signal, method: 'GET', headers: this.headers() };
            if (this.dispatcher !== undefined)
                init.dispatcher = this.dispatcher;
            try {
                const response = (await this.fetchImpl(`${this.baseUrl}/rate_limit`, init));
                const status = typeof response.status === 'number' ? response.status : 0;
                if (status !== 200) {
                    return { ok: false, message: `HTTP ${status}` };
                }
                const payload = (await response.json?.());
                const search = payload?.resources?.search;
                if (search === undefined)
                    return { ok: true };
                const quota = {
                    remaining: typeof search.remaining === 'number' ? search.remaining : 0,
                    limit: typeof search.limit === 'number' ? search.limit : 0,
                    resetAt: typeof search.reset === 'number' ? search.reset : 0,
                };
                this.quota = quota;
                return { ok: true, quota };
            }
            catch (error) {
                return { ok: false, message: error instanceof Error ? error.message : String(error) };
            }
        });
    }
}
