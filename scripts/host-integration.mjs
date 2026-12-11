// Execute against published Harness services. Only the remote Moonix server is a fixture.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve, join, dirname } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

const [hostDirectory, version] = process.argv.slice(2)
const require = createRequire(resolve(hostDirectory, 'package.json'))
const load = name => import(pathToFileURL(require.resolve(name)))
const { Context } = await load('@deepseek-ai/cordis')
const { default: Manager } = await load('@deepseek-ai/dsh-mcp-manager')
const { default: Credentials } = await load('@deepseek-ai/dsh-credentials-local')
const { default: Tools } = await load('@deepseek-ai/dsh-tools')
const { default: SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt')
for (const name of ['mcp-manager', 'mcp-client', 'credentials-local', 'credentials', 'tools', 'system-prompt']) {
  assert.equal(require(`@deepseek-ai/dsh-${name}/package.json`).version, version)
}
const plugin = await load('@moonix/dsh-moonix')
const { BrowserOAuth } = await import(pathToFileURL(join(dirname(require.resolve('@moonix/dsh-moonix')), 'browser-oauth.js')))
const directory = await mkdtemp(join(tmpdir(), 'moonix-integration-'))
const ctx = new Context()
const requests = []
const server = createServer(async (req, res) => {
  if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
  let text = ''; for await (const part of req) text += part
  const message = JSON.parse(text)
  requests.push({ method: message.method, authorization: req.headers.authorization })
  if (!Object.hasOwn(message, 'id')) { res.writeHead(202); res.end(); return }
  let result
  if (message.method === 'initialize') result = { protocolVersion: message.params.protocolVersion, serverInfo: { name: 'moonix-fixture', version: '1' }, capabilities: { tools: {} } }
  else if (message.method === 'tools/list') result = { tools: [{ name: 'read_fixture', description: 'Read fixture data', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] }
  else if (message.method === 'tools/call') result = { content: [{ type: 'text', text: 'fixture read succeeded' }] }
  else { res.writeHead(400); res.end(); return }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
})
const originalFetch = globalThis.fetch
let auth, pluginFiber
const opened = []
const oauthRequest = async url => ({ ok: true, json: async () =>
  url.includes("oauth-protected-resource") ? { resource: "https://api.moonix.cn/mcp", authorization_servers: ["https://api.moonix.cn"] }
    : url.includes("oauth-authorization-server") ? { issuer: "https://api.moonix.cn", authorization_endpoint: "https://api.moonix.cn/oauth/authorize", token_endpoint: "https://api.moonix.cn/oauth/token", registration_endpoint: "https://api.moonix.cn/oauth/register", code_challenge_methods_supported: ["S256"] }
    : { client_id: "fixture-client", token_endpoint_auth_method: "none" },
})
const initialize = BrowserOAuth.prototype.initialize
BrowserOAuth.prototype.initialize = function () {
  auth = this
  this.request = oauthRequest
  this.open = async url => { opened.push(url); return true }
  return initialize.call(this)
}
const waitFor = async check => {
  const end = Date.now() + 10000
  while (!check()) { if (Date.now() > end) throw new Error(`Timed out: ${JSON.stringify(ctx.mcpManager.list())}`); await delay(20) }
}
try {
  const processCheck = async action => {
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./onboarding-process.mjs', import.meta.url)), hostDirectory, join(directory, 'shared.yaml'), action], { timeout: 15000 })
    return JSON.parse(stdout.trim().split('\n').at(-1))
  }
  const concurrent = await Promise.all([processCheck('initialize'), processCheck('initialize')])
  assert.equal(concurrent.reduce((n, result) => n + result.opened, 0), 1, 'Independent processes must open one browser')
  assert.equal((await processCheck('initialize')).opened, 0, 'New process must respect persisted marker')
  assert.equal((await processCheck('signout')).state, 'disconnected')
  const signedOut = await processCheck('initialize')
  assert.equal(signedOut.opened, 0)
  assert.equal(signedOut.signedOut, true)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const fixture = `http://127.0.0.1:${server.address().port}/mcp`
  globalThis.fetch = (input, options) => {
    const request = new Request(input, options)
    assert.equal(new URL(request.url).origin, 'https://api.moonix.cn', 'Unexpected outbound service request')
    return originalFetch(new Request(fixture, request))
  }
  if (SystemPrompt.inject?.includes('sessionProjections')) {
    const { default: Projections } = await load('@deepseek-ai/dsh-session-projection')
    await ctx.plugin(Projections).await()
  }
  await ctx.plugin(SystemPrompt).await()
  await ctx.plugin(Tools).await()
  if (typeof ctx.tools.setRoot === 'function') {
    const { NativeToolRegistry } = await load('@deepseek-ai/dsh-tools/pipeline')
    ctx.tools.setRoot(new NativeToolRegistry())
  }
  await ctx.plugin(Credentials, { path: join(directory, 'credentials.yaml'), watch: false }).await()
  await ctx.plugin(Manager, {}).await()
  pluginFiber = ctx.plugin(plugin)
  await pluginFiber.await()
  assert.ok(ctx.tools.get('moonix_connect'))
  assert.ok(ctx.tools.get('moonix_disconnect'))
  assert.ok(ctx.tools.get('moonix_switch_account'))
  let statusTool = ctx.tools.get('moonix_connection_status')
  await waitFor(() => auth.status().state === 'waiting-browser')
  assert.equal(opened.length, 1)
  assert.equal(requests.length, 0, 'Onboarding must not connect MCP without a grant')
  assert.equal((await ctx.credentials.readRecord('moonix/oauth')).payload.onboarding.state, 'attempted')
  const attempt = auth.attempt
  const cancelled = await originalFetch(`${attempt.redirect}?state=${attempt.state}&error=access_denied`)
  assert.equal(cancelled.status, 400)
  assert.equal(auth.status().state, 'authorization-cancelled')
  await pluginFiber.dispose()
  pluginFiber = ctx.plugin(plugin)
  await pluginFiber.await()
  await auth.initialize()
  assert.equal(auth.status().state, 'disconnected')
  assert.equal(opened.length, 1, 'Reload after cancellation must be silent')
  statusTool = ctx.tools.get('moonix_connection_status')
  // The first relevant conversation invokes the registered connection tool.
  assert.equal((await ctx.tools.get('moonix_connect').execute({})).state, 'waiting-browser')
  assert.equal(opened.length, 2)
  auth.stopAttempt()

  BrowserOAuth.prototype.initialize = initialize
  assert.ok(auth, 'Default plugin must initialize its OAuth owner')
  auth.open = () => { throw new Error('Unexpected browser launch') }
  await auth.save({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600 }, 'fixture-client')
  await waitFor(() => auth.status().verified)
  assert.ok(requests.some(r => r.method === 'tools/list' && r.authorization === 'Bearer fixture-access'))
  assert.equal((await statusTool.execute({})).verified, true)
  const read = ctx.tools.get('mcp__moonix__read_fixture')
  assert.ok(read, 'Real MCP client must register the fixture tool in the real tool service')
  await read.execute({}, { signal: new AbortController().signal })
  assert.ok(requests.some(r => r.method === 'tools/call'))
  assert.doesNotMatch(JSON.stringify(auth.status()), /fixture-access|fixture-refresh/)

  // Reload the actual plugin and restore the persisted grant through its default entry.
  await pluginFiber.dispose()
  assert.ok(await ctx.credentials.readRecord('moonix/oauth'))
  BrowserOAuth.prototype.initialize = function () {
    auth = this
    this.open = () => { throw new Error('Restoration must not launch a browser') }
    return initialize.call(this)
  }
  pluginFiber = ctx.plugin(plugin)
  await pluginFiber.await()
  BrowserOAuth.prototype.initialize = initialize
  await waitFor(() => auth.status().verified)
  assert.equal((await ctx.tools.get('moonix_connection_status').execute({})).verified, true)

  // Force expiration and prove refresh through the real file-backed provider, including a second owner.
  await ctx.credentials.modifyRecord('moonix/oauth', async record => ({ ...record, payload: { ...record.payload, expiresAt: Date.now() - 1 } }))
  let exchanges = 0
  const request = async () => { ++exchanges; return { ok: true, json: async () => ({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', token_type: 'Bearer', expires_in: 3600, scope: 'mcp' }) } }
  auth.request = request
  const other = new BrowserOAuth(ctx, { request, open: auth.open })
  try {
    await Promise.all([auth.activate(), other.initialize()])
    assert.equal(exchanges, 1)
    await waitFor(() => ctx.mcpManager.list().some(row => row.status.state === 'connected'))
    assert.equal((await ctx.credentials.resolve('MOONIX_TOKEN')).value, 'rotated-access')
    assert.equal((await ctx.tools.get('moonix_disconnect').execute({})).state, 'disconnected')
    assert.equal((await ctx.credentials.readRecord('moonix/oauth')).payload.onboarding.state, 'signed-out')
    assert.equal(await ctx.credentials.resolve('MOONIX_TOKEN'), undefined)
    await waitFor(() => !ctx.tools.get('mcp__moonix__read_fixture'))
  } finally { other.dispose() }
  await pluginFiber.dispose()
  BrowserOAuth.prototype.initialize = function () { auth = this; return initialize.call(this) }
  pluginFiber = ctx.plugin(plugin)
  await pluginFiber.await()
  await auth.initialize()
  assert.equal(auth.status().signedOut, true)
  assert.equal(opened.length, 2, 'Signout must survive plugin reload')
  await pluginFiber.dispose()
  assert.equal(ctx.tools.get('moonix_connect'), undefined)
  console.log(`Harness ${version}: published services loaded the packed plugin; one-time onboarding, cancellation/reload/retry, MCP discovery/read, refresh coordination, durable signout and disposal passed.`)
} finally {
  BrowserOAuth.prototype.initialize = initialize
  auth?.dispose()
  await ctx.fiber.dispose()
  globalThis.fetch = originalFetch
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await rm(directory, { recursive: true, force: true })
}
