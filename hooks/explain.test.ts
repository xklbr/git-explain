import { expect, test } from 'claude-code/testing'
import { explainBlocks, haltedReason, PROMPT_VERSION, redact, redactLines, resetExplainState, validate } from './explain'
import type { BlockResult, ExplainItem, FileResult, Host, Prep } from './explain'
import { findBlocks, makeFile } from './git'
import type { FileDiff } from './git'

// ---------------------------------------------------------------- fixtures (invented data)

const patch = (path: string, hunk: string) => `a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n${hunk}\n`
const file = (path: string, hunk: string): FileDiff => makeFile('/repo', { s: 'M', old: null, path, submodule: false }, patch(path, hunk))
const item = (f: FileDiff): ExplainItem => ({ repo: '/repo', file: f, blocks: f.blocks })

const SERVICE = file('src/orders.service.ts', ['@@ -10,3 +10,7 @@ class OrdersService {', '   async list() {', "+    const rows = await this.repo.query('select id from orders')", "+    this.log.info('orders', rows.length)", '+    return rows', '   }'].join('\n'))
const DTO = file('src/order.dto.ts', ['@@ -1,3 +1,8 @@', ' export class OrderDto {', '+  @IsString()', '+  @MaxLength(40)', '+  customer: string', '+  @IsInt()', '+  total: number', ' }'].join('\n'))
const REMOVED = file('src/legacy.ts', ['@@ -5,5 +5,2 @@', ' function keep() {}', '-function oldA() { return 1 }', '-function oldB() { return 2 }', '-function oldC() { return 3 }', ' function tail() {}'].join('\n'))
// A third file with real additions: deletion-only runs get no block, so REMOVED cannot be the third call.
const THIRD = file('src/third.ts', ['@@ -1,2 +1,4 @@', ' export const a = 1', '+export const b = 2', '+export const c = 3', ' export const d = 4'].join('\n'))
const IMPORTS = file('src/imports.ts', ['@@ -1,2 +1,3 @@', " import a from 'a'", "+import b from 'b'", ' const x = 1'].join('\n'))

type Call = { argv: readonly string[]; input: string; killed: boolean }
type Out = string[] | 'hang' | { lines: string[]; wait: Promise<void> }
type Script = (input: string, n: number) => Out

const groupsFor = (input: string) =>
  input.split('=== BLOQUE').slice(1).map(sec => {
    const ids = [...sec.matchAll(/^\[L(\d+)\]/gm)].map(m => Number(m[1]))
    return { from: Math.min(...ids), to: Math.max(...ids), what: 'Hace algo.', why: 'Por una razón.', why_inferred: true }
  })
const ok = (groups: unknown[], extra: object[] = []) => [
  JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', isUsingOverage: false } }),
  ...extra.map(e => JSON.stringify(e)),
  JSON.stringify({ type: 'result', is_error: false, structured_output: { groups } }),
]
const overage = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', isUsingOverage: true } })

