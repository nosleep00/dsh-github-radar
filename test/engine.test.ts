import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const home = mkdtempSync(join(tmpdir(), 'radar-engine-'))
process.env.DSH_HOME = home
let caseIndex = 0

/** A private plugin-data dir, so no test sees another test's cache. */
function freshDir(): string {
  caseIndex += 1
  const dir = join(home, `case-${caseIndex}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

const { RadarEngine } = await import('../src/host/engine.js')
const { createStore } = await import('../src/host/store.js')
const { DEFAULT_SETTINGS } = await import('../src/host/index.js')

import { GithubClient } from '../src/host/github.js'
import type { SearchOutcome } from '../src/host/github.js'
import type { L2Runner } from '../src/host/engine.js'
import type { RadarQuota, RadarSettings } from '../src/host/types.js'

const NOW = Date.UTC(2026, 0, 1)
const DAY = 86_400_000

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

function repo(full_name: string, over: Record<string, unknown> = {}) {
  return {
    full_name,
    html_url: `https://github.com/${full_name}`,
    description: 'A fast async framework for APIs',
    topics: ['api', 'web'],
    language: 'Python',
    stargazers_count: 40_000,
    pushed_at: new Date(NOW - 2 * DAY).toISOString(),
    archived: false,
    fork: false,
    ...over,
  }
}

class FakeClient {
  queries: string[] = []
  pages: Array<number | undefined> = []
  readonly lastQuota: RadarQuota | undefined = { remaining: 8, limit: 10, resetAt: NOW + 60_000 }
  constructor(private readonly respond: (query: string, index: number) => SearchOutcome) {}
  async search(query: string, options: { page?: number } = {}): Promise<SearchOutcome> {
    this.queries.push(query)
    this.pages.push(options.page)
    return this.respond(query, this.queries.length - 1)
  }
}

const events = [
  {
    type: 'user/message',
    time: NOW,
    data: {
      message: {
        content: [{ type: 'text', text: '我在用 fastapi 写接口，pandas 读大文件特别慢，有什么替代方案' }],
      },
    },
  },
]

function settings(over: Partial<RadarSettings> = {}): RadarSettings {
  return { ...DEFAULT_SETTINGS, manualSearch: false, ...over }
}

function makeEngine(options: {
  respond?: (query: string, index: number) => SearchOutcome
  settings?: RadarSettings
  events?: typeof events
  l2?: L2Runner
  dir?: string
}) {
  process.env.DSH_HOME = options.dir ?? freshDir()
  const store = createStore()
  const client = new FakeClient(options.respond ?? (() => ({ kind: 'ok', repos: [repo('a/one'), repo('b/two')] })))
  const timers: Array<() => void> = []
  const current = options.settings ?? settings()
  const engine = new RadarEngine({
    getEvents: () => options.events ?? events,
    settings: () => current,
    client,
    store,
    now: () => NOW,
    setTimer: (handler) => {
      timers.push(handler)
      return timers.length
    },
    clearTimer: () => {},
    log: () => {},
    ...(options.l2 === undefined ? {} : { l2: options.l2 }),
  })
  return { engine, client, store, timers, current }
}

