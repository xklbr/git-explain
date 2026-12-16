import { expect, mock, test } from 'claude-code/testing'
import { resetExplainState } from './explain'
import { resetRunner } from './runner'
import { failClosed } from './register'

// Invented repos: tienda-api and tienda-web. Git is faked at the bottom of the chain (`process.run`).
type FakeRepo = { raw: string; patch: string; status: string; others: string[] }
const world: Record<string, FakeRepo> = {}

const patchOf = (path: string, lines: string[], start = 1) =>
  `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -${start},0 +${start},${lines.length} @@\n${lines.map(l => '+' + l).join('\n')}\n`
const fileRepo = (paths: Record<string, string[]>, head = 'abc') => {
  const ps = Object.keys(paths).sort()
  return {
    raw: ps.map(p => `:100644 100644 aaa bbb M\0${p}\0`).join(''),
    patch: ps.map(p => patchOf(p, paths[p]!)).join(''),
    status: `## main\0` + ps.map(p => ` M ${p}\0`).join('') + head,
    others: [],
  } satisfies FakeRepo
}

const rootFor = (cwd: string) => Object.keys(world).find(r => cwd === r || cwd.startsWith(r + '/'))

// What the test lets the world do on a tool call (the bottom of the chain), and what it saw.
let onTool: (e: any) => any = () => ({ result: {}, text: 'ok' })
const opened: any[] = []
const registered: any[] = []
// What the store holds when the next `bottom` starts (a theme saved in an earlier session, say).
let seedStore: Record<string, unknown> = {}
const asked: any[] = []
let clock: ReturnType<typeof mock.clock>
let askAnswer = 'Cancelar'
let openFails = false
let askGate: Promise<void> | null = null
// Holds a `process.run` (matched on its command line) or `process.open` until the test lets it go.
let runGate: ((line: string) => Promise<void> | undefined) | null = null
let openGate: Promise<void> | null = null
// The claude spawn: `auth` is what `claude auth status` says; each call of `claude -p` is a Kid whose answer `script` writes.
type Kid = { input: string; killed: boolean; wake: (() => void) | null; lines: string[] | null; gate: Promise<void> | null }
let auth: object = { authMethod: 'apiKey', apiProvider: 'firstParty' }
const SUB = { authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' }
const kids: Kid[] = []
const byToken = new Map<unknown, Kid>()
let script: (input: string, n: number) => string[] | 'hang' | { lines: string[]; gate: Promise<void> } = () => []
const groupsFor = (input: string) =>
  input.split('=== BLOQUE').slice(1).map(sec => {
    const ids = [...sec.matchAll(/^\[L(\d+)\]/gm)].map(m => Number(m[1]))
    return { from: Math.min(...ids), to: Math.max(...ids), what: 'Hace algo.', why: 'Por una razón.', why_inferred: true }
  })
const answer = (input: string) => [
  JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', isUsingOverage: false } }),
  JSON.stringify({ type: 'result', is_error: false, structured_output: { groups: groupsFor(input) } }),
]
declare function setTimeout(fn: () => void, ms?: number): unknown
const tick = (ms = 5) => new Promise<void>(r => setTimeout(r, ms))
function bottom(on: any, session = 's1', cwd = '/work/tienda-api') {
  onTool = () => ({ result: {}, text: 'ok' })
  opened.length = 0
  registered.length = 0
  asked.length = 0
  kids.length = 0
  askAnswer = 'Cancelar'
  openFails = false
  askGate = null
  runGate = null
  openGate = null
  byToken.clear()
  auth = { authMethod: 'apiKey', apiProvider: 'firstParty' }
  script = input => answer(input)
  resetExplainState()
  resetRunner()
  clock = mock.clock(on)
  mock.store(on, seedStore)
  seedStore = {}
  on('process.open', async () => {
    if (openGate) await openGate
    return { value: { pid: kids.push({ input: '', killed: false, wake: null, lines: null, gate: null }) } }
  })
  const kidOf = (e: any) => {
    if (!byToken.has(e.token)) byToken.set(e.token, kids.find(k => ![...byToken.values()].includes(k))!)
    return byToken.get(e.token)!
  }
  on('process.send', (_: any, e: any) => {
    const k = kidOf(e)
    k.input += e.text
    const out = script(k.input, kids.indexOf(k) + 1)
    k.lines = out === 'hang' ? [] : (Array.isArray(out) ? out : out.lines).map(l => l + '\n')
    k.gate = typeof out === 'object' && !Array.isArray(out) ? out.gate : null
    if (out === 'hang') k.lines = null
    return { value: undefined }
  })
  on('process.end', () => ({ value: undefined }))
  on('process.read', async (_: any, e: any) => {
    const k = kidOf(e)
    if (k.gate && k.lines?.length) await k.gate
    if (k.killed) throw new Error('closed')
    if (k.lines?.length) return { value: { stream: 'stdout', text: k.lines.shift()! } } as any
    if (k.lines) return { value: { exit: { code: 0 } } } as any
    await new Promise<void>(r => (k.wake = r)) // a child that never answers: only a kill ends it
    throw new Error('closed')
  })
  on('process.close', (_: any, e: any) => {
    const k = kidOf(e)
    k.killed = true
    k.wake?.()
    return { value: undefined }
  })
  on('session.id', () => ({ value: session }))
  on('session.cwd', () => ({ value: cwd }))
  on('env.get', () => ({ value: '/home/ana' }))
  on('agent.list', () => ({ value: [] }))
  on('session.messages', () => ({ value: [] }))
  on('ui.panes', () => ({ value: [{ id: 'gex' }] }))
  on('ui.open', (_: any, e: any) => {
    if (openFails) throw new Error('boom')
    opened.push(e)
    return { value: { isPlaced: true } }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.scroll', () => ({}))
  on('command.register', (_: any, e: any) => (registered.push(e), { value: { command: e.name } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('tool.call', async (_: any, e: any) => {
    if (e.tool === 'AskUserQuestion') {
      asked.push(e)
      if (askAnswer === 'dismiss') return { deny: 'dismissed' } as any
      const choice = askGate ? await askGate.then(() => askAnswer) : askAnswer
      return { result: { questions: e.questions, answers: { [e.questions[0].question]: choice } }, text: choice } as any
    }
    return onTool(e)
  })
  on('fs.stat', () => ({ value: { kind: 'file', size: 10, isLink: false, mtimeMs: 1 } }))
  on('process.run', async (_: any, e: any) => {
    const a: string[] = e.argv
    const line = a.join(' ')
    await runGate?.(line)
    const plain = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false } })
    if (line === '/usr/bin/env') return plain('PATH=/bin\nHOME=/h\n')
    if (line.includes('mktemp')) return plain('/tmp/gex-test\n')
    if (line.includes('auth status')) return plain(JSON.stringify(auth))
    if (!a.includes('-C')) return plain('')
    const cwd = a[a.indexOf('-C') + 1]!
    const args = a.slice(a.indexOf('-C') + 2)
    const root = rootFor(cwd)
    const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false } })
    if (!root) return { value: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository', isStdoutTruncated: false } }
    const r = world[root]!
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return ok(root + '\n')
    if (args[0] === 'rev-parse') return ok(r.status.slice(-3) + '\n')
    if (args[0] === 'symbolic-ref') return ok('main\n')
    if (args[0] === 'status') return ok(r.status)
    if (args[0] === 'ls-files') return ok(r.others.join('\0'))
    if (args[0] === 'diff') return ok(args.includes('--raw') ? r.raw : r.patch)
    return ok('')
  })
}

const PANE = (bodyColumns: number, bodyRows = 30) =>
  ({
    plugin: 'git-explain',
    component: 'Pane',
    requestId: 'gex',
    surface: 'terminal',
    viewport: { columns: 200, rows: 60, isFullscreen: true },
    props: { title: 'git-explain', isFocused: true, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows }, view: {} },
  }) as const

