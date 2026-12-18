import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { apply } from '../src/host/index.js'
import { pluginDataDir } from '../src/host/store.js'

let home: string
let dispose: () => void
const network = vi.fn()
const model = vi.fn()
const sessionId = 'local-only-id'
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'radar-host-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubGlobal('fetch', network.mockReset().mockResolvedValue(new Response(JSON.stringify({ items: [] }))))
  model.mockReset()
})
afterEach(async () => {
  dispose?.()
  await delay(20)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

function mount(config = {}) {
  const routes = new Map()
  apply({
    webServer: { register: ({ path, handler }) => routes.set(path, handler) },
    effect: callback => { dispose = callback() as () => void },
    llm: { stream: model },
    sessions: {
      list: () => [{ id: sessionId }],
      get: () => ({ snapshotEvents: () => [{ type: 'user/message', data: { message: '内部项目 OrionBilling 使用 Redis' } }] }),
    },
  }, config)
  return (path: string, body?: object): Promise<any> => new Promise(resolve => {
    const req = {
      url: '/radar/' + path,
      method: body ? 'POST' : 'GET',
      async *[Symbol.asyncIterator]() { yield JSON.stringify(body) },
    }
    const res = {
      statusCode: 200,
      end(payload: Buffer) { resolve({ status: res.statusCode, ...JSON.parse(payload.toString()) }) },
    }
    routes.get(req.url.split('?')[0])(req, res)
  })
}

it('mounts without prewarming and searches only the confirmed preview', async () => {
  const call = mount()
  expect((await call('settings')).manualSearch).toBe(true)
  expect((await call('state')).status).toBe(400)
  const state = await call('state?sessionId=' + sessionId)
  expect(state.queries).toHaveLength(1)
  expect(state.queries[0]).toMatch(/redis/i)
  await call('refresh', { sessionId, force: true })
  await delay(30)
  expect(network).not.toHaveBeenCalled()
  expect(model).not.toHaveBeenCalled()
  await call('refresh', { sessionId, force: true, approved: state.queries })
  expect(network).toHaveBeenCalledTimes(1)
  expect(new URL(network.mock.calls[0][0]).searchParams.get('q')).toBe(state.queries[0])
  await call('client-error', { message: 'OrionBilling', stack: sessionId })
  for (const file of ['requests.jsonl', 'client-errors.jsonl']) {
    expect(readFileSync(join(pluginDataDir(), file), 'utf8')).not.toMatch(/OrionBilling|local-only-id/)
  }
})

it('blocks searches, token checks and model calls offline, including after edits', async () => {
  const call = mount({ allowNetwork: false, manualSearch: false })
  await call('state?sessionId=' + sessionId)
  await call('keywords', { sessionId, keywords: ['redis'] })
  await call('refresh', { sessionId, force: true })
  expect((await call('token-check', {})).ok).toBe(false)
  expect(network).not.toHaveBeenCalled()
  expect(model).not.toHaveBeenCalled()
})

it('cancels active requests on settings changes and rejects late results', async () => {
  const call = mount({ manualSearch: false })
  let release!: (r: Response) => void
  network.mockImplementation(() => new Promise<Response>(resolve => { release = resolve }))
  await delay(30)
  expect(network).not.toHaveBeenCalled()
  const pending = call('state?sessionId=' + sessionId)
  await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(1))
  await call('settings', { allowNetwork: false })
  expect(network.mock.calls[0][1].signal.aborted).toBe(true)
  release(new Response(JSON.stringify({ items: [{ full_name: 'a/late', stargazers_count: 200 }] })))
  expect((await pending).cards).toEqual([])
  expect((await call('state?sessionId=' + sessionId)).status).toBe('offline')
  expect(model).not.toHaveBeenCalled()
})

it('requires confirmation to clear local data and retains settings', async () => {
  const call = mount({ allowNetwork: false })
  await call('keywords', { sessionId, keywords: ['python'] })
  await call('dismiss', { sessionId, fullName: 'a/one' })
  expect((await call('clear-data', {})).status).toBe(400)
  expect((await call('state?sessionId=' + sessionId)).keywords).toEqual(['python'])
  expect((await call('clear-data', { confirm: true })).ok).toBe(true)
  expect((await call('state?sessionId=' + sessionId)).keywordsManual).toBeUndefined()
  expect((await call('settings')).allowNetwork).toBe(false)
  for (const file of ['feedback.json', 'signals.json', 'cache.json', 'summaries.json']) {
    expect(readFileSync(join(pluginDataDir(), file), 'utf8')).not.toMatch(/python|a\/one|local-only-id/)
  }
})

it('rejects stale previews after a settings update even when the search string is unchanged', async () => {
  const call = mount()
  const prior = await call('state?sessionId=' + sessionId)
  await call('settings', { enableAiSummary: false })
  const result = await call('refresh', { sessionId, force: true, approved: prior.queries })
  expect(result.requiresConfirmation).toBe(true)
  expect(network).not.toHaveBeenCalled()
})
