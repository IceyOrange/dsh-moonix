import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { BrowserOAuth } from './browser-oauth.js'
const O = 'https://api.moonix.cn'
function setup({ badMetadata = false, badToken = false, stored } = {}) {
  const calls = [], saved = [], opened = []
  let record = stored, connectedAt = 0, mutating = false
  const ctx = { credentials: {
    readRecord: async () => record,
    modifyRecord: async (_k, fn) => {
      assert.equal(mutating, false, 'provider writers must not be nested')
      mutating = true
      try { const next = await fn(record); if (next !== undefined) record = next; saved.push(record); return record }
      finally { mutating = false }
    },
    deleteRecord: async () => { record = undefined },
    unset: async key => { saved.push({ key, removed: true }) },
    set: async (key, value) => { assert.equal(mutating, false, 'set inside modifyRecord deadlocks the real host'); saved.push({ key, value }) },
  }, mcpManager: { restart: async () => { connectedAt = Date.now() + 1 }, list: () => [{ name: 'moonix', status: { state: 'connected', toolCount: 6, connectedAt } }] } }
  const request = async (url, options) => {
    calls.push({ url, options })
    let value
    if (url.includes('oauth-protected-resource')) value = { resource: O + '/mcp', authorization_servers: [O] }
    else if (url.includes('oauth-authorization-server')) value = { issuer: badMetadata ? 'https://wrong.invalid' : O,
      authorization_endpoint: O + '/oauth/authorize', token_endpoint: O + '/oauth/token', registration_endpoint: O + '/oauth/register', code_challenge_methods_supported: ['S256'], scopes_supported: ['mcp'] }
    else if (url.endsWith('/register')) value = { client_id: 'registered-test-client', token_endpoint_auth_method: 'none' }
    else value = { access_token: 'secret-access', refresh_token: 'secret-refresh', token_type: badToken ? 'unknown' : 'Bearer', expires_in: 3600, scope: 'mcp' }
    return { ok: true, json: async () => value }
  }
  const auth = new BrowserOAuth(ctx, { request, open: async url => { opened.push(url); return false } })
  return { auth, ctx, calls, saved, opened }
}
function response() { return { status: 0, text: '', writeHead(n) { this.status = n }, end(s) { this.text = s } } }
async function callback(auth, state) {
  const a = auth.attempt, res = response()
  await auth.callback(a, { method: 'GET', headers: { host: new URL(a.redirect).host }, url: `/moonix/oauth/callback?state=${encodeURIComponent(state)}&code=test-code` }, res)
  return res
}
test('PKCE, real authorization URL fallback, callback storage and tool discovery', async () => {
  const h = setup()
  try {
    const status = await h.auth.start(), url = new URL(status.authorizationUrl)
    assert.equal(status.browserOpened, false)
    assert.equal(url.origin, O)
    assert.equal(url.searchParams.get('scope'), 'mcp')
    assert.equal(url.searchParams.get('resource'), O + '/mcp')
    assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(h.auth.attempt.verifier).digest('base64url'))
    assert.equal((await h.auth.start()).authorizationUrl, status.authorizationUrl)
    assert.equal(h.opened.length, 1)
    assert.equal(status.verified, false)
    const res = await callback(h.auth, h.auth.attempt.state)
    assert.equal(res.status, 200)
    assert.equal(h.auth.status().verified, true)
    assert.match(h.auth.status().capabilities, /只读/)
    assert.doesNotMatch(JSON.stringify(h.auth.status()) + res.text, /secret-access|secret-refresh|test-code/)
    assert.ok(h.saved.some(x => x.key === 'MOONIX_TOKEN' && x.value === 'secret-access'))
    assert.ok(h.calls.every(c => c.options.redirect === 'error'))
    const exchange = h.calls.find(c => c.url.endsWith('/token'))
    assert.equal(new URLSearchParams(exchange.options.body).get('grant_type'), 'authorization_code')
  } finally { h.auth.dispose() }
})
test('state mismatch cannot store a grant', async () => {
  const h = setup()
  try { await h.auth.start(); const res = await callback(h.auth, 'wrong'); assert.equal(res.status, 400); assert.equal(h.saved.length, 0); assert.equal(h.auth.status().verified, false) } finally { h.auth.dispose() }
})
test('unexpected discovery refuses registration and browser launch', async () => {
  const h = setup({ badMetadata: true })
  try { const s = await h.auth.start(); assert.equal(s.state, 'authorization-failed'); assert.equal(h.opened.length, 0); assert.ok(!h.calls.some(c => c.url.endsWith('/register'))) } finally { h.auth.dispose() }
})
test('invalid tokens never report successful OAuth', async () => {
  const h = setup({ badToken: true })
  try { await h.auth.start(); const res = await callback(h.auth, h.auth.attempt.state); assert.equal(res.status, 400); assert.equal(h.saved.length, 0); assert.equal(h.auth.status().verified, false) } finally { h.auth.dispose() }
})
test('saved OAuth grant resumes without launching a browser', async () => {
  const h = setup({ stored: { kind: 'grant', payload: { issuer: O, resource: O + '/mcp', accessToken: 'stored-secret', clientId: 'client', expiresAt: Date.now() + 3600000 } } })
  try { const status = await h.auth.initialize(); assert.equal(status.verified, true); assert.equal(h.opened.length, 0) } finally { h.auth.dispose() }
})
test('expired saved grant refreshes without another browser sign-in', async () => {
  const h = setup({ stored: { kind: 'grant', payload: { issuer: O, resource: O + '/mcp', accessToken: 'expired-secret', refreshToken: 'saved-refresh', clientId: 'client', expiresAt: Date.now() - 1 } } })
  try { await h.auth.initialize(); assert.equal(h.auth.status().verified, true); assert.equal(h.opened.length, 0); assert.equal(new URLSearchParams(h.calls.find(c => c.url.endsWith('/token')).options.body).get('grant_type'), 'refresh_token') } finally { h.auth.dispose() }
})
test('a stored grant alone cannot claim connection or tool discovery success', async () => {
  const h = setup({ stored: { kind: 'grant', payload: { issuer: O, resource: O + '/mcp', accessToken: 'stored-secret', expiresAt: Date.now() + 3600000 } } })
  h.ctx.mcpManager.list = () => [{ name: 'moonix', status: { state: 'connecting' } }]
  try { const status = await h.auth.initialize(); assert.equal(status.verified, false); assert.equal(status.capabilities, undefined) } finally { h.auth.dispose() }
})
test('old connected tools cannot verify a newly stored grant', async () => {
  const h = setup({ stored: { kind: 'grant', payload: { issuer: O, resource: O + '/mcp', accessToken: 'stored-secret', expiresAt: Date.now() + 3600000 } } })
  h.ctx.mcpManager.list = () => [{ name: 'moonix', status: { state: 'connected', toolCount: 6, connectedAt: 1 } }]
  try { assert.equal((await h.auth.initialize()).verified, false) } finally { h.auth.dispose() }
})