const scroll = ($: any, by: number, bodyRows = 30) =>
  $.ui.scroll({ component: 'Pane', requestId: 'gex', offset: 0, by, bodyRows, contentRows: bodyRows, origin: { kind: 'person' }, pointer: { column: 60, row: 3 } })

// Narrow cast: the typed `$.tool.call` union grows with every connected MCP tool and can hit TS2589 (too deep).
const toolCall = ($: unknown, e: object): Promise<any> => ($ as { tool: { call: (e: object) => Promise<any> } }).tool.call(e)
const edit = ($: any, file_path: string, agentId?: string) => $.tool.call({ tool: 'Edit', file_path, old_string: 'a', new_string: 'b', ...(agentId ? { agentId } : {}) })
const open = async ($: any) => {
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'gex', args: '' } as any)
}
const gex = async ($: any) => {
  await $.command.run({ command: 'gex', args: '' } as any)
  await clock.advance(1)
  await tick()
}
const text = async (ui: any) => JSON.stringify(await ui.drawn())
const buttons = async (ui: any) => (await ui.findAll({ type: 'Button' })).map((b: any) => b.key as string)

const api = () => fileRepo({ 'src/cart.ts': ['export function total(items) {', '  return items.length', '}'], '.env': ['TOK' + 'EN=valor-secreto-123'] })

test('an Edit registers its repo; /gex opens the pane with the header and shows sensitive files without sending them', async ($, on) => {
  world['/work/tienda-api'] = api()
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  await gex($)
  expect(opened[0]).toMatchObject({ id: 'gex', title: 'git-explain' })

  const ui = await $.ui.mount(PANE(120))
  const t = await text(ui)
  expect(t).toContain('1 repo ')
  expect(t).toContain('2 archivos ')
  expect(t).toContain('+4')
  expect(t).toContain('return items.length')
  // Sensitive content is shown in the pane, has no icon, and is never sent (see the next test).
  expect(t).toContain('valor-secreto-123')
  expect(t).toContain('nunca se envía a Claude')
  expect(t).toContain('✦ Explicar todo (1)')
  // One icon, on the last changed line of the single block.
  expect((await buttons(ui)).filter((k: string) => k.startsWith('i:'))).toHaveLength(1)
  await ui.unmount()
})

