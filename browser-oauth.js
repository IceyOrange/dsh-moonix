import { createServer } from 'node:http'
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'

const ORIGIN = 'https://api.moonix.cn'
const RESOURCE = `${ORIGIN}/mcp`
const KEY = 'moonix/oauth'
const REF = 'MOONIX_TOKEN'
// A grant-shaped, secret-free record is supported by every pinned credential provider.
const marker = (state, claim = nonce()) => ({ kind: 'grant', payload: { onboarding: { version: 1, state, claim } } })
const ownsClaim = (record, claim) => record?.payload?.onboarding?.claim === claim
const validGrant = record => record?.kind === 'grant' && record.payload?.issuer === ORIGIN
  && record.payload?.resource === RESOURCE && typeof record.payload.accessToken === 'string' && !!record.payload.accessToken
const due = grant => grant.expiresAt && grant.expiresAt <= Date.now() + 30000
const nonce = () => randomBytes(32).toString('base64url')

export class BrowserOAuth {
  constructor(ctx, { request = fetch, open = openBrowser, lifetimeMs = 600000 } = {}) {
    this.ctx = ctx; this.request = request; this.open = open; this.lifetimeMs = lifetimeMs
    this.state = 'disconnected'; this.disposed = false; this.generation = 0; this.retryCount = 0
    this.operations = Promise.resolve()
  }
  async json(url, options = {}) {
    const response = await this.request(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) })
    if (!response.ok) {
      // Keep only an allowlisted OAuth error code, never server descriptions or bodies.
      const body = await response.json().catch(() => ({}))
      const error = new Error('Moonix OAuth request failed')
      error.status = response.status
      error.oauthCode = ['invalid_grant', 'invalid_client', 'insufficient_scope'].includes(body?.error) ? body.error : undefined
      throw error
    }
    return response.json()
  }
  async discover() {
    const resource = await this.json(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)
    const metadata = await this.json(`${ORIGIN}/.well-known/oauth-authorization-server`)
    if (resource.resource !== RESOURCE || resource.authorization_servers?.length !== 1 || resource.authorization_servers[0] !== ORIGIN
      || metadata.issuer !== ORIGIN || metadata.authorization_endpoint !== `${ORIGIN}/oauth/authorize`
      || metadata.token_endpoint !== `${ORIGIN}/oauth/token` || metadata.registration_endpoint !== `${ORIGIN}/oauth/register`
      || !metadata.code_challenge_methods_supported?.includes('S256')
      || (metadata.scopes_supported && !metadata.scopes_supported.includes('mcp'))) {
      throw new Error('Moonix OAuth discovery differs from the expected domain, resource, scope or PKCE configuration; authorization stopped')
    }
  }
  enqueue(operation) {
    const result = this.operations.then(operation)
    this.operations = result.catch(() => {})
    return result
  }
  initialize() {
    // Repeated initialization in one owner must not cancel its pending onboarding.
    return this.initializing ||= this.restore()
  }
  async restore() {
    const generation = this.generation
    try {
      let record, claim
      // The provider re-reads disk under its cross-process lock. Claim before any
      // network/browser work: crashes, cancellation and reload never prompt again.
      await this.ctx.credentials.modifyRecord(KEY, async current => {
        this.checkGeneration(generation)
        record = current
        if (current !== undefined) return undefined
        claim = nonce()
        return marker('attempted', claim)
      })
      this.checkGeneration(generation)
      if (validGrant(record)) { this.grant = record.payload; await this.activate() }
      else if (claim) await this.start(claim)
      else this.signedOut = record?.payload?.onboarding?.state === 'signed-out'
    } catch (error) { if (!this.disposed) this.recover(error) }
    return this.status()
  }
  async checkOnboarding(claim, generation) {
    this.checkGeneration(generation)
    if (!claim) return
    await this.ctx.credentials.modifyRecord(KEY, async current => {
      this.checkGeneration(generation)
      if (!ownsClaim(current, claim)) {
        const error = new Error('Onboarding superseded'); error.cancelled = true; throw error
      }
      return undefined
    })
    this.checkGeneration(generation)
  }
  recover(error) {
    clearTimeout(this.refreshTimer)
    if (this.disposed || this.signingOut || error.cancelled) return
    if (error.oauthCode === 'insufficient_scope' || error.status === 403) this.state = 'scope-error'
    else if (['invalid_grant', 'invalid_client'].includes(error.oauthCode) || error.status === 401 || error.authorizationRequired) this.state = 'authorization-required'
    else {
      this.state = 'network-error'
      this.retryCount = Math.min(this.retryCount + 1, 7)
      this.refreshTimer = setTimeout(() => { void this.activate().catch(e => this.recover(e)) }, Math.min(60000, 1000 * 2 ** (this.retryCount - 1)))
      this.refreshTimer.unref?.()
    }
  }
  async start(onboardingClaim) {
    if (this.disposed) throw new Error('Moonix plugin is disposed')
    if (this.signingOut) await this.signingOut
    if (this.state === 'signout-failed') return this.status()
    if (this.grant && !['authorization-required', 'scope-error'].includes(this.status().state)) {
      try { await this.activate() } catch (error) { this.recover(error) }
      return this.status()
    }
    if (this.starting) return this.starting
    if (this.attempt) return this.status()
    this.signedOut = false
    clearTimeout(this.refreshTimer)
    const generation = this.generation
    this.starting = this.begin(generation, onboardingClaim).catch(() => {
      if (this.disposed || generation !== this.generation) return this.status()
      this.failureReason = this.state === 'discovering' ? 'OAuth metadata discovery or validation failed; authorization stopped.' : 'OAuth callback setup or client registration failed; retry the connection.'
      this.stopAttempt(); this.state = 'authorization-failed'
      return this.status()
    }).finally(() => { this.starting = undefined })
    return this.starting
  }
  async begin(generation, onboardingClaim) {
    await this.checkOnboarding(onboardingClaim, generation)
    this.state = 'discovering'
    await this.discover()
    if (this.disposed || generation !== this.generation) throw new Error('Disposed')
    await this.checkOnboarding(onboardingClaim, generation)
    const state = nonce(), verifier = nonce()
    const attempt = { state, verifier, generation, onboardingClaim, processing: false }
    const server = createServer((req, res) => { void this.callback(attempt, req, res).catch(() => { if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); res.end('Authorization callback failed. Return to DeepSeek and retry.') }) })
    attempt.server = server; this.attempt = attempt
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    attempt.redirect = `http://127.0.0.1:${server.address().port}/moonix/oauth/callback`
    this.state = 'registering'
    const client = await this.json(`${ORIGIN}/oauth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'moonix for DeepSeek Harness', redirect_uris: [attempt.redirect],
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: 'mcp' }),
    })
    if (client.redirect_uris && !client.redirect_uris.includes(attempt.redirect)) throw new Error('OAuth registration redirect binding mismatch')
    if (typeof client.client_id !== 'string' || !client.client_id || client.token_endpoint_auth_method && client.token_endpoint_auth_method !== 'none') throw new Error('Unsupported Moonix OAuth client registration')
    if (this.disposed || this.attempt !== attempt) throw new Error('Disposed')
    attempt.clientId = client.client_id
    const url = new URL(`${ORIGIN}/oauth/authorize`)
    url.search = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: attempt.redirect,
      scope: 'mcp', resource: RESOURCE, state, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url') }).toString()
    attempt.url = url.href
    attempt.timer = setTimeout(() => { if (this.attempt === attempt) { this.stopAttempt(); this.state = 'authorization-expired' } }, this.lifetimeMs)
    attempt.timer.unref?.()
    if (this.disposed) throw new Error('Disposed')
    await this.checkOnboarding(onboardingClaim, generation)
    this.state = 'waiting-browser'
    try { this.browserOpened = await this.open(attempt.url) } catch { this.browserOpened = false }
    return this.status()
  }
  async callback(attempt, req, res) {
    const answer = (status, text) => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'" }); res.end(text) }
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname !== '/moonix/oauth/callback' || req.method !== 'GET') return answer(404, 'Not found')
    const expected = new URL(attempt.redirect).host
    const supplied = url.searchParams.get('state') || ''
    if (req.headers.host !== expected || this.attempt !== attempt || attempt.processing
      || Buffer.byteLength(supplied) !== Buffer.byteLength(attempt.state)
      || !timingSafeEqual(Buffer.from(supplied), Buffer.from(attempt.state))) return answer(400, 'Invalid authorization state. Return to DeepSeek and retry.')
    if (url.searchParams.has('error')) { answer(400, 'Authorization was not completed. Return to DeepSeek to retry.'); this.stopAttempt(); this.state = 'authorization-cancelled'; return }
    const code = url.searchParams.get('code')
    if (!code) return answer(400, 'Missing authorization code')
    attempt.processing = true; this.state = 'exchanging'
    try {
      const tokens = await this.exchange({ grant_type: 'authorization_code', code, client_id: attempt.clientId,
        redirect_uri: attempt.redirect, code_verifier: attempt.verifier, resource: RESOURCE })
      if (this.disposed || this.attempt !== attempt) throw new Error('Authorization expired')
      await this.save(tokens, attempt.clientId, undefined, attempt.generation, attempt.onboardingClaim)
      if (this.attempt !== attempt) throw new Error('Authorization cancelled')
      answer(200, 'moonix 授权已保存。请返回 DeepSeek 验证连接并查看可用功能。 Authorization saved; return to DeepSeek to verify the connection.')
      this.stopAttempt()
    } catch {
      answer(400, 'Moonix authorization could not be completed. Return to DeepSeek and retry.')
      if (this.attempt === attempt) { this.stopAttempt(); this.state = 'authorization-failed' }
    }
  }
  async exchange(parameters) {
    const tokens = await this.json(`${ORIGIN}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(parameters).toString() })
    if (typeof tokens.access_token !== 'string' || !tokens.access_token || tokens.token_type?.toLowerCase() !== 'bearer'
      || (tokens.expires_in !== undefined && (!Number.isFinite(tokens.expires_in) || tokens.expires_in <= 60))
      || (tokens.scope && !tokens.scope.split(/\s+/).includes('mcp'))) throw new Error('Moonix returned an invalid grant')
    return tokens
  }
  makeGrant(tokens, clientId, previous) {
    return { issuer: ORIGIN, resource: RESOURCE, clientId, accessToken: tokens.access_token,
      scope: 'mcp',
      ...((tokens.refresh_token || previous?.refreshToken) ? { refreshToken: tokens.refresh_token || previous.refreshToken } : {}),
      ...(typeof tokens.expires_in === 'number' ? { expiresAt: Date.now() + tokens.expires_in * 1000 } : {}) }
  }
  checkGeneration(generation) {
    if (this.disposed || generation !== this.generation) {
      const error = new Error('Authorization cancelled'); error.cancelled = true; throw error
    }
  }
  save(tokens, clientId, previous, generation = this.generation, onboardingClaim) {
    return this.enqueue(async () => {
      this.checkGeneration(generation)
      const grant = this.makeGrant(tokens, clientId, previous)
      await this.ctx.credentials.modifyRecord(KEY, async current => {
        this.checkGeneration(generation)
        if (onboardingClaim && !ownsClaim(current, onboardingClaim)) {
          const error = new Error('Onboarding superseded'); error.cancelled = true; throw error
        }
        return { kind: 'grant', payload: grant }
      })
      this.checkGeneration(generation)
      this.grant = grant
      // A valid OAuth exchange remains successful if MCP is temporarily offline.
      try { await this.activateGrant(generation) } catch (error) { if (error.cancelled) throw error; this.recover(error) }
    })
  }
  activate() {
    if (this.refreshing) return this.refreshing
    const generation = this.generation
    this.refreshing = this.enqueue(() => this.activateGrant(generation)).finally(() => { this.refreshing = undefined })
    return this.refreshing
  }
  async activateGrant(generation) {
    this.checkGeneration(generation)
    clearTimeout(this.refreshTimer)
    // Read, decide and rotate under the provider lock (cross-process when supported).
    // Never refresh an in-memory token after another instance signs out or switches accounts.
    let grant
    await this.ctx.credentials.modifyRecord(KEY, async current => {
      this.checkGeneration(generation)
      if (!validGrant(current)) {
        this.grant = undefined
        const error = new Error('Authorization required'); error.authorizationRequired = true; throw error
      }
      grant = current.payload
      if (!due(grant)) return undefined
      if (!grant.refreshToken) {
        const error = new Error('Authorization expired'); error.authorizationRequired = true; throw error
      }
      const tokens = await this.exchange({ grant_type: 'refresh_token', refresh_token: grant.refreshToken,
        client_id: grant.clientId, resource: RESOURCE })
      this.checkGeneration(generation)
      grant = this.makeGrant(tokens, grant.clientId, grant)
      return { kind: 'grant', payload: grant }
    })
    this.checkGeneration(generation)
    // The legacy host uses ONE queue/lock for records and references. Never call
    // set/unset from inside modifyRecord: that would deadlock the credential provider.
    // Publish after releasing the lock, then reconcile with its authoritative record.
    for (let attempt = 0; ; ++attempt) {
      await this.ctx.credentials.set(REF, grant.accessToken)
      this.checkGeneration(generation)
      let latest
      await this.ctx.credentials.modifyRecord(KEY, async current => {
        this.checkGeneration(generation)
        if (validGrant(current)) latest = current.payload
        return undefined
      })
      this.checkGeneration(generation)
      if (!latest) {
        await this.ctx.credentials.unset(REF)
        this.grant = undefined
        const error = new Error('Authorization required'); error.authorizationRequired = true; throw error
      }
      if (latest.accessToken === grant.accessToken) { grant = latest; break }
      grant = latest
      if (attempt >= 2) throw new Error('Credential changed repeatedly; retry connection')
    }
    this.checkGeneration(generation)
    this.grant = grant
    this.activatedAt = Date.now()
    this.state = 'authorized-unverified'
    if (typeof this.ctx.mcpManager.restart === 'function') await this.ctx.mcpManager.restart('moonix')
    this.checkGeneration(generation)
    this.retryCount = 0
    this.failureReason = undefined
    if (grant.expiresAt) {
      this.refreshTimer = setTimeout(() => { void this.activate().catch(error => this.recover(error)) }, Math.max(1000, Math.min(2147483647, grant.expiresAt - Date.now() - 30000)))
      this.refreshTimer.unref?.()
    }
  }
  disconnect() {
    if (this.signingOut) return this.signingOut
    ++this.generation
    this.stopAttempt(); clearTimeout(this.refreshTimer)
    this.grant = undefined; this.signedOut = true; this.state = 'disconnected'; this.failureReason = undefined
    this.signingOut = this.enqueue(async () => {
      // Atomically erase all grant secrets and keep a durable signout tombstone.
      // Deleting first would let a concurrent startup mistake signout for first use.
      if (this.starting) await this.starting
      await this.ctx.credentials.modifyRecord(KEY, async () => marker('signed-out'))
      await this.ctx.credentials.unset(REF)
      if (typeof this.ctx.mcpManager.restart === 'function') {
        try { await this.ctx.mcpManager.restart('moonix') } catch { /* Missing credentials are expected. */ }
      }
      return this.status()
    }).catch(() => {
      this.state = 'signout-failed'
      return this.status()
    }).finally(() => { this.signingOut = undefined })
    return this.signingOut
  }
  async switchAccount() {
    const result = await this.disconnect()
    if (result.state !== 'disconnected') return result
    return this.start()
  }
  status() {
    if (this.disposed) return { state: 'disposed', authentication: 'OAuth', verified: false }
    const status = this.ctx.mcpManager.list().find(s => s.name === 'moonix')?.status
    const verified = this.grant && this.state === 'authorized-unverified' && status?.state === 'connected' && status.toolCount > 0 && status.connectedAt >= this.activatedAt
    const connectionIssue = this.grant && this.state === 'authorized-unverified' && !verified
      ? classifyConnection(status) : undefined
    return { state: verified ? 'connected' : connectionIssue?.state || this.state, authentication: 'OAuth', verified: !!verified,
      ...(this.signedOut ? { signedOut: true } : {}),
      ...(connectionIssue ? { failureReason: connectionIssue.message } : {}),
      ...(this.failureReason && this.state === 'authorization-failed' ? { failureReason: this.failureReason } : {}),
      ...(this.attempt?.url ? { authorizationUrl: this.attempt.url, browserOpened: !!this.browserOpened,
        instruction: '请在 api.moonix.cn 完成登录和授权；若未自动打开，请打开此链接。不要发送验证码或回调地址。' } : {}),
      ...(verified ? { capabilities: 'moonix 已连接。可以检索录音记录、阅读摘要和逐字原文、查看个人待办；只读访问。', toolCount: status.toolCount } : {}) }
  }
  stopAttempt() { const a = this.attempt; this.attempt = undefined; if (a) { clearTimeout(a.timer); a.server?.close(); a.server?.closeIdleConnections?.(); a.verifier = ''; a.state = '' } }
  dispose() { ++this.generation; this.disposed = true; this.stopAttempt(); clearTimeout(this.refreshTimer) }
}

export function openBrowser(url) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open'
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url]
  return new Promise(resolve => { const child = spawn(command, args, { stdio: 'ignore', shell: false }); child.once('error', () => resolve(false)); child.once('exit', code => resolve(code === 0)) })
}

// Interpret diagnostics only to select fixed messages; never return raw host errors.
function classifyConnection(status) {
  const text = [status?.state, status?.reason, status?.lastError].filter(v => typeof v === 'string').join(' ')
  if (/\b403\b|insufficient.scope|forbidden/i.test(text)) return { state: 'scope-error', message: 'Moonix permissions are insufficient; reconnect and confirm mcp scope.' }
  if (/\b401\b|unauthorized|invalid.token/i.test(text)) return { state: 'authorization-required', message: 'Moonix rejected the authorization; reconnect your account.' }
  if (/error|failed|closed|waiting-credentials|reconnecting|disconnected|timeout|network|ECONN|ENOTFOUND/i.test(text)) return { state: 'network-error', message: 'Moonix service connection failed; check the network and use moonix_connect to retry.' }
  if (status?.state === 'connected' && !(status.toolCount > 0)) return { state: 'authorized-unverified', message: 'Moonix authorization is saved, but no tools have been discovered.' }
}