describe('RadarEngine', () => {
  it('produces cards from a session and caches them', async () => {
    const { engine, client, store } = makeEngine({})
    const state = await engine.refresh('s1')
    expect(state.status).toBe('ready')
    expect(state.cards).toHaveLength(2)
    expect(state.cards[0].zh.length).toBeGreaterThan(0)
    expect(state.keywords?.length).toBeGreaterThan(0)
    expect(client.queries.length).toBeGreaterThan(0)
    expect(client.queries.length).toBeLessThanOrEqual(3)

    const cache = await store.cache.read()
    expect(Object.keys(cache.entries)).toHaveLength(1)
  })

  it('does not search again inside the debounce window', async () => {
    const { engine, client } = makeEngine({})
    await engine.refresh('s2')
    const first = client.queries.length
    await engine.refresh('s2')
    expect(client.queries.length).toBe(first)
  })

  it('replays the cache when the network is unreachable', async () => {
    let failing = false
    const { engine, client } = makeEngine({
      respond: () => (failing ? { kind: 'error', message: '网络请求失败：fetch failed' } : { kind: 'ok', repos: [repo('a/one')] }),
    })
    const warm = await engine.refresh('s3')
    expect(warm.status).toBe('ready')

    failing = true
    const before = client.queries.length
    const state = await engine.refreshNow('s3')
    expect(client.queries.length).toBeGreaterThan(before)
    expect(state.status).toBe('offline')
    expect(state.cards.map((card) => card.fullName)).toEqual(['a/one'])
    expect(state.notice).toContain('缓存')
  })

  it('reports rate limiting and schedules a single retry', async () => {
    const { engine, timers } = makeEngine({
      respond: () => ({ kind: 'rateLimited', retryAfterMs: 30_000, message: 'API rate limit exceeded' }),
    })
    const state = await engine.refresh('s4')
    expect(state.status).toBe('rateLimited')
    expect(state.retryAfterMs).toBe(30_000)
    expect(state.notice).toContain('限速')
    expect(timers).toHaveLength(1)
  })

  it('serves the cache without touching GitHub when networking is off', async () => {
    const dir = freshDir()
    const online = makeEngine({ dir, respond: () => ({ kind: 'ok', repos: [repo('c/three')] }) })
    await online.engine.refresh('s5')

    const offline = makeEngine({ dir, settings: settings({ allowNetwork: false }) })
    const state = await offline.engine.refresh('s5')
    expect(offline.client.queries).toHaveLength(0)
    expect(state.status).toBe('ready')
    expect(state.notice).toContain('已关闭联网')
    expect(state.cards.map((card) => card.fullName)).toEqual(['c/three'])
  })

  it('explains itself when networking is off and there is no cache', async () => {
    const { engine } = makeEngine({ settings: settings({ allowNetwork: false }) })
    const state = await engine.refresh('s6')
    expect(state.status).toBe('offline')
    expect(state.notice).toContain('已关闭联网')
  })

  it('keeps only Chinese projects when chineseOnly is on', async () => {
    const { engine } = makeEngine({
      settings: settings({ chineseOnly: true }),
      respond: () => ({
        kind: 'ok',
        repos: [
          repo('zh/one', { description: '一个非常好用的中文接口框架', topics: ['chinese'] }),
          repo('en/two', { description: 'A fast framework', topics: ['web'] }),
        ],
      }),
    })
    const state = await engine.refresh('s7')
    expect(state.cards.map((card) => card.fullName)).toEqual(['zh/one'])
    expect(state.notice).toContain('中文')
  })

  it('dismisses a card and remembers it', async () => {
    const { engine, store } = makeEngine({})
    const state = await engine.refresh('s8')
    const [first] = state.cards
    const after = await engine.dismiss(first.fullName)
    expect(after?.cards.map((card) => card.fullName)).not.toContain(first.fullName)

    const feedback = await store.feedback.read()
    expect(feedback.dismissed[first.fullName]).toBe(NOW)
  })

  it('counts clicks for the ranking boost', async () => {
    const { engine, store } = makeEngine({})
    await engine.recordClick('a/one')
    await engine.recordClick('a/one')
    const feedback = await store.feedback.read()
    expect(feedback.clicked['a/one']).toBe(2)
  })

  it('shows trending repositories when the session has nothing to search for', async () => {
    const { engine, client } = makeEngine({
      events: [] as unknown as typeof events,
      respond: () => ({ kind: 'ok', repos: [repo('alpha/one'), repo('beta/two')] }),
    })
    const state = await engine.refresh('s9')
    expect(state.status).toBe('ready')
    expect(state.trending).toBe(true)
    expect(state.cards).toHaveLength(2)
    expect(state.keywords).toEqual([])
    expect(state.notice).toContain('线索')
    expect(state.cards[0].why).toContain('近期热门')
    // No keywords to search for: the fallback asks GitHub for what is hot,
    // using qualifier-only queries rather than an empty panel.
    expect(client.queries[0]).toContain('pushed:>=')
    expect(client.queries[0]).toContain('stars:')
  })

  it('shows the next batch on refresh instead of the same cards', async () => {
    const pool = Array.from({ length: 12 }, (_, index) => `owner${index}/trending${index}`)
    const { engine } = makeEngine({
      events: [] as unknown as typeof events,
      respond: () => ({ kind: 'ok', repos: pool.map((name) => repo(name)) }),
    })
    const first = await engine.refresh('s9b')
    expect(first.status).toBe('ready')
    const firstNames = first.cards.map((card) => card.fullName)
    expect(firstNames).toHaveLength(5)

    const second = await engine.refreshNow('s9b')
    const secondNames = second.cards.map((card) => card.fullName)
    // ⟳ means "换一批": the fixed daily list is rotated, not repeated.
    expect(second.status).toBe('ready')
    expect(secondNames).toHaveLength(5)
    expect(secondNames.filter((name) => firstNames.includes(name))).toEqual([])
  })

  it('reads a second search page once the first batch is drained', async () => {
    // Two repos per band: the first ⟳ takes them all, the next one has nothing
    // left on page 1 and must ask GitHub for page 2.
    const pool = Array.from({ length: 6 }, (_, index) => `owner${index}/trending${index}`)
    const { engine, client } = makeEngine({
      events: [] as unknown as typeof events,
      respond: () => ({ kind: 'ok', repos: pool.map((name) => repo(name)) }),
    })
    await engine.refresh('s9d')
    await engine.refreshNow('s9d')
    const third = await engine.refreshNow('s9d')
    expect(third.status).toBe('ready')
    expect(client.pages).toContain(2)
  })

  it('serves the trending batch from the cache on the next refresh', async () => {
    const dir = freshDir()
    const first = makeEngine({
      dir,
      events: [] as unknown as typeof events,
      respond: () => ({ kind: 'ok', repos: [repo('trend/one')] }),
    })
    await first.engine.refresh('s9c')

    const second = makeEngine({
      dir,
      events: [] as unknown as typeof events,
      respond: () => ({ kind: 'ok', repos: [] }),
    })
    const state = await second.engine.refresh('s9c')
    expect(state.status).toBe('ready')
    expect(state.trending).toBe(true)
    expect(state.cached).toBe(true)
    expect(second.client.queries).toEqual([])
  })

  it('retries with a relaxed star floor when nothing clears minStars', async () => {
    const { engine, client } = makeEngine({
      respond: (query) =>
        query.includes('stars:>=30')
          ? { kind: 'ok', repos: [] }
          : { kind: 'ok', repos: [repo('small/project', { stargazers_count: 12 })] },
    })
    const state = await engine.refresh('s11')
    expect(state.status).toBe('ready')
    expect(state.cards.map((card) => card.fullName)).toEqual(['small/project'])
    // Every normal query came back empty, then exactly one relaxed retry that
    // drops the star floor (`minStars: 0` leaves no `stars:>=` clause at all).
    expect(client.queries.length).toBeGreaterThan(1)
    expect(client.queries.at(-1)).not.toContain('stars:>=')
  })

  it('upgrades cards to AI summaries when the model answers', async () => {
    const l2: L2Runner = {
      run: async (_cards, _sessionId, onBatch) => {
        onBatch([{ fullName: 'a/one', zh: '模型写的中文一句话' }])
      },
    }
    const { engine } = makeEngine({ l2 })
    await engine.refresh('s10')
    await new Promise((resolve) => setTimeout(resolve, 0))
    const state = await engine.get('s10')
    const card = state.cards.find((item) => item.fullName === 'a/one')
    expect(card?.zh).toBe('模型写的中文一句话')
    expect(card?.zhSource).toBe('llm')
  })

  it('searches the keywords the user edited instead of the extracted ones', async () => {
    const { engine, client, store } = makeEngine({})
    await engine.refresh('s12')
    const extracted = client.queries.slice()

    // A fresh session: `seen` would otherwise filter every already-shown repo
    // out and the manual batch would look empty for the wrong reason.
    const state = await engine.setSignal('s12-manual', { keywords: ['crawler', 'scrapy'] })
    expect(state.status).toBe('ready')
    expect(state.keywords).toEqual(['crawler', 'scrapy'])
    expect(state.keywordsManual).toBe(true)

    const manual = client.queries.slice(extracted.length)
    expect(manual.length).toBeGreaterThan(0)
    expect(manual.every((query) => /crawler|scrapy/.test(query))).toBe(true)
    expect(manual.some((query) => /pandas|fastapi/.test(query))).toBe(false)

    const file = await store.signals.read()
    expect(file.sessions['s12-manual']?.keywords).toEqual(['crawler', 'scrapy'])
  })

  it('drops a keyword and stores the shorter list', async () => {
    const { engine, store } = makeEngine({})
    await engine.setSignal('s13', { keywords: ['alpha', 'beta', 'gamma'] })
    const state = await engine.setSignal('s13', { keywords: ['alpha', 'gamma'] })
    expect(state.keywords).toEqual(['alpha', 'gamma'])
    expect((await store.signals.read()).sessions.s13?.keywords).toEqual(['alpha', 'gamma'])
  })

  it('accepts a pasted error and can clear it again', async () => {
    const { engine, client } = makeEngine({ events: [] as unknown as typeof events })
    const withError = await engine.setSignal('s14', {
      keywords: ['retry'],
      errorText: 'ConnectionError: Max retries exceeded',
    })
    expect(withError.status).toBe('ready')
    expect(withError.errorText).toBe('ConnectionError: Max retries exceeded')
    expect(withError.errorManual).toBe(true)
    // A pasted error with no keywords still searches: the error becomes a
    // category query instead of an empty signal.
    expect(client.queries.some((query) => /retry|in:readme/.test(query))).toBe(true)

    const cleared = await engine.setSignal('s14', { errorText: null })
    expect(cleared.errorText).toBeUndefined()
  })

  it('goes back to the extracted keywords on reset', async () => {
    const { engine, client, store } = makeEngine({})
    await engine.refresh('s15')
    const extractedQueries = client.queries.slice()

    await engine.setSignal('s15', { keywords: ['onlymanual'] })
    const state = await engine.setSignal('s15', { reset: true })
    expect(state.keywordsManual).toBeUndefined()
    expect(state.keywords).not.toEqual(['onlymanual'])
    expect((await store.signals.read()).sessions.s15).toBeUndefined()

    const afterReset = client.queries.slice()
    expect(afterReset.length).toBeGreaterThan(extractedQueries.length)
    expect(afterReset.at(-1)).not.toContain('onlymanual')
  })

  it('caps hand-added keywords at five', async () => {
    const { engine } = makeEngine({})
    const state = await engine.setSignal('s16', { keywords: ['a', 'b', 'c', 'd', 'e', 'f'] })
    expect(state.keywords).toHaveLength(5)
    expect(state.keywords).toEqual(['a', 'b', 'c', 'd', 'e'])
  })
})