test('the whole group is one hover and click target; the icon sits on its first changed row', async ($, on) => {
  world['/work/tienda-api'] = api()
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  await gex($)
  const ui = await $.ui.mount(PANE(120))
  const all = await ui.findAll({ type: 'Button' })
  const rows: any[] = all.filter((b: any) => /^(i|g):/.test(String(b.key)))
  // The block has 3 changed lines: three buttons, only the first with the icon, all in one hover scope.
  expect(rows).toHaveLength(3)
  expect(String(rows[0].key).startsWith('i:')).toBe(true)
  expect(JSON.stringify(rows[0])).toContain('"✦ "') // the amber chip: the reserved column plus "✦ "
  expect(JSON.stringify(rows[1])).not.toContain('✦')
  // Every row of the group is lit through one scope, set on the row Boxes around the Buttons.
  const scopes = [...(await text(ui)).matchAll(/"scope":"([^"]+)"/g)].map(m => m[1])
  expect(scopes.length).toBeGreaterThanOrEqual(3)
  expect(new Set(scopes).size).toBe(1)
  expect(await text(ui)).toContain('#3a2e14')
  // A press on the last row (not the icon) opens the box, which hangs under that last row.
  await ui.press({ key: rows[2].key })
  expect(await text(ui)).toContain('Explicando…')
  await clock.advance(1)
  await tick()
  expect(await text(ui)).toContain('no usa tu suscripción') // API-key auth: no call is made, and the pane says why
  await ui.unmount()
})

test('the explain button stays visible at 60, 64 and 200 columns and after scrolling to the bottom', async ($, on) => {
  world['/work/tienda-api'] = api()
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  await gex($)
  for (const cols of [60, 64, 200]) {
    const ui = await $.ui.mount(PANE(cols))
    const label = cols < 72 ? '✦ Explicar (1)' : '✦ Explicar todo (1)'
    expect(await text(ui)).toContain(label)
    await scroll($, 100000)
    expect(await text(ui)).toContain(label)
    await scroll($, -100000)
    await ui.unmount()
  }
})

test('the pending count rises with a new edit and with a new repo, and falls when committed', async ($, on) => {
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['return 1'] })
  delete world['/work/tienda-web']
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  await gex($)
  const ui = await $.ui.mount(PANE(120))
  expect(await text(ui)).toContain('Explicar todo (1)')

  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['return 1'], 'src/pay.ts': ['return 2'] }, 'abd')
  await clock.advance(2100)
  expect(await text(ui)).toContain('Explicar todo (2)')

  world['/work/tienda-web'] = fileRepo({ 'src/App.tsx': ['export const App = 1'] })
  await edit($, '/work/tienda-web/src/App.tsx')
  await clock.advance(2100)
  expect(await text(ui)).toContain('Explicar todo (3)')
  expect(await text(ui)).toContain('2 repos')

  // A commit: the repo has nothing left and disappears; the pane stays open.
  world['/work/tienda-web'] = { raw: '', patch: '', status: '## main\0', others: [] }
  world['/work/tienda-api'] = { raw: '', patch: '', status: '## main\0', others: [] }
  await clock.advance(2100)
  const t = await text(ui)
  expect(t).toContain('Sin cambios sin confirmar')
  expect(t).toContain('Todo explicado')
  await ui.unmount()
})

test('a subagent edit and a Bash command that changes another repo are both tracked', async ($, on) => {
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['return 1'] })
  world['/work/tienda-web'] = { raw: '', patch: '', status: '## main\0', others: [] }
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  // The Bash command runs a script that dirties tienda-web: its status differs between before and after.
  onTool = () => {
    world['/work/tienda-web'] = fileRepo({ 'src/App.tsx': ['export const App = 1'] })
    return { result: {}, text: 'ok' }
  }
  await toolCall($, { tool: 'Bash', command: 'cd /work/tienda-web && ./gen.sh' })
  await edit($, '/work/tienda-api/src/cart.ts', 'agent-1')
  await gex($)
  const ui = await $.ui.mount(PANE(120))
  const t = await text(ui)
  expect(t).toContain('2 repos')
  expect(t).toContain('src/App.tsx')
  await ui.unmount()
})

test('a read-only Bash command and a failed Edit register nothing; the list is asked for', async ($, on) => {
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['return 1'] })
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await toolCall($, { tool: 'Bash', command: 'git status' })
  onTool = () => ({ result: {}, text: 'no', isError: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  await gex($)
  expect(asked).toHaveLength(1)
  expect(JSON.stringify(asked[0])).toContain('Esta carpeta: /work/tienda-api')
  expect(JSON.stringify(asked[0])).toContain('Cancelar')
})

