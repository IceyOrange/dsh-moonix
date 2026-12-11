import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const directory = mkdtempSync(join(tmpdir(), 'moonix-package-'))
// npm supplies its JS CLI path, avoiding shell quoting and npm.cmd differences on Windows.
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { encoding: 'utf8', env: { ...process.env, npm_config_cache: join(directory, 'cache') } })
try {
  const [pack] = JSON.parse(npm('pack', '--json', '--pack-destination', directory))
  const files = new Set(pack.files.map(file => file.path))
  const required = ['index.js', 'browser-oauth.js', 'register.js', 'token.js', 'oauth.js', 'package.json',
    'COMPATIBILITY.md', 'cordis.patch.yml', 'icon.webp', 'locale/en.json', 'locale/zh.json', 'DETAIL.md', 'DETAIL.zh.md', 'LICENSE', 'README.md']
  for (const file of required) assert.ok(files.has(file), `Missing packaged file: ${file}`)
  for (const file of files) assert.doesNotMatch(file, /(?:\.test\.js$|^\.github\/|^scripts\/|\.env|\.tgz$)/)
  npm('install', '--prefix', directory, '--ignore-scripts', '--no-package-lock', '--offline', '--no-audit', '--no-fund', join(directory, pack.filename))
  const require = createRequire(join(directory, 'package.json'))
  const installed = require('@moonix/dsh-moonix/package.json')
  assert.equal(installed.name, '@moonix/dsh-moonix')
  const patch = readFileSync(require.resolve('@moonix/dsh-moonix/cordis.patch.yml'), 'utf8')
  assert.match(patch, /id: moonix\b/)
  assert.match(patch, /name: ['"]@moonix\/dsh-moonix['"]/)
  assert.equal(installed.publishConfig.access, 'public')
  assert.equal(installed.publishConfig.tag, 'latest')
  assert.match(installed.version, /^\d+\.\d+\.\d+$/, 'The latest channel must package a stable version')
  assert.equal(installed.publishConfig.registry, 'https://registry.npmjs.org/')
  assert.equal(installed.engines.node, '>=24.9.0')
  assert.equal(installed.engines.dsh, '>=0.2.2-rc.2 <0.3.0 || >=0.2.3-alpha.2 <=0.2.3-alpha.4')
  for (const entry of ['@moonix/dsh-moonix', '@moonix/dsh-moonix/token', '@moonix/dsh-moonix/oauth']) {
    const module = await import(pathToFileURL(require.resolve(entry)))
    assert.equal(typeof module.apply, 'function')
    for (const language of ['en', 'zh']) {
      assert.equal(JSON.parse(readFileSync(require.resolve(`${entry}/locale/${language}.json`))).meta.title, 'moonix')
    }
    assert.ok(readFileSync(require.resolve(`${entry}/icon`)).length > 0)
  }
  console.log(`Packed and installed ${pack.filename}: ${files.size} files; all entries and resources resolve.`)
} finally {
  rmSync(directory, { recursive: true, force: true })
}