const storedGrant = (expiresAt = Date.now() + 3600000) => ({ kind: 'grant', payload: {
  issuer: O, resource: O + '/mcp', accessToken: 'stored-secret', refreshToken: 'stored-refresh', clientId: 'client', expiresAt,
} })
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

test('first load claims onboarding before opening and subsequent owners stay silent', async () => {
  const h = setup()
  let other
  try {
    assert.equal((await h.auth.initialize()).state, 'waiting-browser')
    const record = await h.ctx.credentials.readRecord()
    assert.equal(record.payload.onboarding.state, 'attempted')
    assert.doesNotMatch(JSON.stringify(record), /accessToken|refreshToken/)
    const count = h.calls.length
    h.auth.status()
    await h.auth.initialize()
    h.auth.dispose()
    other = new BrowserOAuth(h.ctx, { request: h.auth.request, open: h.auth.open })
    assert.equal((await other.initialize()).state, 'disconnected')
    assert.equal(h.calls.length, count)
    assert.equal(h.opened.length, 1)
  } finally { h.auth.dispose(); other?.dispose() }
})

test('parallel refreshes in two instances rotate only once under the provider lock', async () => {
  const h = setup({ stored: storedGrant(Date.now() - 1) })
  const original = h.ctx.credentials.modifyRecord
  let lock = Promise.resolve()
  h.ctx.credentials.modifyRecord = (...args) => {
    const result = lock.then(() => original(...args)); lock = result.catch(() => {}); return result
  }
  const other = new BrowserOAuth(h.ctx, { request: h.auth.request, open: h.auth.open })
  try {
    await Promise.all([h.auth.initialize(), other.initialize(), h.auth.activate(), h.auth.activate()])
    assert.equal(h.calls.filter(c => c.url.endsWith('/token')).length, 1)
    assert.equal(other.status().verified, true)
  } finally { h.auth.dispose(); other.dispose() }
})