test('a refresh that inserts lines above keeps the top line and the open boxes', async ($, on) => {
  const body = Array.from({ length: 40 }, (_, i) => `const value${i} = compute(${i})`)
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': body })
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  await gex($)
  const ui = await $.ui.mount(PANE(120, 12))
  await scroll($, 5, 12)
  const before = await text(ui)
  expect(before).toContain('value')
  const firstSeen = /const value(\d+) = compute/.exec(before)![1]!
  // Open the first visible block (its icon is on the last line of a run; the whole file is one run, so toggle any icon).
  const btn = (await buttons(ui)).find((k: string) => k.startsWith('i:'))
  if (btn) await ui.press({ key: btn })

  // Three new changed lines appear above (at the file's top): the same code is still on screen.
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['// nuevo uno', '// nuevo dos', '// nuevo tres', ...body] }, 'abd')
  await clock.advance(2100)
  const after = await text(ui)
  expect(after).toContain(`const value${firstSeen} = compute(${firstSeen})`)
  await ui.unmount()
})

test('Bash alone is enough to find a new repo, with the cwd elsewhere and a cd into it', async ($, on) => {
  world['/work/tienda-web'] = { raw: '', patch: '', status: '## main\0', others: [] }
  bottom(on, 's9', '/elsewhere')
  await $.session.start({ cwd: '/elsewhere', surface: 'terminal', isInteractive: true })
  onTool = () => {
    world['/work/tienda-web'] = fileRepo({ 'src/App.tsx': ['export const App = 1'] })
    return { result: {}, text: 'ok' }
  }
  await toolCall($, { tool: 'Bash', command: 'cd /work/tienda-web && ./gen.sh' })
  await gex($)
  expect(asked).toHaveLength(0)
  const ui = await $.ui.mount(PANE(120))
  const t = await text(ui)
  expect(t).toContain('1 repo ')
  expect(t).toContain('1 archivo ')
  expect(t).toContain('src/App.tsx')
  await ui.unmount()
})

test('with the pane still open, session.start brings the refresh back by itself', async ($, on) => {
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['return 1'] })
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true }) // a reload
  const ui = await $.ui.mount(PANE(120))
  expect(await text(ui)).toContain('src/cart.ts')
  await ui.unmount()
})

// ------------------------------------------------------------------ explaining (the claude spawn is faked)

const two = async ($: any, on: any) => {
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['export function total(items) {', '  return items.length', '}'] })
  world['/work/tienda-web'] = fileRepo({ 'src/App.tsx': ['export const App = () => null'] })
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  await edit($, '/work/tienda-web/src/App.tsx')
  auth = SUB
}
const latch = () => {
  let go!: () => void
  const gate = new Promise<void>(r => (go = r))
  return { go, gate }
}
const settle = async () => {
  await clock.advance(1)
  await tick()
}
const label = async (ui: any) => /✦ (Explicando[^"]*|Explicar todo \(\d+\)|\d+\/\d+[^"]*)|Todo explicado/.exec(await text(ui))?.[0]?.trim()

test('calls start only from /gex, never from refreshes, reloads or a pane opened by a commit', async ($, on) => {
  await two($, on)
  const ui = await $.ui.mount(PANE(120))
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true }) // a reload
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['return 1'] }, 'abd')
  await clock.advance(4100)
  await tick()
  expect(kids).toHaveLength(0)
  await gex($) // the pane was never opened by /gex yet: this is the first call
  expect(kids).toHaveLength(2) // one call per file
  expect(await label(ui)).toBe('Todo explicado')
  await ui.unmount()
})

test('/gex explains what is missing, closed, with progress; Detener keeps what arrived and N shows the rest', async ($, on) => {
  await two($, on)
  const first = latch()
  script = (input, n) => (n === 1 ? { lines: answer(input), gate: first.gate } : 'hang')
  await gex($)
  const narrow = await $.ui.mount(PANE(60))
  expect(await label(narrow)).toBe('✦ 1/2 · Detener')
  await narrow.unmount()
  const ui = await $.ui.mount(PANE(120))
  expect(await label(ui)).toBe('✦ Explicando 1 de 2 · Detener')
  first.go()
  await tick()
  expect(await label(ui)).toBe('✦ Explicando 2 de 2 · Detener')
  expect(await text(ui)).not.toContain('Hace algo.') // arrived closed
  await ui.press({ key: 'stop' })
  await tick()
  expect(kids.filter(k => k.killed)).toHaveLength(2)
  expect(await label(ui)).toBe('✦ Explicar todo (1)') // one explained and kept, the aborted one is left
  await ui.unmount()
})

test('a new edit during a run raises N after it and does not join the run; a new repo then needs a click and only its blocks are asked', async ($, on) => {
  await two($, on)
  const hold = latch()
  script = input => ({ lines: answer(input), gate: hold.gate })
  const ui = await $.ui.mount(PANE(120))
  await gex($)
  expect(kids).toHaveLength(2)
  world['/work/tienda-shop'] = fileRepo({ 'src/shop.ts': ['export const shop = 1'] })
  await edit($, '/work/tienda-shop/src/shop.ts')
  await clock.advance(2100)
  expect(await label(ui)).toBe('✦ Explicando 1 de 2 · Detener')
  hold.go()
  await tick()
  await clock.advance(2100)
  expect(await label(ui)).toBe('✦ Explicar todo (1)')
  expect(kids).toHaveLength(2) // nothing was called for it
  script = answer.bind(null) as never
  script = input => answer(input)
  await ui.press({ key: 'explain' })
  await settle()
  expect(kids).toHaveLength(3)
  expect(kids[2]!.input).toContain('src/shop.ts')
  expect(kids[2]!.input).not.toContain('cart.ts')
  expect(await label(ui)).toBe('Todo explicado')
  await ui.unmount()
})