describe('network boundaries and cached feedback', () => {
  it('filters internal names and raw errors before searching', async () => {
    const input = [{ ...events[0], data: { message: { content: [{ type: 'text', text: '内部项目 OrionBilling 使用 Redis 缓存' }] } } }]
    const { engine, client } = makeEngine({ events: input })
    await engine.refresh('private')
    await engine.setSignal('private', { errorText: "ModuleNotFoundError: No module named 'OrionBilling'" })
    expect(client.queries.join(' ')).toMatch(/redis/i)
    expect(client.queries.join(' ')).not.toMatch(/OrionBilling/i)
  })

  it('requires an exact current preview even on forced refresh', async () => {
    const { engine, client } = makeEngine({ settings: settings({ manualSearch: true }) })
    const preview = await engine.refreshNow('manual')
    const edited = await engine.setSignal('manual', { keywords: ['redis'] })
    await engine.refreshNow('manual', preview.queries)
    expect(client.queries).toEqual([])
    await engine.refreshNow('manual', edited.queries)
    expect(client.queries).toEqual(edited.queries)
    expect(client.queries.length).toBeGreaterThan(0)
  })

  it('applies dismissals across sessions, restart and offline cache', async () => {
    const dir = freshDir()
    const { engine } = makeEngine({ dir })
    await engine.refresh('first')
    await engine.dismiss('A/ONE')
    expect((await engine.refresh('second')).cards.map(c => c.fullName)).toEqual(['b/two'])
    const offline = makeEngine({ dir, settings: settings({ allowNetwork: false }) })
    expect((await offline.engine.refresh('third')).cards.map(c => c.fullName)).toEqual(['b/two'])
    await offline.engine.dismiss('b/two')
    expect((await offline.engine.refresh('fourth')).status).toBe('empty')
  })
})

