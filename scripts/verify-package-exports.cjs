'use strict'

const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const root = path.join(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const packed = JSON.parse(
  execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: root,
    encoding: 'utf8',
    // This local dry run needs no pnpm-injected npm_config_* settings, which npm rejects.
    env: Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('npm_config_')),
    ),
    // npm is npm.cmd on Windows, and Node refuses to spawn .cmd without a shell.
    shell: process.platform === 'win32',
  }),
)[0]

const packedPaths = new Set(packed.files.map((file) => file.path))
const missing = []

for (const target of Object.values(pkg.exports)) {
  if (!target || typeof target !== 'object') {
    continue
  }

  for (const key of ['types', 'import', 'require']) {
    const value = target[key]
    if (typeof value !== 'string') {
      continue
    }

    const normalized = value.replace(/^\.\//, '')
    if (!packedPaths.has(normalized)) {
      missing.push(normalized)
    }
  }
}

// Only built code, its types and its source maps are published; anything else in the tarball is
// a file that slipped into `dist` or past `files`.
const ROOT_FILES = new Set(['package.json', 'README.md', 'LICENSE', 'CHANGELOG.md'])
const PUBLISHABLE_DIST_FILE = /^dist\/.+(\.m?js(\.map)?|\.d\.ts)$/
const unexpected = [...packedPaths].filter(
  (file) =>
    !ROOT_FILES.has(file) && !(PUBLISHABLE_DIST_FILE.test(file) && !file.includes('.test-d.')),
)
if (unexpected.length > 0) {
  console.error('npm pack would publish files outside built JavaScript, types and source maps:')
  for (const file of unexpected) {
    console.error(`- ${file}`)
  }
  process.exit(1)
}

if (missing.length > 0) {
  console.error('Missing export targets from npm pack:')
  for (const file of missing) {
    console.error(`- ${file}`)
  }
  process.exit(1)
}

console.log(`Verified ${packedPaths.size} packed files cover all export targets.`)

execFileSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `
      import assert from 'node:assert/strict'
      import { createRequire } from 'node:module'
      import { cli, terminal } from '@animahealth/adk/cli'
      import { terminal as canonicalTerminal } from '@animahealth/adk/terminal'
      assert.equal(typeof cli, 'function')
      assert.equal(cli, terminal)
      assert.equal(cli, canonicalTerminal)
      const require = createRequire(import.meta.url)
      const legacy = require('@animahealth/adk/cli')
      const canonical = require('@animahealth/adk/terminal')
      assert.equal(typeof legacy.cli, 'function')
      assert.equal(legacy.cli, legacy.terminal)
      assert.equal(legacy.cli, canonical.terminal)
    `,
  ],
  { cwd: root, stdio: 'inherit' },
)
console.log('Verified legacy CLI exports resolve in ESM and CommonJS.')

// The key-free entries must load with nothing installed beyond required deps: a bundler change
// that hoists a lazy provider import to a static one (the class that shipped a main entry needing
// `openai` and `@ag-ui/core`) is invisible to the monorepo test suite, where every devDep exists,
// so it is caught here by walking each entry's ESM output and every chunk it statically reaches.
const { builtinModules } = require('module')
const KEY_FREE_ENTRIES = ['.', './testing']

const builtins = new Set(builtinModules)
const optionalPeers = new Set(
  Object.entries(pkg.peerDependenciesMeta ?? {})
    .filter(([, meta]) => meta && meta.optional === true)
    .map(([name]) => name),
)
const allowed = new Set([
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.peerDependencies ?? {}).filter((name) => !optionalPeers.has(name)),
])

const staticImportRe =
  /^\s*(?:import|export)\s[^;]*?\sfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']/gm

const packageOf = (spec) => {
  const name = spec.startsWith('node:') ? spec.slice(5) : spec
  return name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0]
}