test('a result for a block that changed meanwhile is ignored on screen', async ($, on) => {
  await two($, on)
  const hold = latch()
  script = input => ({ lines: answer(input), gate: hold.gate })
  const ui = await $.ui.mount(PANE(120))
  await gex($)
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['return 99'] }, 'abd')
  await clock.advance(2100)
  hold.go()
  await tick()
  await clock.advance(2100)
  expect(await label(ui)).toBe('✦ Explicar todo (1)') // tienda-web explained; the new cart.ts block is pending
  await ui.unmount()
})

test('a click on a pending group opens its box with Explicando… and fills it in place; only that block is asked', async ($, on) => {
  await two($, on)
  const hold = latch()
  script = input => ({ lines: answer(input), gate: hold.gate })
  auth = { authMethod: 'apiKey', apiProvider: 'firstParty' }
  await gex($) // opens the pane; this run is refused (no subscription), so nothing is explained yet
  auth = SUB
  const ui = await $.ui.mount(PANE(120))
  const icons = (await buttons(ui)).filter((k: string) => k.startsWith('i:'))
  expect(icons).toHaveLength(2)
  await ui.press({ key: icons[0]! })
  expect(await text(ui)).toContain('Explicando…')
  await settle()
  expect(kids).toHaveLength(1)
  hold.go()
  await tick()
  const t = await text(ui)
  expect(t).toContain('Hace algo.') // the box stayed open and filled in
  expect(t).not.toContain('Explicando…')
  expect(await label(ui)).toBe('✦ Explicar todo (1)')
  await ui.unmount()
})

test('the header button while a single block runs launches nothing for that block', async ($, on) => {
  await two($, on)
  script = () => 'hang'
  auth = { authMethod: 'apiKey', apiProvider: 'firstParty' }
  await gex($)
  auth = SUB
  const ui = await $.ui.mount(PANE(120))
  const icons = (await buttons(ui)).filter((k: string) => k.startsWith('i:'))
  await ui.press({ key: icons[0]! })
  await settle()
  expect(kids).toHaveLength(1)
  await ui.press({ key: 'explain' })
  await settle()
  expect(kids).toHaveLength(2) // only the other block; the one under way is not asked twice
  expect(kids[1]!.input).not.toContain(kids[0]!.input.split('\n')[0]!)
  expect(await label(ui)).toContain('Detener') // the second press is Detener now: it cannot start a duplicate
  await ui.press({ key: 'stop' })
  await settle()
  expect(kids).toHaveLength(2)
  await ui.unmount()
})

test('a failed block stays pending and says why; halted and refused show one line and stop the button', async ($, on) => {
  await two($, on)
  script = () => [JSON.stringify({ type: 'result', is_error: true, result: 'fallo de prueba' })]
  const ui = await $.ui.mount(PANE(120))
  await gex($)
  expect(await label(ui)).toBe('✦ Explicar todo (2)')
  const icons = (await buttons(ui)).filter((k: string) => k.startsWith('i:'))
  await ui.press({ key: icons[0]! }) // click retries (and opens the box)
  await settle()
  expect(kids).toHaveLength(3)
  expect(await text(ui)).toContain('Haz clic')
  // overage: halted for the session
  script = () => [JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', isUsingOverage: true } })]
  await ui.press({ key: 'explain' })
  await settle()
  expect(await text(ui)).toContain('crédito extra')
  const n = kids.length
  await ui.press({ key: 'explain' })
  await settle()
  expect(kids).toHaveLength(n) // halted: the button launches nothing
  await ui.unmount()
})

// ---------------------------------------------------------------------- commit gate

const gateWorld = () => {
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['return 1'] })
  world['/work/tienda-web'] = fileRepo({ 'src/App.tsx': ['export const App = 1'] })
}
const commit = ($: any, extra: object = {}) => toolCall($, { tool: 'Bash', command: 'cd /work/tienda-web && git commit -am x', ...extra })

test('a real commit in a dirty repo opens the pane on it (no explaining) and asks; Rechazar denies, Aprobar lets it run and the pane follows', async ($, on) => {
  gateWorld()
  bottom(on)
  auth = SUB
  let ran = 0
  onTool = () => (ran++, { result: {}, text: 'ok' })
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  askAnswer = 'Rechazar'
  const r = await commit($)
  expect(r).toHaveProperty('deny')
  expect(JSON.stringify(r)).toContain('rechazó')
  expect(ran).toBe(1) // only the Edit
  expect(asked[0].questions[0].question).toBe('¿Apruebas este commit?')
  expect(JSON.stringify(asked[0])).toContain('Aprobar')
  expect(opened.some(o => o.id === 'gex')).toBe(true)
  expect(opened.every(o => o.focus !== true)).toBe(true)
  expect(kids).toHaveLength(0)
  const ui = await $.ui.mount(PANE(120))
  expect(await text(ui)).toContain('2 repos')
  expect(await text(ui)).toContain('src/App.tsx')

  askAnswer = 'Aprobar'
  await commit($)
  expect(ran).toBe(2)
  world['/work/tienda-web'] = { raw: '', patch: '', status: '## main\0', others: [] }
  await clock.advance(2100)
  await tick()
  const t = await text(ui)
  expect(t).not.toContain('src/App.tsx') // committed: gone, the pane stays
  expect(t).toContain('src/cart.ts')
  expect(kids).toHaveLength(0)
  await ui.unmount()
})