it('keeps the full result on all-304 and mixed revalidation', async () => {
  const { store } = makeEngine({})
  let round = 0
  const client = new GithubClient({
    minIntervalMs: 0,
    fetchImpl: async url => {
      const first = new URL(String(url)).searchParams.get('q')!.startsWith('redis')
      if (round === 1 || (round === 2 && first)) return new Response(null, { status: 304 })
      const name = first ? 'a/one' : round ? 'c/three' : 'b/two'
      return new Response(JSON.stringify({ items: [repo(name)] }), { headers: { etag: name } })
    },
  })
  const engine = new RadarEngine({ client, store, getEvents: () => [], settings: () => settings(), now: () => NOW })
  const names = (state: Awaited<ReturnType<typeof engine.refresh>>) => state.cards.map(c => c.fullName).sort()
  expect(names(await engine.setSignal('s', { keywords: ['redis', 'python'] }))).toEqual(['a/one', 'b/two'])
  round++
  expect(names(await engine.refreshNow('s'))).toEqual(['a/one', 'b/two'])
  round++
  expect(names(await engine.refreshNow('s'))).toEqual(['a/one', 'c/three'])
})

it('does not execute automatic or relaxed searches during a rate-limit window', async () => {
  const { engine, client, timers, current } = makeEngine({
    respond: () => ({ kind: 'rateLimited', retryAfterMs: 30000, message: 'wait' }),
  })
  await engine.refresh('s')
  await engine.get('s')
  await engine.refreshNow('s')
  await engine.refreshNow('other')
  expect(client.queries.length).toBe(1)
  expect(timers.length).toBe(1)
  current.allowNetwork = false
  engine.invalidate()
  timers[0]()
  await engine.refreshNow('s')
  expect(client.queries.length).toBe(1)
})