test('temporary refresh failure keeps grant and retries automatically after network recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = setup({ stored: storedGrant(Date.now() - 1) })
  const request = h.auth.request
  let offline = true
  h.auth.request = (...args) => { if (offline) throw new Error('network secret-access'); return request(...args) }
  try {
    assert.equal((await h.auth.initialize()).state, 'network-error')
    assert.ok(await h.ctx.credentials.readRecord())
    assert.equal(h.opened.length, 0)
    offline = false
    t.mock.timers.tick(1000)
    await h.auth.refreshing
    assert.equal(h.auth.status().verified, true)
  } finally { h.auth.dispose() }
})

for (const [status, code, expected] of [[400, 'invalid_grant', 'authorization-required'], [401, undefined, 'authorization-required'], [403, 'insufficient_scope', 'scope-error'], [503, undefined, 'network-error']]) {
  test(`refresh HTTP ${status}/${code} returns safe ${expected} state without browser launch`, async () => {
    const h = setup({ stored: storedGrant(Date.now() - 1) })
    h.auth.request = async () => ({ ok: false, status, json: async () => ({ error: code, error_description: 'Bearer secret-access https://example.invalid/?code=private' }) })
    try {
      const result = await h.auth.initialize()
      assert.equal(result.state, expected)
      assert.doesNotMatch(JSON.stringify(result), /secret-access|private|example.invalid/)
      assert.equal(h.opened.length, 0)
      assert.equal(!!h.auth.refreshTimer, expected === 'network-error')
    } finally { h.auth.dispose() }
  })
}

test('disconnect clears both credentials and cannot resurrect a pending refresh', async () => {
  const h = setup({ stored: storedGrant(Date.now() - 1) }), entered = deferred(), release = deferred()
  const request = h.auth.request
  h.auth.request = async (...args) => { entered.resolve(); await release.promise; return request(...args) }
  try {
    const init = h.auth.initialize()
    await entered.promise
    const signout = h.auth.disconnect()
    release.resolve()
    await Promise.all([init, signout])
    assert.equal((await h.ctx.credentials.readRecord()).payload.onboarding.state, 'signed-out')
    assert.equal(h.auth.status().state, 'disconnected')
    assert.equal(h.auth.grant, undefined)
    assert.ok(h.saved.some(v => v?.removed && v.key === 'MOONIX_TOKEN'))
    assert.ok(!h.saved.some(v => v?.value === 'secret-access'))
  } finally { h.auth.dispose() }
})

test('disconnect cancels callback and switching starts a new authorization', async () => {
  const h = setup()
  try {
    await h.auth.start()
    const old = h.auth.attempt
    await h.auth.disconnect()
    const res = response()
    await h.auth.callback(old, { method: 'GET', headers: { host: new URL(old.redirect).host }, url: '/moonix/oauth/callback?code=old&state=old' }, res)
    assert.equal(res.status, 400)
    assert.equal(h.auth.status().state, 'disconnected')
    assert.equal((await h.auth.switchAccount()).state, 'waiting-browser')
    assert.notEqual(h.auth.attempt, old)
    assert.equal(h.opened.length, 2)
  } finally { h.auth.dispose() }
})

test('disconnect reports credential erasure failure and switch does not launch authorization', async () => {
  const h = setup({ stored: storedGrant() })
  h.ctx.credentials.modifyRecord = async () => { throw new Error('private storage path') }
  try {
    assert.equal((await h.auth.switchAccount()).state, 'signout-failed')
    assert.equal(h.opened.length, 0)
    assert.doesNotMatch(JSON.stringify(h.auth.status()), /private/)
  } finally { h.auth.dispose() }
})

test('MCP diagnostics select fixed messages and never expose raw errors', async () => {
  const h = setup({ stored: storedGrant() })
  try {
    await h.auth.initialize()
    for (const [lastError, expected] of [['HTTP 401 Bearer stored-secret', 'authorization-required'], ['403 secret-refresh', 'scope-error'], ['ENOTFOUND https://private/?token=secret-access', 'network-error']]) {
      h.ctx.mcpManager.list = () => [{ name: 'moonix', status: { state: 'error', lastError } }]
      const result = h.auth.status()
      assert.equal(result.state, expected)
      assert.equal(result.verified, false)
      assert.doesNotMatch(JSON.stringify(result), /stored-secret|secret-refresh|secret-access|private/)
    }
    h.ctx.mcpManager.list = () => [{ name: 'moonix', status: { state: 'connected', toolCount: 0 } }]
    assert.match(h.auth.status().failureReason, /no tools/)
  } finally { h.auth.dispose() }
})