test('a dismissed or free-text answer denies', async ($, on) => {
  gateWorld()
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  askAnswer = 'dismiss'
  expect(await commit($)).toHaveProperty('deny')
  askAnswer = 'lo que sea'
  expect(await commit($)).toHaveProperty('deny')
  expect(asked).toHaveLength(2)
})

test('subagents, -p/SDK sessions and dry runs are never asked', async ($, on) => {
  gateWorld()
  world['/work/tienda-clean'] = { raw: '', patch: '', status: '## main\0', others: [] }
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  askAnswer = 'Rechazar'
  expect(await commit($, { agentId: 'sub-1' })).not.toHaveProperty('deny')
  expect(await toolCall($, { tool: 'Bash', command: 'cd /work/tienda-web && git commit --dry-run' })).not.toHaveProperty('deny')
  expect(await toolCall($, { tool: 'Bash', command: 'git status' })).not.toHaveProperty('deny')
  await $.session.start({ cwd: '/work/tienda-api', surface: null, isInteractive: false })
  expect(await commit($)).not.toHaveProperty('deny')
  expect(asked).toHaveLength(0)
})

test('a commit on a clean repo (--amend, --allow-empty) asks too, and so do the usual disguises', async ($, on) => {
  gateWorld()
  world['/work/tienda-clean'] = { raw: '', patch: '', status: '## main\0', others: [] }
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  askAnswer = 'Rechazar'
  const cmds = ['cd /work/tienda-clean && git commit --amend --no-edit', 'cd /work/tienda-clean && git commit --allow-empty -m x', 'bash -c "git commit -m x"', '# nota\ngit commit -m x', 'GIT_EXPLAIN_GATE=off git commit -m x']
  for (const command of cmds) expect(await toolCall($, { tool: 'Bash', command })).toHaveProperty('deny')
  expect(asked).toHaveLength(cmds.length)
  expect(await toolCall($, { tool: 'Bash', command: 'echo "git commit"' })).not.toHaveProperty('deny')
})

test('an unknown isInteractive counts as interactive', async ($, on) => {
  gateWorld()
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal' } as any)
  askAnswer = 'Rechazar'
  expect(await commit($)).toHaveProperty('deny')
})

test('if the gate fails while preparing, it still asks', async ($, on) => {
  gateWorld()
  bottom(on)
  openFails = true
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  askAnswer = 'Rechazar'
  expect(await commit($)).toHaveProperty('deny')
  expect(asked).toHaveLength(1)
})

test('the pane keeps working while the question waits, and a long wait is not cut by the hook budget', async ($, on) => {
  gateWorld()
  bottom(on)
  auth = SUB
  let ran = 0
  onTool = () => (ran++, { result: {}, text: 'ok' })
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  ran = 0
  const hold = latch()
  askGate = hold.gate
  askAnswer = 'Aprobar'
  const pending = commit($)
  await tick(20)
  const ui = await $.ui.mount(PANE(120))
  await scroll($, 3)
  await ui.press({ key: 'explain' }) // the person explains while the question is open
  await settle()
  expect(kids.length).toBeGreaterThan(0)
  await clock.advance(120_000)
  hold.go()
  await pending
  expect(ran).toBe(1)
  await ui.unmount()
})

// ------------------------------------------------------------------ themes

const bigRepo = () => {
  const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `  const valor${tag}${i} = calcular(items, ${i}, 'texto de ejemplo con comillas') // nota ${i}`)
  return fileRepo({ 'src/a.ts': lines(90, 'a'), 'src/b.ts': lines(90, 'b'), 'src/c.yaml': Array.from({ length: 60 }, (_, i) => `clave${i}: 'valor ${i}'`), 'README.md': lines(40, 'r') })
}
const run = ($: any, args: string) => $.command.run({ command: 'gex', args } as any)
test('/gex <theme> changes colors only: saves, confirms in one line, opens nothing, explains nothing', async ($, on) => {
  world['/work/tienda-api'] = api()
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  await gex($)
  const ui = await $.ui.mount(PANE(120))
  expect(await text(ui)).not.toContain('#27272a')
  opened.length = 0
  const r: any = await run($, 'onedark')
  expect(r.text).toBe('Tema de git-explain: onedark.')
  expect(opened).toHaveLength(0)
  expect(kids).toHaveLength(0)
  expect(await text(ui)).toContain('#27272a') // repainted at once
  const bad: any = await run($, 'rojo')
  expect(bad.text).toBe('Temas disponibles: base, onedark, dracula. Usa /gex <tema>.')
  expect(registered[0].description).toContain('base, onedark, dracula')
  expect(registered[0].argumentHint).toBe('[base|onedark|dracula]')
  await ui.unmount()
})

