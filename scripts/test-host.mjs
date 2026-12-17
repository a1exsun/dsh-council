import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, copyFileSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const temporary = mkdtempSync(join(tmpdir(), 'dsh-council-host-'))
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: temporary, encoding: 'utf8', timeout: 240_000, ...options })
  if (result.error) throw new Error(`${result.error.message}\n${result.stdout}\n${result.stderr}`)
  assert.equal(result.status, 0, `${command} failed:\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}
try {
  const [packed] = JSON.parse(run(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', temporary], { cwd: root }))
  assert.equal(packed.name, manifest.name)
  assert(packed.files.some(file => file.path === 'lib/index.js'))
  assert(packed.files.some(file => file.path === 'cordis.patch.yml'))
  assert(!packed.files.some(file => /(?:tests|scripts|node_modules)\//.test(file.path)))
  writeFileSync(join(temporary, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  const version = process.env.DSH_HOST_VERSION ?? '0.3.0-rc.3'
  assert(['0.2.2-rc.5', '0.3.0-rc.3'].includes(version))
  process.stdout.write(`Testing packed plugin against DSH ${version}\n`)
  run(npm, ['install', '--ignore-scripts', '--no-audit', '--no-fund', `@deepseek-ai/dsh@${version}`])
  const bin = join(temporary, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
  // Never expose configured provider credentials or the user's profile to the host.
  const environment = {
    PATH: process.env.PATH, HOME: temporary, TMPDIR: temporary,
    DSH_HOME: join(temporary, 'home'), DSH_TELEMETRY_DISABLED: '1',
    npm_config_ignore_scripts: 'true',
  }
  run(process.execPath, [bin, 'plugin', '--profile', 'web', 'add', join(temporary, packed.filename)], { env: environment })
  const profile = JSON.parse(readFileSync(join(environment.DSH_HOME, 'profiles/web/package.json'), 'utf8'))
  assert(profile.dependencies[manifest.name], 'The scoped package must be installed into the profile')
  assert(profile.dsh.profile.bundles.includes(manifest.name), 'The package bundle must activate automatically')
  copyFileSync(join(root, 'tests/fixtures/host.mjs'), join(temporary, 'host.mjs'))
  const documentedConfig = readFileSync(join(root, 'README.md'), 'utf8').match(/```yaml\n([\s\S]*?)\n```/)?.[1]
  assert(documentedConfig, 'README configuration example is missing')
  writeFileSync(join(temporary, 'smoke.patch.yml'), `- insert:\n    - id: council-smoke\n      name: ${JSON.stringify(join(temporary, 'host.mjs'))}\n${documentedConfig}\n`)
  const output = run(process.execPath, [bin, '--profile', 'web', '--patch', join(temporary, 'smoke.patch.yml'), '--port', '0', '--no-open'], { env: environment, timeout: 60_000 })
  assert(output.includes('COUNCIL_HOST_OK'), output)
  const report = JSON.parse(readFileSync(join(temporary, 'report.json'), 'utf8'))
  assert.equal(report.calls, 8)
  assert.equal(report.guardChecks, 16)
  assert.deepEqual(report.locales, ['en', 'zh'])
  assert.equal(report.coldReloads, 2)
  process.stdout.write(`Host smoke passed: ${report.calls} child requests to the test adapter, ${report.guardChecks} denied out-of-scope tool calls, English + Chinese, persisted command results.\n`)
} finally {
  // Only this script's unique temporary directory is removed.
  rmSync(temporary, { recursive: true, force: true })
}