test('MCP restart failure after authorization preserves a valid grant for reconnect', async () => {
  const h = setup()
  h.ctx.mcpManager.restart = async () => { throw new Error('ECONNRESET secret-access') }
  try {
    await h.auth.start()
    assert.equal((await callback(h.auth, h.auth.attempt.state)).status, 200)
    assert.equal(h.auth.status().state, 'network-error')
    assert.ok(await h.ctx.credentials.readRecord())
    h.ctx.mcpManager.restart = async () => {}
    await h.auth.start()
    assert.equal(h.opened.length, 1)
    assert.equal(h.auth.state, 'authorized-unverified')
  } finally { h.auth.dispose() }
})

test('legacy reference publication reconciles a concurrent cross-instance signout', async () => {
  const h = setup({ stored: storedGrant() })
  const set = h.ctx.credentials.set
  h.ctx.credentials.set = async (...args) => { await h.ctx.credentials.deleteRecord(); await set(...args) }
  try {
    assert.equal((await h.auth.initialize()).state, 'authorization-required')
    assert.equal(h.auth.grant, undefined)
    assert.ok(h.saved.at(-1).removed)
  } finally { h.auth.dispose() }
})

test('dispose during a refresh prevents token publication and timer reactivation', async () => {
  const h = setup({ stored: storedGrant(Date.now() - 1) }), entered = deferred(), release = deferred()
  const request = h.auth.request
  h.auth.request = async (...args) => { entered.resolve(); await release.promise; return request(...args) }
  const init = h.auth.initialize()
  await entered.promise
  h.auth.dispose()
  release.resolve()
  await init
  assert.ok(!h.saved.some(v => v?.key === 'MOONIX_TOKEN'))
  assert.ok(await h.ctx.credentials.readRecord())
  assert.equal(h.auth.refreshTimer, undefined)
})

test('signout during discovery suppresses late registration and browser opening', async () => {
  const h = setup(), entered = deferred(), release = deferred()
  const request = h.auth.request
  h.auth.request = async (...args) => { entered.resolve(); await release.promise; return request(...args) }
  try {
    const start = h.auth.start()
    await entered.promise
    const signout = h.auth.disconnect()
    release.resolve()
    await Promise.all([start, signout])
    assert.equal(h.auth.status().state, 'disconnected')
    assert.equal(h.opened.length, 0)
    assert.ok(!h.calls.some(c => c.url.endsWith('/register')))
  } finally { h.auth.dispose() }
})

test('signout during callback token exchange cannot save the old account', async () => {
  const h = setup(), entered = deferred(), release = deferred()
  try {
    await h.auth.start()
    const request = h.auth.request
    h.auth.request = async (...args) => { entered.resolve(); await release.promise; return request(...args) }
    const response = callback(h.auth, h.auth.attempt.state)
    await entered.promise
    await h.auth.disconnect()
    release.resolve()
    assert.equal((await response).status, 400)
    assert.equal((await h.ctx.credentials.readRecord()).payload.onboarding.state, 'signed-out')
    assert.equal(h.auth.status().state, 'disconnected')
  } finally { release.resolve(); h.auth.dispose() }
})

test('cancelling onboarding stays silent after restart and permits a conversation retry', async () => {
  const h = setup()
  let other
  try {
    await h.auth.initialize()
    const a = h.auth.attempt, res = response()
    await h.auth.callback(a, { method: 'GET', headers: { host: new URL(a.redirect).host }, url: `/moonix/oauth/callback?state=${a.state}&error=access_denied` }, res)
    assert.equal(h.auth.status().state, 'authorization-cancelled')
    h.auth.dispose()
    other = new BrowserOAuth(h.ctx, { request: h.auth.request, open: h.auth.open })
    await other.initialize()
    assert.equal(h.opened.length, 1)
    assert.equal((await other.start()).state, 'waiting-browser')
    assert.equal(h.opened.length, 2)
    assert.equal((await callback(other, other.attempt.state)).status, 200)
    assert.equal(other.status().verified, true)
  } finally { h.auth.dispose(); other?.dispose() }
})

test('concurrent first loads claim one automatic browser attempt', async () => {
  const h = setup()
  const modify = h.ctx.credentials.modifyRecord
  let lock = Promise.resolve()
  h.ctx.credentials.modifyRecord = (...args) => {
    const result = lock.then(() => modify(...args)); lock = result.catch(() => {}); return result
  }
  const other = new BrowserOAuth(h.ctx, { request: h.auth.request, open: h.auth.open })
  try {
    await Promise.all([h.auth.initialize(), other.initialize()])
    assert.equal(h.opened.length, 1)
    assert.equal(h.calls.filter(c => c.url.endsWith('/register')).length, 1)
  } finally { h.auth.dispose(); other.dispose() }
})