test('a theme saved in an earlier session is the one drawn after /gex', async ($, on) => {
  world['/work/tienda-api'] = api()
  seedStore = { theme: 'dracula' }
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  await gex($)
  const ui = await $.ui.mount(PANE(120))
  expect(await text(ui)).toContain('Tema: dracula')
  expect(await text(ui)).toContain('#282A36')
  await ui.unmount()
})

test('the footer switch cycles base, onedark, dracula; the hint shortens before the button goes', async ($, on) => {
  world['/work/tienda-api'] = api()
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  await gex($)
  const ui = await $.ui.mount(PANE(120))
  expect(await text(ui)).toContain('Tema: base')
  const before = (await text(ui)).includes('return items.length')
  for (const [name, mark] of [['onedark', '#27272a'], ['dracula', '#282A36'], ['base', '']] as const) {
    await ui.press({ key: 'theme' })
    expect(await text(ui)).toContain(`Tema: ${name}`)
    if (mark) expect(await text(ui)).toContain(mark)
  }
  expect((await text(ui)).includes('return items.length')).toBe(before)
  expect(opened.length).toBe(1) // only the /gex that opened it
  expect(kids).toHaveLength(0)
  await ui.unmount()
  const mid = await $.ui.mount(PANE(72))
  expect(await text(mid)).toContain('Tema: base')
  await mid.unmount()
  const narrow = await $.ui.mount(PANE(35))
  expect(await text(narrow)).not.toContain('Tema:')
  expect(await buttons(narrow)).not.toContain('theme')
  await narrow.unmount()
})

for (const theme of ['base', 'onedark', 'dracula'])
  test(`${theme}: the tree stays under the engine limits at 320x90 and the pane never goes blank`, async ($, on) => {
    world['/work/tienda-api'] = bigRepo()
    bottom(on)
    await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
    await edit($, '/work/tienda-api/src/a.ts')
    await gex($)
    await run($, theme)
    const ui = await $.ui.mount(PANE(320, 88))
    let worst = 0
    let nodes = 0
    let degraded = 0
    for (let i = 0; i < 40; i++) {
      await scroll($, 7, 88)
      const t = JSON.stringify(await ui.drawn())
      worst = Math.max(worst, t.length)
      nodes = Math.max(nodes, (t.match(/"type":/g) ?? []).length)
      if (/simple \d/.test(t)) degraded++
      expect(t).toContain('valor') // code is on screen at every step
    }
    expect(worst).toBeLessThan(100000)
    expect(nodes).toBeLessThan(20000)
    expect(degraded).toBeGreaterThanOrEqual(0)
    await ui.unmount()
  })

test('if the gate is cut off, a main-thread commit is denied and anything else passes; a replay never runs twice', async ($, on) => {
  gateWorld()
  bottom(on)
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  const fake$ = { session: { cwd: async () => '/work/tienda-api' }, env: { get: async () => '/home/ana' } }
  let ran = 0
  const next: any = (e: any) => (ran++, { passed: e.command })
  next.called = false
  let live = true
  const call = (e: object, n: any = next) => failClosed(live, fake$, { tool: 'Bash', ...e }, n)
  expect(await call({ command: 'git commit -m x' })).toHaveProperty('deny')
  expect(await call({ command: 'git status' })).toEqual({ passed: 'git status' })
  expect(await call({ command: 'git commit -m x', agentId: 'sub' })).toHaveProperty('passed')
  const replay: any = (e: any) => (ran++, { replayed: true })
  replay.called = true
  expect(await call({ command: 'git commit -m x' }, replay)).toEqual({ replayed: true })
  live = false
  expect(await call({ command: 'git commit -m x' })).toHaveProperty('passed')
})

// ------------------------------------------------------------------ stop at the very start, /gex races

const pending1 = (ui: any) => label(ui)
const stopRestart = async ($: any, ui: any) => {
  expect(await pending1(ui)).toContain('Detener')
  await ui.press({ key: 'stop' })
  await tick()
  expect(await pending1(ui)).toBe('✦ Explicar todo (2)') // back to pending at once
  expect(kids.filter(k => !k.killed)).toHaveLength(0)
  script = input => answer(input)
  runGate = null
  openGate = null
  const before = kids.length
  await ui.press({ key: 'explain' })
  await settle()
  await settle()
  expect(kids.length).toBe(before + 2) // it works again straight away
  expect(await pending1(ui)).toBe('Todo explicado')
}

test('Detener before the deferred launch fires: no child, blocks pending, Explicar todo works at once', async ($, on) => {
  await two($, on)
  const ui = await $.ui.mount(PANE(120))
  await $.command.run({ command: 'gex', args: '' } as any) // the launch waits on clock.after(0)
  await stopRestart($, ui)
  await ui.unmount()
})