it('never sends unknown auto terms and requires confirmation for a custom term', async () => {
  const { engine, client } = makeEngine({})
  const state = await engine.setSignal('s', {
    keywords: ['OrionBilling', 'local@example.net', '/home/private/file', 'https://example.net'],
    errorText: 'Error: internal text only',
  })
  expect(state.requiresConfirmation).toBe(true)
  expect(state.queries).toHaveLength(1)
  expect(state.queries![0]).toContain('OrionBilling')
  expect(client.queries).toEqual([])
  await engine.refreshNow('s', state.queries)
  expect(client.queries).toEqual(state.queries)
})

it('applies late summaries only to the matching batch, preserving hidden and unrelated cards', async () => {
  let finish!: Parameters<L2Runner['run']>[2]
  const { engine, store } = makeEngine({ l2: { run: async (_, __, onBatch) => { finish = onBatch } } })
  await engine.refresh('s')
  await store.cache.update(file => {
    const first = Object.values(file.entries)[0]
    file.entries.other = { ...structuredClone(first), queryHash: 'other', cards: [...first.cards, { ...first.cards[0], fullName: 'c/three' }] }
    return file
  })
  await engine.dismiss('b/two')
  finish([{ fullName: 'a/one', zh: '更新摘要' }])
  const file = await store.cache.read()
  expect(file.entries.other.cards).toHaveLength(3)
  expect(file.entries.other.cards[0].zh).not.toBe('更新摘要')
  const cards = (await engine.refresh('other-session')).cards
  expect(cards.map(c => c.fullName)).toEqual(['a/one'])
  expect(cards[0].zh).toBe('更新摘要')
})