test('signout persists across owners, while an explicit account switch still works', async () => {
  const h = setup({ stored: storedGrant() })
  let other
  try {
    await h.auth.initialize()
    await h.auth.disconnect()
    const record = await h.ctx.credentials.readRecord()
    assert.equal(record.payload.onboarding.state, 'signed-out')
    assert.doesNotMatch(JSON.stringify(record), /stored-secret|stored-refresh|accessToken|refreshToken/)
    other = new BrowserOAuth(h.ctx, { request: h.auth.request, open: h.auth.open })
    await other.initialize()
    assert.equal(other.status().signedOut, true)
    assert.equal(h.opened.length, 0)
    assert.equal((await other.switchAccount()).state, 'waiting-browser')
    assert.equal(h.opened.length, 1)
  } finally { h.auth.dispose(); other?.dispose() }
})

test('credential claim failure cannot open a browser or overwrite unknown records', async () => {
  const h = setup(), other = setup({ stored: { kind: 'grant', payload: { future: true } } })
  h.ctx.credentials.modifyRecord = async () => { throw new Error('private path') }
  try {
    assert.equal((await h.auth.initialize()).state, 'network-error')
    assert.doesNotMatch(JSON.stringify(h.auth.status()), /private path/)
    await other.auth.initialize()
    assert.equal(h.opened.length + other.opened.length, 0)
    assert.equal(h.calls.length + other.calls.length, 0)
    assert.deepEqual((await other.ctx.credentials.readRecord()).payload, { future: true })
  } finally { h.auth.dispose(); other.auth.dispose() }
})

test('cross-instance signout during automatic discovery suppresses registration and opening', async () => {
  const h = setup(), entered = deferred(), release = deferred()
  const request = h.auth.request
  h.auth.request = async (...args) => { entered.resolve(); await release.promise; return request(...args) }
  const other = new BrowserOAuth(h.ctx)
  try {
    const init = h.auth.initialize()
    await entered.promise
    await other.disconnect()
    release.resolve()
    await init
    assert.equal(h.opened.length, 0)
    assert.ok(!h.calls.some(c => c.url.endsWith('/register')))
    assert.equal((await h.ctx.credentials.readRecord()).payload.onboarding.state, 'signed-out')
  } finally { release.resolve(); h.auth.dispose(); other.dispose() }
})

test('cross-instance signout during automatic exchange cannot resurrect a grant', async () => {
  const h = setup(), entered = deferred(), release = deferred(), other = new BrowserOAuth(h.ctx)
  try {
    await h.auth.initialize()
    const request = h.auth.request
    h.auth.request = async (...args) => { entered.resolve(); await release.promise; return request(...args) }
    const result = callback(h.auth, h.auth.attempt.state)
    await entered.promise
    await other.disconnect()
    release.resolve()
    assert.equal((await result).status, 400)
    assert.equal((await h.ctx.credentials.readRecord()).payload.onboarding.state, 'signed-out')
    assert.equal(h.auth.grant, undefined)
  } finally { release.resolve(); h.auth.dispose(); other.dispose() }
})

test('expired onboarding and browser failure never automatically retry after reload', async () => {
  const h = setup()
  let other
  h.auth.lifetimeMs = 5
  try {
    await h.auth.initialize()
    assert.equal(h.auth.status().browserOpened, false)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(h.auth.status().state, 'authorization-expired')
    other = new BrowserOAuth(h.ctx, { request: h.auth.request, open: h.auth.open })
    await other.initialize()
    assert.equal(h.opened.length, 1)
    assert.equal((await other.start()).state, 'waiting-browser')
  } finally { h.auth.dispose(); other?.dispose() }
})

test('disposal during automatic discovery cannot access an inactive host or open a browser', async () => {
  const h = setup(), entered = deferred(), release = deferred()
  h.auth.discover = async () => { entered.resolve(); await release.promise }
  try {
    const init = h.auth.initialize()
    await entered.promise
    h.auth.dispose()
    h.ctx.mcpManager.list = () => { throw new Error('inactive context') }
    release.resolve()
    assert.equal((await init).state, 'disposed')
    assert.equal(h.opened.length, 0)
    assert.equal((await h.ctx.credentials.readRecord()).payload.onboarding.state, 'attempted')
  } finally { release.resolve(); h.auth.dispose() }
})