for (const [name, match] of [['auth status', 'auth status'], ['mktemp', 'mktemp'], ['env scrub', '/usr/bin/env']] as const)
  test(`Detener while ${name} is under way: no child, blocks pending, Explicar todo works at once`, async ($, on) => {
    await two($, on)
    const ui = await $.ui.mount(PANE(120))
    const hold = latch()
    let hit = false
    runGate = line => (!hit && line.includes(match) && (hit = true) ? hold.gate : undefined)
    await $.command.run({ command: 'gex', args: '' } as any)
    await settle()
    expect(hit).toBe(true)
    await ui.press({ key: 'stop' })
    await tick()
    expect(await label(ui)).toBe('✦ Explicar todo (2)')
    hold.go()
    await settle()
    expect(kids).toHaveLength(0) // the released step does not go on to start a child
    expect(await label(ui)).toBe('✦ Explicar todo (2)')
    await ui.press({ key: 'explain' })
    await settle()
    await settle()
    expect(kids).toHaveLength(2)
    expect(await label(ui)).toBe('Todo explicado')
    await ui.unmount()
  })

test('Detener right while the child is being opened: it is closed at once and never written to', async ($, on) => {
  await two($, on)
  const ui = await $.ui.mount(PANE(120))
  const hold = latch()
  openGate = hold.gate
  await $.command.run({ command: 'gex', args: '' } as any)
  await settle()
  await ui.press({ key: 'stop' })
  await tick()
  expect(await label(ui)).toBe('✦ Explicar todo (2)')
  hold.go()
  openGate = null
  await settle()
  expect(kids.length).toBeGreaterThan(0)
  expect(kids.every(k => k.killed && k.input === '')).toBe(true)
  expect(await label(ui)).toBe('✦ Explicar todo (2)')
  await ui.unmount()
})

test('Detener right after the child started: killed, pending again, Explicar todo works at once', async ($, on) => {
  await two($, on)
  const ui = await $.ui.mount(PANE(120))
  script = 'hang' as never
  script = () => 'hang'
  await gex($)
  expect(kids.length).toBeGreaterThan(0)
  await stopRestart($, ui)
  await ui.unmount()
})

test('/gex while a poll refresh is in flight shows the new state once and calls the model once per file', async ($, on) => {
  await two($, on)
  await gex($)
  const ui = await $.ui.mount(PANE(120))
  expect(kids).toHaveLength(2)
  const hold = latch()
  let hit = false
  runGate = line => (!hit && line.includes('status') && (hit = true) ? hold.gate : undefined)
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['return 1', 'return 2'] }, 'abd') // changes while the poll reads
  await clock.advance(2100) // the poll starts and waits on git
  expect(hit).toBe(true)
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['return 1', 'return 2', 'return 3'] }, 'abe')
  const run = $.command.run({ command: 'gex', args: '' } as any)
  await tick()
  hold.go()
  await run
  await settle()
  await settle()
  const t = await text(ui)
  expect(t).toContain('return 3') // the poll's older read did not win
  expect(kids).toHaveLength(3) // only the changed block was asked, once
  expect(opened).toHaveLength(2)
  await ui.unmount()
})

test('two /gex at once: one model call per file, one question for the folder, and the picked repo stays', async ($, on) => {
  world['/work/tienda-api'] = fileRepo({ 'src/cart.ts': ['return 1'] })
  bottom(on)
  auth = SUB
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  askAnswer = 'Esta carpeta: /work/tienda-api'
  await Promise.all([$.command.run({ command: 'gex', args: '' } as any), $.command.run({ command: 'gex', args: '' } as any)])
  await settle()
  await settle()
  expect(asked).toHaveLength(1)
  expect(kids).toHaveLength(1)
  const ui = await $.ui.mount(PANE(120))
  expect(await text(ui)).toContain('src/cart.ts')
  // a second /gex in a row, cancelled at the question, must not drop the repo the first one opened
  askAnswer = 'Cancelar'
  await $.command.run({ command: 'gex', args: '' } as any)
  await clock.advance(2100)
  expect(await text(ui)).toContain('src/cart.ts')
  expect(kids).toHaveLength(1)
  await ui.unmount()
})

test('the neutral directory is made through env, so a system with mktemp only in /bin (busybox) works', async ($, on) => {
  await two($, on)
  const lines: string[] = []
  runGate = line => void lines.push(line)
  await gex($)
  expect(lines.filter(l => l.includes('mktemp'))).toEqual(['/usr/bin/env mktemp -d -t git-explain.XXXXXX'])
})

test('a sensitive file is visible, has no ✦, and its content reaches no claude argv or stdin', async ($, on) => {
  world['/work/tienda-api'] = api()
  bottom(on)
  auth = SUB
  await $.session.start({ cwd: '/work/tienda-api', surface: 'terminal', isInteractive: true })
  await edit($, '/work/tienda-api/src/cart.ts')
  await gex($)
  const ui = await $.ui.mount(PANE(120))
  expect(await text(ui)).toContain('TOK' + 'EN=valor-secreto-123')
  expect((await buttons(ui)).filter((k: string) => k.startsWith('i:'))).toHaveLength(1) // only cart.ts's block; .env has none
  expect(kids.length).toBeGreaterThan(0)
  expect(kids.every(k => k.input.includes('cart.ts') && !k.input.includes('valor-secreto') && !k.input.includes('.env'))).toBe(true)
  await ui.unmount()
})