it('serializes concurrent updates, including overlapping cache pruning', async () => {
  const { engine, store } = makeEngine({})
  await Promise.all([engine.recordClick('a/one'), engine.recordClick('a/one'), engine.dismiss('b/two')])
  await Promise.all([engine.setSignal('s1', { keywords: ['redis'] }), engine.setSignal('s2', { keywords: ['python'] })])
  const feedback = await store.feedback.read()
  expect(feedback.clicked['a/one']).toBe(2)
  expect(feedback.dismissed['b/two']).toBe(NOW)
  expect(Object.keys((await store.cache.read()).entries)).toHaveLength(2)
  expect(Object.keys((await store.signals.read()).sessions)).toHaveLength(2)
})

it('reports a failed disk write and continues to honor dismissals in memory', async () => {
  const dir = freshDir()
  writeFileSync(join(dir, 'plugin-data'), 'simulate unavailable directory')
  const { engine } = makeEngine({ dir })
  await engine.refresh('s')
  const result = await engine.dismiss('a/one', 's')
  expect(result?.persistenceWarning).toBe(true)
  expect((await engine.refresh('other')).cards.map(c => c.fullName)).toEqual(['b/two'])
})

it('does not replace a dismissed card or apply an AI response after going offline', async () => {
  let finish!: Parameters<L2Runner['run']>[2]
  let signal!: AbortSignal
  const { engine, current } = makeEngine({
    l2: { run: async (_, __, onBatch, cancel) => { finish = onBatch; signal = cancel } },
  })
  await engine.refresh('s')
  await engine.dismiss('b/two', 's')
  current.allowNetwork = false
  engine.invalidate()
  expect(signal.aborted).toBe(true)
  finish([{ fullName: 'a/one', zh: '迟到的摘要' }])
  const result = await engine.refresh('s')
  expect(result.cards.map(c => c.fullName)).toEqual(['a/one'])
  expect(result.cards[0].zhSource).toBe('template')
})

it('keeps the requesting session when dismissing a shared card', async () => {
  const { engine } = makeEngine({})
  await engine.setSignal('a', { keywords: ['redis'] })
  await engine.setSignal('b', { keywords: ['python'] })
  const result = await engine.dismiss('a/one', 'a')
  expect(result?.keywords).toEqual(['redis'])
  expect((await engine.get('b')).cards.map(c => c.fullName)).toEqual(['b/two'])
})

it('counts an unexpected 304 retry against the same search budget', async () => {
  const { store } = makeEngine({})
  let calls = 0
  const client = new GithubClient({
    minIntervalMs: 0,
    fetchImpl: async () => {
      calls++
      return calls === 1 ? new Response(null, { status: 304 }) : new Response('{"items":[]}')
    },
  })
  const engine = new RadarEngine({ client, store, getEvents: () => [], settings: () => settings(), now: () => NOW })
  await engine.setSignal('budget', { keywords: ['redis', 'python', 'react'] })
  expect(calls).toBe(3)
})
