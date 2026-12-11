// One isolated official Harness version per invocation. No production dependencies are added.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const contract = JSON.parse(readFileSync(new URL('../compatibility.json', import.meta.url)))
const version = process.argv[2]
assert.ok(contract.verifiedHosts.includes(version), `Choose a pinned version: ${contract.verifiedHosts.join(', ')}`)
const reusable = process.env.MOONIX_HOST_TEST_DIR
const directory = reusable ? resolve(reusable) : mkdtempSync(join(tmpdir(), 'moonix-host-'))
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  encoding: 'utf8', env: { ...process.env, npm_config_cache: process.env.npm_config_cache || join(directory, 'cache') },
})
try {
  if (!reusable) {
    const names = ['mcp-manager', 'mcp-client', 'credentials-local', 'credentials', 'typert-protocol',
      'home-paths', 'launch-environment', 'atomic-write', 'system-prompt', 'tools', 'scope',
      'util-values', 'subprocess', 'attachment', 'error', 'http-proxy', 'llm']
    const newer = version.startsWith('0.2.3-')
    if (newer) names.push('output-retention', 'session-projection', 'session')
    npm('install', '--prefix', directory, '--legacy-peer-deps', '--ignore-scripts', '--save-exact', '--no-package-lock', '--no-audit', '--no-fund',
      ...names.map(name => `@deepseek-ai/dsh-${name}@${version}`),
      `@deepseek-ai/cordis@${contract.frameworks[version]['@deepseek-ai/cordis']}`,
      `@deepseek-ai/cordis-plugin-loader@${contract.frameworks[version]['@deepseek-ai/cordis-plugin-loader']}`, 'semver@7')
  }
  const [pack] = JSON.parse(npm('pack', '--json', '--pack-destination', directory))
  npm('install', '--prefix', directory, '--legacy-peer-deps', '--ignore-scripts', '--save-exact', '--no-package-lock', '--offline', '--no-audit', '--no-fund', join(directory, pack.filename))
  const require = createRequire(join(directory, 'package.json'))
  const semver = require('semver')
  for (const [name, expected] of Object.entries(contract.frameworks[version])) {
    assert.equal(require(`${name}/package.json`).version, expected)
  }
  const manifest = require('@moonix/dsh-moonix/package.json')
  assert.equal(manifest.engines.dsh, contract.hostRange)
  assert.ok(semver.satisfies(version, manifest.engines.dsh), `Host ${version} is refused by engines.dsh`)
  for (const unsupported of ['0.2.1-rc.5', '0.2.2-rc.1', '0.2.3-alpha.1', '0.2.3-alpha.5', '0.3.0']) {
    assert.equal(semver.satisfies(unsupported, manifest.engines.dsh), false, `Unverified release accidentally admitted: ${unsupported}`)
  }
  execFileSync(process.execPath, [fileURLToPath(new URL('./host-integration.mjs', import.meta.url)), directory, version], { stdio: 'inherit', timeout: 60000 })
} finally {
  if (!reusable) rmSync(directory, { recursive: true, force: true })
}