function host(script: Script = input => ok(groupsFor(input)), o: { auth?: object; messages?: unknown[]; store?: Map<string, unknown>; session?: string; unsafePath?: boolean; resolved?: string } = {}) {
  const calls: Call[] = []
  const kids = new Map<Call, { out: Out | null; pieces: string[]; wake: (() => void) | null; wait: Promise<void> | null }>()
  const runs: (readonly string[])[] = []
  const timers: (() => void)[] = []
  const store = o.store ?? new Map<string, unknown>()
  const h: Host = {
    process: {
      open: async req => {
        const call: Call = { argv: req.argv, input: '', killed: false }
        calls.push(call)
        kids.set(call, { out: null, pieces: [], wake: null, wait: null })
        return { token: call }
      },
      send: async ({ token, text }) => {
        const call = token as Call
        call.input += text
        const kid = kids.get(call)!
        const out = script(call.input, calls.indexOf(call) + 1)
        kid.out = out
        kid.wait = typeof out === 'object' && 'wait' in out ? out.wait : null
        kid.pieces = out === 'hang' ? [] : (Array.isArray(out) ? out : out.lines).map(l => l + '\n')
      },
      end: async () => {},
      read: async ({ token }) => {
        const call = token as Call
        const kid = kids.get(call)!
        if (kid.wait && kid.pieces.length) await kid.wait
        if (call.killed) throw new Error('closed')
        if (kid.pieces.length) return { stream: 'stdout' as const, text: kid.pieces.shift()! }
        if (kid.out !== 'hang') return { exit: { code: 0 } }
        await new Promise<void>(r => (kid.wake = r)) // a child that never answers: only a kill ends it
        throw new Error('closed')
      },
      close: async ({ token }) => {
        const call = token as Call
        call.killed = true
        kids.get(call)?.wake?.()
      },
      run: async argv => {
        runs.push(argv)
        const a = argv.join(' ')
        if (a === '/usr/bin/env') return { exitCode: 0, stdout: 'PATH=/bin\nANTHROPIC_' + 'API_KEY=a' + 'bc\nCLAUDE_CODE_USE_BEDROCK=1\nHOME=/h\n', stderr: '' }
        if (argv[0] === '/bin/sh') return { exitCode: o.unsafePath ? 1 : 0, stdout: o.resolved ?? argv.at(-2)!.replace('/repo/', ''), stderr: '' } // the symlink / outside-the-repo check
        if (a.includes('mktemp')) return { exitCode: 0, stdout: '/tmp/ge-test\n', stderr: '' }
        if (a.includes('auth status')) return { exitCode: 0, stdout: JSON.stringify(o.auth ?? { authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' }), stderr: '' }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    },
    fs: { read: async () => Promise.reject(new Error('no file')) },
    session: { id: async () => o.session ?? 's1', messages: async a => (a?.agentId ? [] : ((o.messages ?? []) as never)) },
    clock: { after: (_ms, fn) => (timers.push(fn), { cancel: () => void timers.splice(timers.indexOf(fn), 1) }) },
    store: { get: async k => store.get(k), set: async (k, v) => void store.set(k, v) },
  }
  return { h, calls, runs, store, timers }
}

const collect = () => {
  const got: FileResult[] = []
  return { got, onResult: (r: FileResult) => got.push(r) }
}
const only = (r: FileResult, i = 0) => Object.values(r.blocks)[i]!

// ---------------------------------------------------------------- tests

test('redact masks every pattern', () => {
  resetExplainState()
  const cases: [string, string][] = [
    ['-----BEG' + 'IN RSA PRIVATE KEY-----\nMIIabc\n-----EN' + 'D RSA PRIVATE KEY-----', 'MIIabc'],
    ['-----BEG' + 'IN PRIVATE KEY-----\nunterminated key body', 'unterminated'],
    ['x sk-a' + 'nt-api03-abcdefghijklmnop y', 'abcdefghijklmnop'],
    ['k = sk' + '-abcdefghijklmnopqrstuvwx', 'abcdefghijklmnopqrstuvwx'],
    ['gh' + 'p_abcdefghijklmnopqrstuvwxyz0123456789', 'abcdefghijklmnopqrstuvwxyz'],
    ['github' + '_pat_abcdefghijklmnopqrstuvwxyz0123456789', 'abcdefghijklmnopqrstuvwxyz'],
    ['AKI' + 'AABCDEFGHIJKLMNOP', 'ABCDEFGHIJKLMNOP'],
    ['xo' + 'xb-1234567890-abcdef', '1234567890'],
    ['AIz' + 'aSyA-abcdefghijklmnopqrstuvwxyz012345', 'abcdefghijklmnop'],
    ['gl' + 'pat-abcdefghijklmnopqrst', 'abcdefghijklmnopqrst'],
    ['ey' + 'JhbGciOiJIUzI1NiJ9.ey' + 'JzdWIiOiIxMjM0NTY3ODkw.abcdefghijklmnop', 'eyJzdWIi'],
    ['Authorization: Bear' + 'er abcdefghijkl' + 'mnopqrstuvwxyz', 'abcdefghijklmnopqrstuvwxyz'],
    ['const api' + 'Key = "plain' + 'value1234"', 'plain' + 'value1234'],
    ["pass" + "word: 'hunter2" + "hunter2'", 'hunter2' + 'hunter2'],
    ['TOK' + 'EN=abcdefgh12345678', 'abcdefgh12345678'],
  ]
  for (const [text, secret] of cases) {
    const r = redact(text)
    expect(r).toContain('[REDACTADO]')
    expect(r.includes(secret)).toBe(false)
  }
  expect(redact('const total = a + b // nothing secret')).toBe('const total = a + b // nothing secret')
  expect(redact('token: short')).toBe('token: short') // under 8 chars: not a credential
})

test('API-key auth makes zero model calls', async () => {
  resetExplainState()
  const { h, calls, runs } = host(undefined, { auth: { authMethod: 'apiKey', apiProvider: 'firstParty' } })
  const { got, onResult } = collect()
  const sum = await explainBlocks(h, [item(SERVICE)], { onResult })
  expect(calls).toHaveLength(0)
  expect(got).toHaveLength(0)
  expect(sum.refused).toContain('no usa tu suscripción')
  expect(runs.some(r => r.join(' ').includes('auth status'))).toBe(true)
  resetExplainState()
  const bedrock = host(undefined, { auth: { authMethod: 'claude.ai', apiProvider: 'bedrock' } })
  expect((await explainBlocks(bedrock.h, [item(SERVICE)])).refused).toContain('no usa tu suscripción')
  expect(bedrock.calls).toHaveLength(0)
})

test('the call strips ANTHROPIC_*/CLAUDE_CODE_USE_* with env -u and keeps the flags', async () => {
  resetExplainState()
  const { h, calls } = host()
  await explainBlocks(h, [item(SERVICE)])
  expect(calls).toHaveLength(1)
  const a = calls[0]!.argv
  expect(a.slice(0, 5)).toEqual(['/usr/bin/env', '-u', 'ANTHROPIC_API_KEY', '-u', 'CLAUDE_CODE_USE_BEDROCK'])
  for (const f of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence', '--verbose', '--json-schema']) expect(a).toContain(f)
  expect(a[a.indexOf('--tools') + 1]).toBe('')
  expect(a[a.indexOf('--model') + 1]).toBe('sonnet')
  expect(a[a.indexOf('--output-format') + 1]).toBe('stream-json')
})

test('one call per file with all its blocks; results arrive per file; groups map to file lines', async () => {
  resetExplainState()
  const { h, calls } = host()
  const { got, onResult } = collect()
  const two = file('src/two.ts', ['@@ -1,9 +1,10 @@', ' a1', ' a2', ' a3', '+const first = compute(1)', ' b1', ' b2', ' b3', ' b4', ' b5', ' b6', '+const second = compute(2)', ' c1'].join('\n'))
  expect(two.blocks).toHaveLength(2)
  const sum = await explainBlocks(h, [item(SERVICE), item(two), item(DTO)], { onResult })
  expect(calls).toHaveLength(3)
  expect(calls.filter(c => c.input.includes('src/two.ts'))[0]!.input.match(/=== BLOQUE/g)).toHaveLength(2)
  expect(got.map(g => g.path).sort()).toEqual(['src/order.dto.ts', 'src/orders.service.ts', 'src/two.ts'])
  const svc = only(got.find(g => g.path === 'src/orders.service.ts')!)
  expect(svc.ok && svc.groups).toEqual([{ from: SERVICE.blocks[0]!.from, to: SERVICE.blocks[0]!.to, what: 'Hace algo.', why: 'Por una razón.', inferred: true }])
  expect(sum).toEqual({ halted: null, refused: null, aborted: false, pending: 0 })
})

test('secrets, in diff, code, evidence and path, never reach stdin', async () => {
  resetExplainState()
  const bad = file('src/cfg.ts', ['@@ -1,2 +1,4 @@', ' const a = 1', '+const api' + 'Key = "plain' + 'value1234"', "+const gh = 'gh" + "p_abcdefghijklmnopqrstuvwxyz0123456789'", ' const b = 2'].join('\n'))
  const msgs = [
    { role: 'user', text: 'usa el token sk' + '-abcdefghijklmnopqrstuvwx', toolUses: [] },
    { role: 'assistant', text: 'Bear' + 'er abcdefghijkl' + 'mnopqrstuvwxyz listo', toolUses: [{ tool: 'Edit', input: { file_path: '/repo/src/cfg.ts', old_string: '', new_string: 'const api' + 'Key = "plain' + 'value1234"' } }] },
  ]
  const { h, calls } = host(undefined, { messages: msgs })
  h.fs.read = async () => 'x\n'.repeat(5) + 'pass' + 'word = "hunter2' + 'hunter2"\n'
  await explainBlocks(h, [item(bad)])
  expect(calls).toHaveLength(1)
  const input = calls[0]!.input
  for (const s of ['plain' + 'value1234', 'gh' + 'p_abcdefghijklmnop', 'sk' + '-abcdefghijklmnop', 'Bear' + 'er abcdefghij', 'hunter2' + 'hunter2']) expect(input.includes(s)).toBe(false)
  expect(input).toContain('[REDACTADO]')
})

test('blocked files (sensitive, lockfile, docs, catalogs) never reach a call', async () => {
  resetExplainState()
  const { h, calls } = host()
  const { got, onResult } = collect()
  const mk = (p: string) => {
    const f = file('src/ok.ts', ['@@ -1,2 +1,3 @@', ' a', '+const secretValue = compute(9)', ' b'].join('\n'))
    return { ...item(f), file: { ...f, path: p } }
  }
  const paths = ['.env', 'config/secrets.json', 'pnpm-lock.yaml', 'README.md', 'locales/es.json']
  const sum = await explainBlocks(h, paths.map(mk), { onResult })
  expect(calls).toHaveLength(0)
  expect(got).toHaveLength(5)
  for (const g of got) expect(only(g)).toMatchObject({ ok: false, retry: false })
  expect(sum.refused).toBeNull()
})

test('invalid groups are dropped or clamped; a block left without a group fails (retry) and is never faked', async () => {
  resetExplainState()
  const two = file('src/two.ts', ['@@ -1,9 +1,10 @@', ' a1', ' a2', ' a3', '+const first = compute(1)', '+const more = compute(5)', ' b1', ' b2', ' b3', ' b4', ' b5', ' b6', '+const second = compute(2)', ' c1'].join('\n'))
  const [b1, b2] = two.blocks
  const preps = [b1!, b2!].map(block => ({ block, win: two.lines.slice(block.from, block.to + 1), ev: '', near: '', hasEv: false, ids: Array.from({ length: block.to - block.from + 1 }, (_, i) => block.from + i) })) as unknown as Prep[]
  // ids: 1,2 = block 1; 3 = block 2
  const g = (from: unknown, to: unknown, what = 'w', why = 'y') => ({ from, to, what, why, why_inferred: false })
  const r = validate({ groups: [g(1, 1), g(1, 2) /* overlaps: trimmed to 2..2 */, g(99, 100), g('L3', 3), g(0, 2), g(3, 3, '', 'y'), 'junk', g(2, 3)] }, preps)
  const r1 = r[b1!.id] as Extract<BlockResult, { ok: true }>
  expect(r1.groups.map(x => [x.from, x.to])).toEqual([[b1!.from, b1!.from], [b1!.to, b1!.to]])
  expect(r[b2!.id]).toMatchObject({ ok: true })
  // clamp across blocks: 2..3 starts in block 1, so it stops at the block's end
  const c = validate({ groups: [g(2, 3)] }, preps)
  expect((c[b1!.id] as Extract<BlockResult, { ok: true }>).groups[0]).toMatchObject({ from: b1!.to, to: b1!.to })
  expect(c[b2!.id]).toMatchObject({ ok: false, retry: true })
  expect(validate(null, preps)[b1!.id]).toMatchObject({ ok: false, retry: true })
  expect(validate({ groups: [g(1, 1e9)] }, preps)[b1!.id]).toMatchObject({ ok: true })
})

test('evidence from Edit/Write in the session and its subagents; without evidence the reason counts as inferred', async () => {
  resetExplainState()
  const edit = (path: string, text: string) => ({ tool: 'Edit', input: { file_path: path, old_string: 'x', new_string: text } })
  const msgs = [
    { role: 'user', text: 'Agrega el log de pedidos para depurar el timeout', toolUses: [] },
    { role: 'assistant', text: 'Añado el log.', toolUses: [{ tool: 'Agent', input: {}, agentId: 'sub1' }, edit('/repo/src/order.dto.ts', '@IsString()\n@MaxLength(40)\ncustomer: string')] },
  ]
  const sub = [
    { role: 'user', text: 'Consulta que lee los pedidos', toolUses: [] },
    { role: 'assistant', text: 'Hecho.', toolUses: [{ tool: 'MultiEdit', input: { file_path: '/repo/src/orders.service.ts', edits: [{ old_string: 'a', new_string: "const rows = await this.repo.query('select id from orders')" }] } }] },
  ]
  const { h, calls } = host(input => ok(groupsFor(input).map(g => ({ ...g, why_inferred: false }))), { messages: msgs })
  h.session.messages = async a => (a?.agentId === 'sub1' ? (sub as never) : (msgs as never))
  const { got, onResult } = collect()
  await explainBlocks(h, [item(SERVICE), item(DTO), item(file('src/none.ts', ['@@ -1,2 +1,3 @@', ' a', '+const brandNew = compute(7)', ' b'].join('\n')))], { onResult })
  expect(calls.find(c => c.input.includes('orders.service'))!.input).toContain('Consulta que lee los pedidos')
  expect(calls.find(c => c.input.includes('order.dto'))!.input).toContain('depurar el timeout')
  const inferred = (p: string) => {
    const r = only(got.find(g => g.path === p)!)
    return r.ok && r.groups[0]!.inferred
  }
  expect(inferred('src/order.dto.ts')).toBe(false)
  expect(inferred('src/orders.service.ts')).toBe(false)
  expect(inferred('src/none.ts')).toBe(true)
})

test('cache: an unchanged block is never asked again, even when its line numbers move; a new prompt version asks again', async () => {
  resetExplainState()
  const store = new Map<string, unknown>()
  const first = host(undefined, { store })
  await explainBlocks(first.h, [item(SERVICE)])
  expect(first.calls).toHaveLength(1)
  // same content, different position: a hunk further down
  const moved = file('src/orders.service.ts', ['@@ -48,5 +48,9 @@ class OrdersService {', '   // up', '   // up2', '   async list() {', "+    const rows = await this.repo.query('select id from orders')", "+    this.log.info('orders', rows.length)", '+    return rows', '   }'].join('\n'))
  expect(moved.blocks[0]!.id).toBe(SERVICE.blocks[0]!.id)
  expect(moved.blocks[0]!.from).toBe(SERVICE.blocks[0]!.from + 2)
  const second = host(undefined, { store })
  const { got, onResult } = collect()
  const sum = await explainBlocks(second.h, [item(SERVICE), item(moved)], { onResult })
  expect(second.calls).toHaveLength(0)
  expect(second.runs).toHaveLength(0) // not even `claude auth status`
  expect(sum).toEqual({ halted: null, refused: null, aborted: false, pending: 0 })
  expect(got.every(g => only(g).ok && (only(g) as { cached: boolean }).cached)).toBe(true)
  for (const [g, f] of [[got[0]!, SERVICE], [got[1]!, moved]] as const) {
    const r = only(g)
    expect(r.ok && [r.groups[0]!.from, r.groups[0]!.to]).toEqual([f.blocks[0]!.from, f.blocks[0]!.to])
  }
  const stored = store.get('explain-cache') as { v: string }
  expect(stored.v).toBe(PROMPT_VERSION)
  stored.v = 'old'
  const third = host(undefined, { store })
  await explainBlocks(third.h, [item(SERVICE)])
  expect(third.calls).toHaveLength(1)
})

test('a failed block is not cached and can be retried', async () => {
  resetExplainState()
  const store = new Map<string, unknown>()
  const bad = host(() => ok([]), { store })
  const { got, onResult } = collect()
  await explainBlocks(bad.h, [item(SERVICE)], { onResult })
  expect(only(got[0]!)).toMatchObject({ ok: false, retry: true })
  const good = host(undefined, { store })
  await explainBlocks(good.h, [item(SERVICE)])
  expect(good.calls).toHaveLength(1)
})

test('overage mid-stream kills every running call, discards, and halts the session', async () => {
  resetExplainState()
  const { h, calls } = host((input, n) => (n === 2 ? [overage, ...ok(groupsFor(input))] : 'hang'))
  const { got, onResult } = collect()
  const sum = await explainBlocks(h, [item(SERVICE), item(DTO), item(THIRD)], { onResult })
  expect(calls).toHaveLength(3)
  expect(calls.every(c => c.killed)).toBe(true)
  expect(got).toHaveLength(0) // nothing from the overage call, nothing from the killed ones
  expect(sum.halted).toContain('crédito extra')
  expect(haltedReason()).toContain('crédito extra')
  const again = host()
  const sum2 = await explainBlocks(again.h, [item(DTO)])
  expect(again.calls).toHaveLength(0)
  expect(sum2.halted).toContain('crédito extra')
})

test('overage after other calls had finished keeps what already arrived', async () => {
  resetExplainState()
  let release!: () => void
  const wait = new Promise<void>(r => (release = r))
  const { h } = host((input, n) => (n === 1 ? ok(groupsFor(input)) : n === 2 ? 'hang' : { lines: [overage], wait }))
  const { got, onResult } = collect()
  // the pool starts 3 at once: the first answers at once; the third raises overage only after that, while the second hangs
  const sum = await explainBlocks(h, [item(SERVICE), item(DTO), item(THIRD)], { onResult: r => (onResult(r), release()) })
  expect(got.map(g => g.path)).toEqual(['src/orders.service.ts'])
  expect(sum.halted).not.toBeNull()
})

test('Detener (abort) kills the children and keeps the partials', async () => {
  resetExplainState()
  const ctl = new AbortController()
  const { h, calls } = host((input, n) => (n === 1 ? ok(groupsFor(input)) : 'hang'))
  const { got, onResult } = collect()
  const run = explainBlocks(h, [item(SERVICE), item(DTO)], { signal: ctl.signal, onResult: r => (onResult(r), ctl.abort()) })
  const sum = await run
  expect(got).toHaveLength(1)
  expect(calls[1]!.killed).toBe(true)
  expect(sum.aborted).toBe(true)
  expect(sum.halted).toBeNull() // Detener is not a halt: the next run may call again
  const again = host()
  await explainBlocks(again.h, [item(DTO)])
  expect(again.calls).toHaveLength(1)
})

test('a rejected rate-limit status refuses the next start', async () => {
  resetExplainState()
  const rejected = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', isUsingOverage: false } })
  const { h } = host(() => [rejected, JSON.stringify({ type: 'result', is_error: true, result: 'limit' })])
  const { got, onResult } = collect()
  await explainBlocks(h, [item(SERVICE)], { onResult })
  expect(only(got[0]!)).toMatchObject({ ok: false })
  const next = host()
  const sum = await explainBlocks(next.h, [item(DTO)])
  expect(next.calls).toHaveLength(0)
  expect(sum.refused).toContain('rechazó')
})

test('a file over the input cap is split at block boundaries into several calls', async () => {
  resetExplainState()
  const big = 'x'.repeat(1500) // lines are shown cut at 2000 characters, so a 30k block is 20 lines
  const hunk = ['@@ -1,40 +1,43 @@']
  for (let i = 0; i < 3; i++) {
    hunk.push(' c1', ' c2', ' c3', ' c4', ' c5', ' c6', ' c7', ' c8', ' c9', ' c10')
    for (let k = 0; k < 20; k++) hunk.push(`+const v${i}_${k} = "${big}"`)
  }
  const f = file('src/huge.ts', hunk.join('\n'))
  expect(f.blocks).toHaveLength(3)
  const { h, calls } = host()
  const { got, onResult } = collect()
  await explainBlocks(h, [item(f)], { onResult })
  expect(calls.length).toBe(2) // 30k + 30k fit; the third goes to a second call
  expect(got.flatMap(g => Object.keys(g.blocks))).toHaveLength(3)
  for (const c of calls) expect(c.input.length).toBeLessThan(80_000)
})

test('a call that never answers is killed by the timeout and reported (retry possible)', async () => {
  resetExplainState()
  const { h, calls, timers } = host(() => 'hang')
  const { got, onResult } = collect()
  const run = explainBlocks(h, [item(SERVICE)], { onResult })
  while (!calls.length || !timers.length) await Promise.resolve() // let the call start
  timers[0]!()
  const sum = await run
  expect(calls[0]!.killed).toBe(true)
  expect(only(got[0]!)).toMatchObject({ ok: false, retry: true })
  expect((only(got[0]!) as { error: string }).error).toContain('no respondió')
  expect(sum.halted).toBeNull()
})

const PEM = ['-----BEG' + 'IN PRIVATE KEY-----', ...Array.from({ length: 30 }, (_, i) => 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC' + String(i).padStart(2, '0') + 'abcdefghij'), '-----EN' + 'D PRIVATE KEY-----']
const BODY = PEM[15]!

test('redaction runs before cutting: a key cut by the 1500-char limit, a PEM whose BEGIN is far above, a changed line inside a PEM', async () => {
  resetExplainState()
  const key = PEM.join('\n')
  const msgs = [
    { role: 'user', text: 'a'.repeat(1400) + '\n' + key, toolUses: [] },
    { role: 'assistant', text: 'ok', toolUses: [{ tool: 'Edit', input: { file_path: '/repo/src/keys.ts', old_string: '', new_string: 'const marker = compute(7)' } }] },
  ]
  const f = file('src/keys.ts', ['@@ -40,3 +40,4 @@', ' keep1', `+${BODY}`, '+const marker = compute(7)', ' keep2'].join('\n'))
  const { h, calls } = host(undefined, { messages: msgs })
  // the file holds the whole PEM; BEGIN sits more than 20 lines above the change; the line count must survive the masking
  const lines = Array.from({ length: 39 }, () => 'filler')
  h.fs.read = async () => [...lines, ...PEM, 'tail'].join('\n')
  await explainBlocks(h, [item(f)])
  const input = calls[0]!.input
  expect(input.includes('MIIEvQIBADANBgkq')).toBe(false)
  expect(input).toContain('[REDACTADO]')
  expect(input).toContain('compute(7)')
})

test('redactLines keeps the line count; a lone base64 body line is masked', () => {
  const text = ['a', ...PEM, 'b'].join('\n')
  expect(redactLines(text).split('\n')).toHaveLength(text.split('\n').length)
  expect(redactLines(text).includes('MIIEvQ')).toBe(false)
  expect(redact(BODY)).toBe('[REDACTADO]')
  expect(redact('const x = 1')).toBe('const x = 1')
})

test('the overage halt survives a reload of the plugin, for the same session only', async () => {
  resetExplainState()
  const store = new Map<string, unknown>()
  const first = host(() => [overage], { store })
  const s1 = await explainBlocks(first.h, [item(SERVICE)])
  expect(s1.halted).toContain('crédito extra')
  resetExplainState() // a reload: the module forgets everything
  const second = host(undefined, { store })
  const s2 = await explainBlocks(second.h, [item(DTO)])
  expect(second.calls).toHaveLength(0)
  expect(s2.halted).toContain('crédito extra')
  resetExplainState()
  const other = host(undefined, { store, session: 'another' })
  await explainBlocks(other.h, [item(DTO)])
  expect(other.calls).toHaveLength(1)
})

// ---------------------------------------------------------------- credential redaction, symlinks, mktemp, early Detener
// Every fake secret is invented and built by concatenation, so no scanner reads it as a real credential.

const J = (...p: string[]) => p.join('')
const HIDE = '[REDACTADO]'

test('redact hides key/secret/token/password names in env, YAML, JSON and code, URLs with credentials, flags and vendor prefixes', () => {
  const body = J('fake', 'value', '1234')
  const cases: [string, string][] = [
    [J('SECRET_', 'KEY=', body), body],
    [J('JWT_SECRET_', 'KEY = "', body, '"'), body],
    [J('PRIVATE_', 'KEY=', body), body],
    [J('STRIPE_', 'KEY=', body), body],
    [J('db_pass', 'word: ', body), body],
    [J('  "client_', 'secret": "', body, '"'), body],
    [J('const my', 'Token = "', body, '"'), body],
    [J('password', ' = "x"'), '"x"'],
    [J('pass', 'word: "ab"'), '"ab"'],
    [J('postgres://', 'user:', 'hunter', 'x@db.local/app'), J('hunter', 'x')],
    [J('run --pass', 'word ', 'abc'), 'abc'],
    [J('run --pass', 'word=', 'abc'), 'abc'],
    [J('run --pass', 'word "a b c"'), 'a b c'],
    [J('sk_', 'live_', 'FAKEFAKEFAKEFAKE1234'), 'FAKEFAKEFAKEFAKE1234'],
    [J('sk-', 'proj-', 'FAKE_FAKE-FAKEFAKEFAKE1234'), 'FAKE_FAKE-FAKEFAKEFAKE1234'],
    [J('AS', 'IA', 'FAKEFAKEFAKE1234'), 'FAKEFAKEFAKE1234'],
    [J('np', 'm_', 'FAKEFAKEFAKEFAKEFAKE1234'), 'FAKEFAKEFAKEFAKEFAKE1234'],
    [J('h', 'f_', 'FAKEFAKEFAKEFAKEFAKEFAKEFAKE1234'), 'FAKEFAKEFAKEFAKEFAKEFAKE1234'],
    [J('ya', '29.', 'FAKEFAKEFAKEFAKEFAKE1234'), 'FAKEFAKEFAKEFAKEFAKE1234'],
  ]
  for (const [text, secret] of cases) {
    const r = redact(text)
    expect(r.includes(secret)).toBe(false)
    expect(r).toContain(HIDE)
  }
})

test('redact leaves ordinary code readable', () => {
  for (const code of [
    'const key = item.id',
    'type K = keyof T',
    'tokenCount = 3',
    'password: string',
    'password?: string',
    'getPassword()',
    'const t = getToken()',
    'const token = req.headers.authorization',
    'const secret = process.env.APP_SECRET',
    'if (password === other) {}',
    'const cb = token => run(token)',
    'https://example.com/path/to/page',
    'git@github.com:owner/repo.git',
    'run --password-stdin',
    'run --token-count 3',
    'for (const [key, value] of entries) {}',
  ])
    expect(redact(code)).toBe(code)
})

test('redaction has no catastrophic backtracking on long hostile lines', () => {
  const t = Date.now()
  for (const line of ['a'.repeat(200_000), 'password'.repeat(20_000), '--token '.repeat(20_000), J('x:', '/'.repeat(100_000)), 'a_'.repeat(100_000) + 'KEY', J('"', 'token', '"', ' '.repeat(100_000))]) redact(line)
  expect(Date.now() - t).toBeLessThan(5000)
})

test('secrets are masked before anything is cut (a name+value pair reaches stdin masked)', async () => {
  resetExplainState()
  const f = file('src/env.ts', ['@@ -1,2 +1,3 @@', ' a', `+${J('JWT_SECRET_', 'KEY=', 'fakevalue1234')}`, '+const total = 1', ' b'].join('\n'))
  const { h, calls } = host()
  await explainBlocks(h, [item(f)])
  expect(calls[0]!.input.includes('fakevalue1234')).toBe(false)
  expect(calls[0]!.input).toContain('const total = 1')
})

test('nearby code is not read when the file is a symlink or sits behind a directory that leaves the repo; a plain file is read', async () => {
  for (const unsafePath of [true, false]) {
    resetExplainState()
    const { h, calls, runs } = host(undefined, { unsafePath })
    const reads: string[] = []
    h.fs.read = async p => (reads.push(p), 'line\n'.repeat(30) + 'NEARBYMARKER')
    await explainBlocks(h, [item(SERVICE)])
    expect(calls).toHaveLength(1) // the explanation itself still happens
    expect(reads).toHaveLength(unsafePath ? 0 : 1)
    if (unsafePath) expect(calls[0]!.input.includes('NEARBYMARKER')).toBe(false)
    const check = runs.find(r => r[0] === '/bin/sh')!
    expect(check.slice(-2)).toEqual(['/repo/src/orders.service.ts', '/repo'])
    expect(check.join(' ')).toContain('-L')
    expect(check.join(' ')).toContain('pwd -P')
  }
})

test('the temp dir is made with an XXXXXX template that works on macOS and GNU', async () => {
  resetExplainState()
  const { h, runs } = host()
  await explainBlocks(h, [item(SERVICE)])
  const mk = runs.find(r => r.join(' ').includes('mktemp'))!
  expect(mk.at(-1)).toMatch(/XXXXXX$/)
})

test('Detener pressed at the very start spawns nothing; pressed while the temp dir is being made kills nothing because nothing was spawned', async () => {
  for (const when of ['before', 'during-setup'] as const) {
    resetExplainState()
    const ctl = new AbortController()
    const { h, calls } = host()
    if (when === 'before') ctl.abort()
    else {
      const run = h.process.run
      h.process.run = async (argv, init) => {
        const r = await run(argv, init)
        if (argv.join(' ').includes('auth status')) ctl.abort() // aborted while the call is being prepared
        return r
      }
    }
    const { got, onResult } = collect()
    const sum = await explainBlocks(h, [item(SERVICE)], { signal: ctl.signal, onResult })
    expect(calls).toHaveLength(0)
    expect(sum.aborted).toBe(true)
    expect(sum.pending).toBe(SERVICE.blocks.length)
    expect(got).toHaveLength(0)
  }
})

test('Detener between the start of a job and the spawn kills a child opened meanwhile', async () => {
  resetExplainState()
  const ctl = new AbortController()
  const { h, calls } = host(() => 'hang')
  const open = h.process.open
  h.process.open = async req => {
    ctl.abort() // pressed while the child is being spawned
    return open(req)
  }
  const sum = await explainBlocks(h, [item(SERVICE)], { signal: ctl.signal })
  expect(calls.length).toBeLessThanOrEqual(1)
  for (const c of calls) expect(c.killed).toBe(true)
  expect(calls.every(c => c.input === '')).toBe(true) // nothing was sent to a child already stopping
  expect(sum.aborted).toBe(true)
})

test('a typed secret-like name hides its quoted value (const, optional, modifiers); types and calls stay', () => {
  const v = J('fake', 'val', '12')
  for (const text of [J('const to', 'ken: string = "', v, '"'), J('api', "Key?: string = '", v, "'"), J('private readonly sec', 'ret: string = "', v, '"'), J('  pass', 'word: Promise<string> | null = "', v, '"')]) {
    const r = redact(text)
    expect(r.includes(v)).toBe(false)
    expect(r).toContain(HIDE)
  }
  for (const code of ['const token: string = getToken()', 'let password: string', 'secret: Secret = load()', 'apiKey?: string']) expect(redact(code)).toBe(code)
})

test('config files hide any value of a secret-like key, short and unquoted; code files keep `password: string`; references and structure stay', () => {
  for (const path of ['a/config.yml', 'x.yaml', 'x.json', 'x.toml', 'x.ini', 'x.properties', 'x.conf', 'app/Dockerfile', 'docker-compose.yml']) {
    for (const line of [J('pass', 'word: hunter2'), J('db_pass', 'word = abc'), J('"to', 'ken": "a"'), J('secret', ': tiny')]) {
      const r = redact(line, path)
      expect(r).toContain(HIDE)
      expect(/hunter2|abc|tiny|"a"/.test(r)).toBe(false)
    }
  }
  expect(redact(J('ENV DB_PASS', 'WORD hunter2'), 'Dockerfile')).toBe(J('ENV DB_PASS', 'WORD ') + HIDE)
  expect(redact(J('pass', 'word: hunter2'), 'src/a.ts')).toBe(J('pass', 'word: hunter2')) // short unquoted value in code stays
  expect(redact('password: string', 'src/a.ts')).toBe('password: string')
  for (const keep of [J('pass', 'word: ${DB_PASS', 'WORD}'), J('pass', 'word: {{ .Values.db.pass', ' }}'), J('pass', 'word:'), J('secret', 'KeyRef:'), J('pass', 'word: null'), J('to', 'ken: $TOKEN_VAR'), J('pass', 'word: |')])
    expect(redact(keep, 'k8s/values.yaml')).toBe(keep)
})

test('a symlinked directory that resolves inside the repo applies blockedReason to the resolved path', async () => {
  for (const [resolved, read] of [['config/.env.production', 0], ['src/orders.service.ts', 1]] as const) {
    resetExplainState()
    const { h, calls } = host(undefined, { resolved })
    let reads = 0
    h.fs.read = async () => (reads++, 'line\n'.repeat(30))
    await explainBlocks(h, [item(SERVICE)])
    expect(calls).toHaveLength(1)
    expect(reads).toBe(read)
  }
})

test('Authorization headers hide Bearer/Basic/Token values in any file, short or long; placeholders and other headers stay', () => {
  const v = J('fakecred', 'ential')
  for (const text of [J('Authorization: Bear', 'er ', v), J('-H "Authorization: Ba', 'sic ', v, '"'), J("headers: { authorization: 'Bear", "er ", v, "' }"), J('Proxy-Authorization: Ba', 'sic ', v), J('"Authorization": "Tok', 'en ', v, '"')]) {
    const r = redact(text, 'src/a.ts')
    expect(r.includes(v)).toBe(false)
    expect(r).toContain(HIDE)
    expect(redact(text, 'x.yml').includes(v)).toBe(false)
  }
  for (const keep of ['Authorization: Bearer ${token}', 'Authorization: `Bearer ${token}`', 'Authorization: Bearer <token>', 'Content-Type: application/json', 'const authorization = req.headers.authorization']) expect(redact(keep)).toBe(keep)
})

test('end to end: blocked names, renames, links and swapped files never put their content in any launch', async () => {
  resetExplainState()
  const hunk = (m: string) => ['@@ -1,2 +1,4 @@', ' const a = 1', `+const x = ${m}(1)`, `+const y = ${m}(2)`, ' const b = 2'].join('\n')
  // blocks are forced on: the send path must refuse by name, not because `blocks` happens to be empty
  const mk = (path: string, old: string | null, m: string): ExplainItem => {
    const f = makeFile('/repo', { s: old ? 'R' : 'M', old, path, submodule: false }, patch(path, hunk(m)))
    const lines = f.lines.length ? f.lines : []
    return { repo: '/repo', file: { ...f, lines, blocks: findBlocks(lines, '/repo', path) }, blocks: findBlocks(lines, '/repo', path) }
  }
  const names = ['.env', '.env.local', 'prod.env', '.envrc', '.htpasswd', '.netrc', '.npmrc', '.pypirc', 'k/AuthKey.p8', 'a.p12', 'a.pfx', 'a.pem', 'a.key', 'id_rsa', 'id_ed25519', 'infra/x.tfstate', 'infra/x.tfstate.backup', 'x.tfvars', 'h/.ssh/config', 'h/.aws/credentials', 'h/.gnupg/a', 'h/.kube/config', 'secrets/db.ts', 'credentials.json', 'service-account-prod.json', 'yarn.lock', 'Cargo.lock', 'poetry.lock', 'Gemfile.lock', 'composer.lock', 'pnpm-lock.yaml', 'bun.lock', 'package-lock.json', 'go.sum', 'ID_RSA', '.ENV']
  const items = names.map(n => mk(n, null, 'BLOCKEDMARK'))
  items.push(mk('config.ts', '.env', 'BLOCKEDMARK'), mk('.env', 'config.ts', 'BLOCKEDMARK'), mk('.env', 'link.ts', 'BLOCKEDMARK'))
  // ordinary code stays explainable; a link, a link in a directory and a swapped file may be sent, but their target's text may not
  const fine = ['src/secrets.ts', 'env.ts', 'keyboard.ts', 'tokenizer.py', 'src/linked.ts', 'docs/real.ts', 'src/swap.ts']
  for (const n of fine) items.push(mk(n, null, 'okcode'))
  const msgs = [
    { role: 'user', text: 'lee la configuración y cambia swap', toolUses: [] },
    { role: 'assistant', text: 'EVIDMARK dentro del .env hay valores', toolUses: [{ tool: 'Read', input: { file_path: '/repo/.env' } }, { tool: 'Edit', input: { file_path: '/repo/src/swap.ts', old_string: '', new_string: 'const x = okcode(1)' } }] },
  ]
  const { h, calls } = host(undefined, { messages: msgs })
  let swaps = 0
  const run = h.process.run
  h.process.run = async (argv, init) => {
    if (argv[0] === '/bin/sh') {
      const p = String(argv.at(-2))
      if (p.endsWith('src/linked.ts')) return { exitCode: 1, stdout: '', stderr: '' } // a symlink
      if (p.endsWith('docs/real.ts')) return { exitCode: 0, stdout: 'secrets/real.ts', stderr: '' } // symlinked parent
      if (p.endsWith('src/swap.ts')) return { exitCode: 0, stdout: swaps++ ? 'src/other.env' : 'src/swap.ts', stderr: '' } // replaced after the check
    }
    return run(argv, init)
  }
  h.fs.read = async (path: string) => (/linked|real|swap/.test(path) ? 'NEARBLOCKED\n'.repeat(4) : 'NEARok\n'.repeat(4))
  await explainBlocks(h, items)
  const sent = calls.map(c => c.argv.join(' ') + '\n' + c.input).join('\n')
  expect(['BLOCKEDMARK', 'NEARBLOCKED', 'EVIDMARK'].filter(m => sent.includes(m))).toEqual([])
  expect(names.filter(n => sent.includes(n))).toEqual([])
  expect(sent).toContain('src/secrets.ts')
  expect(sent).toContain('env.ts')
  expect(sent).toContain('keyboard.ts')
  expect(sent).toContain('tokenizer.py')
})

// ---------------------------------------------------------------- release blocker: more credential shapes (fakes built by concatenation)
test('redact: env-style names, URLs with odd passwords, mysql/curl flags, vendor prefixes, PEM pieces', () => {
  const V = 'Zq8' + 'rT5v' + 'Lm2Xk9'
  const cases: [string, string, string?][] = []
  for (const k of ['SECRET_KEY', 'JWT_SECRET_KEY', 'PRIVATE_KEY', 'DB_PASSWORD', 'apiKey', 'accessToken']) {
    cases.push([`${k}=${V}`, ''], [`export ${k}=${V}`, ''], [`${k}: ${V}`, ''], [`"${k}": "${V}"`, ''], [`const ${k} = '${V}'`, ''], [`${k}: ${V}`, '', 'c.yaml'])
  }
  cases.push(
    ['https://ana:' + V + '@host.com/x', ''], ['postgres://user:' + V + '@db:5432/x', ''], ['redis://:' + V + '@cache:6379', ''],
    ['https://ana' + ':p%40ss!w0rd$#x' + '@host.com', 'p%40ss'], ['postgres://u' + ':a/b?c@d' + '@host/db', 'a/b?c'],
    ['mysql --password ' + V, ''], ['mysql --password=' + V, ''], ["mysql -u root -p'" + V + "'", ''], ['mysql -u root -p' + V, ''],
    ['cu' + 'rl -u ana:' + V + ' https://x.com', ''], ['cu' + 'rl --user ana:' + V + ' https://x.com', ''],
    [['sk_li', 've_'].join('') + '4eC39HqLyjWDarjtT1zdp7dc', '4eC39Hq'], [['sk-pr', 'oj-'].join('') + 'Ab12Cd34Ef56Gh78Ij90Kl12', 'Ab12Cd34'],
    [['ASI', 'A'].join('') + 'IOSFODNN7EXAMPLE', 'IOSFODNN7'], [['np', 'm_'].join('') + 'Ab12Cd34Ef56Gh78Ij90Kl12Mn34', 'Ab12Cd34'],
    [['h', 'f_'].join('') + 'Ab12Cd34Ef56Gh78Ij90Kl12Mn34Op56Qr', 'Ab12Cd34'], [['ya2', '9.'].join('') + 'a0AfH6SMBx-Ab12Cd34Ef56Gh78', 'a0AfH6'],
    ['Authorization: Bearer ' + V + 'Abc123', ''], ['Authorization: Basic dXNlcjpw' + 'YXNzd29yZA==', 'dXNlcjpw'], ['"Authorization": "Bearer ' + V + '"', ''],
  )
  for (const [line, needle, path] of cases) expect(redact(line, path || undefined).includes(needle || V)).toBe(false)
  for (const keep of ['const key = item.id', 'password: string', 'const token = getToken()', 'secretKey={props.x}', 'ssh -p 22 host', 'docker run -u 1000:1000 img', 'curl https://api.example.com/v1']) expect(redact(keep, 'a.ts')).toBe(keep)
})

test('redactLines masks PEM pieces: only middle lines, only the last lines, a short last line above END', () => {
  const body = 'MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun'
  const last = 'VLPHCozMxH2Mo4lgOEeP12=='
  const end = '-----EN' + 'D RSA PRIVATE KEY-----'
  expect(redactLines(body + '\n' + body)).not.toContain('MIIEow')
  expect(redactLines(body + '\n' + last + '\n' + end)).not.toContain('VLPH')
  expect(redactLines(last + '\n' + end).split('\n')).toHaveLength(2)
  expect(redactLines('const a = 1\nconst b = 2')).toBe('const a = 1\nconst b = 2')
})

test('redaction stays linear on 1 MB lines, 10,000 lines and hostile repeats', () => {
  const t = (f: () => void) => {
    const a = Date.now()
    f()
    return Date.now() - a
  }
  const V = 'Zq8' + 'rT5v' + 'Lm2Xk9'
  const lines = Array.from({ length: 10_000 }, (_, i) => `  const value${i} = compute(items, ${i}) // api_key=${V}`).join('\n')
  expect(t(() => redactLines(lines))).toBeLessThan(2000)
  for (const h of ['x'.repeat(1_000_000), ('pass' + 'word=abc ').repeat(80_000), 'mysql '.repeat(60_000), 'curl -x '.repeat(50_000), 'https://:'.repeat(60_000), 'https://a:' + 'b@'.repeat(100_000), ' -p'.repeat(100_000), 'AAAA\n'.repeat(60_000)]) expect(t(() => redact(h))).toBeLessThan(2000)
})
