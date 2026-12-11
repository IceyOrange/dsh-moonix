// Independent process using the published host's real file-backed credential lock.
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join, resolve, dirname } from 'node:path'
const [hostDirectory, filename, action] = process.argv.slice(2)
const require = createRequire(resolve(hostDirectory, 'package.json'))
const load = name => import(pathToFileURL(require.resolve(name)))
const { Context } = await load('@deepseek-ai/cordis')
const { default: Credentials } = await load('@deepseek-ai/dsh-credentials-local')
const { BrowserOAuth } = await import(pathToFileURL(join(dirname(require.resolve('@moonix/dsh-moonix')), 'browser-oauth.js')))
const ctx = new Context()
let auth, opened = 0
try {
  await ctx.plugin(Credentials, { path: filename, watch: false }).await()
  auth = new BrowserOAuth({ credentials: ctx.credentials, mcpManager: { list: () => [] } }, { open: async () => { ++opened; return true } })
  auth.discover = async () => {}
  auth.json = async () => ({ client_id: 'process-fixture' })
  if (action === 'signout') await auth.disconnect()
  else await auth.initialize()
  console.log(JSON.stringify({ opened, state: auth.status().state, signedOut: !!auth.status().signedOut }))
} finally {
  auth?.dispose()
  await ctx.fiber.dispose()
}