const staticViolations = []
for (const entry of KEY_FREE_ENTRIES) {
  const entryFile = pkg.exports[entry] && pkg.exports[entry].import
  if (typeof entryFile !== 'string') {
    staticViolations.push(`${entry}: no ESM export target to scan`)
    continue
  }
  const queue = [path.join(root, entryFile)]
  const seen = new Set()
  while (queue.length > 0) {
    const file = queue.pop()
    if (seen.has(file)) continue
    seen.add(file)
    const text = fs.readFileSync(file, 'utf8')
    for (const match of text.matchAll(staticImportRe)) {
      const spec = match[1] ?? match[2]
      if (spec.startsWith('.')) {
        // Follow only specs that resolve to real files: a non-resolving "import" line is codegen
        // text inside a template literal, not a module edge (relative imports in esbuild output
        // always carry their extension).
        const resolved = path.resolve(path.dirname(file), spec)
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) queue.push(resolved)
        continue
      }
      const base = packageOf(spec)
      if (builtins.has(base)) continue
      if (!allowed.has(base)) {
        staticViolations.push(
          `${entry}: static import of optional/undeclared "${spec}" via ${path.relative(root, file)}`,
        )
      }
    }
  }
}

if (staticViolations.length > 0) {
  console.error('Key-free entries statically import packages a bare install will not have:')
  for (const violation of staticViolations) {
    console.error(`- ${violation}`)
  }
  process.exit(1)
}

console.log(`Verified ${KEY_FREE_ENTRIES.join(', ')} load without optional dependencies.`)

const consumer = fs.mkdtempSync(path.join(require('os').tmpdir(), 'adk-text-consumer-'))
try {
  const installed = path.join(consumer, 'node_modules/@animahealth/adk')
  for (const file of packedPaths) {
    if (file !== 'package.json' && !file.endsWith('.d.ts')) continue
    const target = path.join(installed, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(path.join(root, file), target)
  }
  // Existing public declarations require these two peers; neither makes rtc-node resolvable
  // from the consumer's ADK package. Keep the new recorded-audio type free of that native peer.
  // `@livekit/agents`' declarations import `ws`, which TypeScript resolves from the package's real
  // store path, so `@types/ws` must be in the install's hoisted store: it is an ADK devDependency
  // for that reason, or an image's filtered install fails this check (deploy run 39171243070).
  for (const name of [...allowed, '@types/node', '@ag-ui/core', '@livekit/agents']) {
    const target = path.join(consumer, 'node_modules', name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.symlinkSync(fs.realpathSync(path.join(root, 'node_modules', name)), target, 'junction')
  }
  fs.writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({ type: 'module' }))
  fs.writeFileSync(
    path.join(consumer, 'index.ts'),
    `import { adk } from '@animahealth/adk'
import type { VoiceEvalUserAudio } from '@animahealth/adk/eval'
const fixture: VoiceEvalUserAudio = {
  text: 'No.',
  frames: [{ data: new Int16Array([1]), sampleRate: 48000, channels: 1, samplesPerChannel: 1 }],
}
void adk
void fixture
`,
  )
  fs.writeFileSync(
    path.join(consumer, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        noEmit: true,
        strict: true,
        skipLibCheck: false,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        types: ['node'],
      },
      files: ['index.ts'],
    }),
  )
  // Shadow rtc-node with a package that exports nothing. Node and TypeScript both resolve from the
  // nearest node_modules, so whatever the host has above the temp directory (a hosted runner
  // resolved a real copy: deploy run 39171243070), the consumer's ADK package cannot load it and
  // its declarations fail to typecheck if they ever need it.
  const shadow = path.join(consumer, 'node_modules/@livekit/rtc-node')
  fs.mkdirSync(shadow, { recursive: true })
  fs.writeFileSync(
    path.join(shadow, 'package.json'),
    JSON.stringify({ name: '@livekit/rtc-node', version: '0.0.0', exports: {} }),
  )
  require('assert').throws(
    () =>
      require('module')
        .createRequire(path.join(installed, 'package.json'))
        .resolve('@livekit/rtc-node'),
    { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
  )
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', consumer], {
    stdio: 'inherit',
  })
  console.log('Verified packed public audio types without rtc-node in the consumer.')
} finally {
  fs.rmSync(consumer, { recursive: true, force: true })
}
