import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const install = join(homedir(), '.pi/agent/install')
export const piRoot =
  process.env.PI_TEST_PACKAGE_ROOT ??
  join(
    install,
    'releases',
    readFileSync(join(install, 'current-version'), 'utf8').trim(),
    'node_modules/@earendil-works/pi-coding-agent',
  )
const { loadExtensions, createExtensionRuntime } = await import(
  pathToFileURL(join(piRoot, 'dist/core/extensions/loader.js'))
)
const { createEventBus } = await import(pathToFileURL(join(piRoot, 'dist/core/event-bus.js')))

// `file` is relative to the extensions directory.
export async function loadExtension(file, cwd = process.cwd()) {
  const path = fileURLToPath(new URL(`../${file}`, import.meta.url))
  const loaded = await loadExtensions([path], cwd, createEventBus(), createExtensionRuntime())
  assert.deepEqual(loaded.errors, [])
  return loaded.extensions[0]
}
