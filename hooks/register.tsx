import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import { commitDirs } from './commit'
import { haltedReason } from './explain'
import { fingerprint, gitRoot, loadRepo } from './git'
import type { GitEnv, Repo } from './git'
import { S, launch, notes, pendingItems, stop } from './runner'
import type { Io } from './runner'
import { FILE_TOOLS, backfill, bashAfter, bashBefore, fileChanged, normpath, rootOf, sessionRepos } from './track'
import type { StoreLike, Track } from './track'
import { THEMES, THEME_NAMES, langOf, sliceSegs, themeOf, tokenize } from './theme'
import { BAR_W, GUTTER, ICON, ICON_W, INITIAL, boxRows, buildModel, fileAtTop, footLayout, getLayout, jumpToFile, lineH, noteW, pending, scrollDiff, scrollSide, sidebarRows, sidebarTop, textW, toggleOpen, toggleRepo, topOf } from './view'
import type { Ctx, Dims, Line, Model } from './view'
import type { GitExplainExplanation as Explanation } from '../types'

const PANE = 'gex'
const POLL_MS = 2000
// Tree budget in `est` units (the estimate runs ~1.2x the serialized size, so 108,000 is about 90,000 real characters
// of the engine's 100,000 limit): over it, the frame is drawn at the next degrade level (see `draw`).
const BUDGET = 108000
const MAX_LVL = 2
const NODE = 70 // estimated serialized cost of one element besides its text

const view = atom({ plugin: 'git-explain', key: 'view' } as const, INITIAL, { shape: 'view-2' })
const rev = atom({ plugin: 'git-explain', key: 'rev' } as const, 0, { shape: 'rev-1' })
// Block id -> explanation; a block counts as explained while its id is a key.
const explanations = atom({ plugin: 'git-explain', key: 'explanations' } as const, {} as Record<string, Explanation>, { shape: 'explanations-1' })

// ----------------------------------------------------------------- module cache
// Mods run without a JIT: parsed repos live here, never re-derived per scroll. A hot reload empties it; the next poll refills it.
let model: Model = buildModel([])
// What `model` was built with: the model carries its groups, so it is rebuilt when the explanations change.
let modelEx = '{}'
const repoCache = new Map<string, Repo>()
const prints = new Map<string, string>()
let order: string[] = []
let extra: string[] = []
let running: Promise<void> | null = null
// Whether a person is at the prompt (session.start): only then a commit is asked about. Unknown counts as interactive.
let interactive = true
let timer: { cancel: () => void } | null = null
// The last drawn size, so scroll/press handlers know the width (box heights depend on it).
let dims: Dims = { w: 80, n: 20, sbW: 0 }

const GIT = ['git', '--no-optional-locks', '-c', 'core.quotepath=off', '-c', 'color.ui=false', '-c', 'core.fsmonitor=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.noprefix=false', '-c', 'diff.renames=true']

const makeEnv = ($: any, timeoutMs = 30_000): GitEnv => ({
  git: async (cwd, args) => {
    const r = await $.process.run([...GIT, '-C', cwd, ...args], { env: { GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat' }, timeoutMs })
    return { code: r.exitCode, out: r.stdout, err: r.stderr, truncated: r.isStdoutTruncated }
  },
  stat: async p => {
    try {
      const s = await $.fs.stat(p, { resolve: true })
      return { kind: s.kind, size: s.size, isLink: s.isLink, mtimeMs: s.mtimeMs, real: s.realPath }
    } catch {
      return null
    }
  },
  read: p => $.fs.read(p).then((t: unknown) => (typeof t === 'string' ? t : null)).catch(() => null),
})

// $.store may only be spelled at its call sites, so the store is handed on as closures.
const storeOf = ($: any): StoreLike => ({
  get: (k, o) => $.store.get(k, o),
  set: (k, v, o) => $.store.set(k, v, o),
  keys: () => $.store.keys(),
  delete: k => $.store.delete(k),
})

const trackOf = async ($: any): Promise<Track> => ({
  env: makeEnv($, 5000),
  store: storeOf($),
  session: await $.session.id(),
  cwd: await $.session.cwd(),
  home: await $.env.get('HOME'),
})

// -------------------------------------------------------------------- refresh

/** Re-reads only the repos whose fingerprint changed, then redraws. `force` reloads all. */
async function refresh($: any, session: string, force = false): Promise<void> {
  // A poll tick that finds one running is dropped; a forced one (/gex, the gate) waits for it and then does its own.
  while (running) {
    if (!force) return
    await running.catch(() => undefined)
  }
  const mine = (running = doRefresh($, session, force).finally(() => (running = null)))
  await mine
}

async function doRefresh($: any, session: string, force: boolean): Promise<void> {
  {
    const env = makeEnv($)
    const paths = [...new Set([...(await sessionRepos(storeOf($), session)), ...extra])]
    let changed = paths.length !== order.length || paths.some((p, i) => order[i] !== p)
    order = paths
    await Promise.all(
      paths.map(async p => {
        try {
          const fp = await fingerprint(env, p) // taken before the load: an edit in between shows on the next poll
          if (!force && prints.get(p) === fp && repoCache.has(p)) return
          repoCache.set(p, await loadRepo(env, p))
          prints.set(p, fp)
          changed = true
        } catch {
          prints.delete(p)
          if (repoCache.delete(p)) changed = true
        }
      }),
    )
    if (!changed) return
    const ex = await read($, explanations)
    model = buildModel(paths.map(p => repoCache.get(p)).filter((r): r is Repo => !!r), ex, notes())
    modelEx = JSON.stringify(ex) + JSON.stringify(notes())
    await update($, rev, n => n + 1)
  }
}

function startPoll($: any, session: string): void {
  if (timer) return
  timer = $.clock.every(POLL_MS, async () => {
    try {
      if (!(await $.ui.panes()).some((p: { id: string }) => p.id === PANE)) {
        timer?.cancel()
        timer = null
        return
      }
      await refresh($, session)
    } catch {
      // a failed poll shows the previous state; the next one tries again
    }
  })
}

// ------------------------------------------------------------ explaining

const ioOf = ($: any): Io => ({
  current: () => new Set(model.blocks),
  put: async (id, b, groups) => {
    const rel = groups.map(g => ({ from: g.from - b.from, to: g.to - b.from, what: g.what, why: g.why, inferred: g.inferred }))
    await update($, explanations, ex => ({ ...ex, [id]: { groups: rel } }))
    // A box the person opened while the block was one group stays open: on the new first group.
    const first = Math.max(0, rel[0]?.from ?? 0)
    if (first > 0) await update($, view, v => (v.open.includes(`${id}:0`) ? { ...v, open: v.open.map(k => (k === `${id}:0` ? `${id}:${first}` : k)) } : v))
  },
  bump: () => update($, rev, n => n + 1),
})
const repoList = () => order.map(p => repoCache.get(p)).filter((r): r is Repo => !!r)

/** "Explicar todo": every block still missing. A run under way or a halted session starts nothing. */
async function explainAll($: any): Promise<void> {
  if (S.run || haltedReason()) return
  launch($, pendingItems(repoList(), await read($, explanations)), true, ioOf($))
}

/** A press on a group: opens or closes its box; a pending one also asks for its block's explanation. */
async function pressGroup($: any, gkey: string): Promise<void> {
  const id = gkey.slice(0, gkey.lastIndexOf(':'))
  const waiting = !(await read($, explanations))[id]
  const isOpen = (await read($, view)).open.includes(gkey)
  const halted = haltedReason()
  if (waiting && halted) S.failed.set(id, { msg: halted, retry: false })
  const canAsk = waiting && !halted && !S.busy.has(id) && S.failed.get(id)?.retry !== false
  if (!(canAsk && isOpen)) await ctxOf($).then(cx => update($, view, p => toggleOpen(p, gkey, cx)))
  if (canAsk) launch($, pendingItems(repoList(), {}, id), false, ioOf($))
  else await update($, rev, n => n + 1)
}

// ------------------------------------------------------------- commit gate

const REJECTED = 'La persona rechazó este commit. Pregúntale qué quiere cambiar; no lo vuelvas a intentar por otra vía.'

/**
 * Before a real `git commit` of the main thread in an interactive session: shows the repo in the pane (without
 * explaining anything) and asks. Returns the reason to deny, or null to let it through. Never throws: a failure
 * while looking at the repos still asks; only a commit nobody can be asked about goes through.
 */
async function gate($: any, command: string): Promise<string | null> {
  if (!interactive) return null
  let ask = false
  try {
    const t = await trackOf($)
    const dirs = commitDirs(command, t.cwd, t.home)
    if (!dirs.length) return null
    ask = true // every real commit asks, even an --amend or --allow-empty on a clean repo
    const env = makeEnv($)
    const dirty: string[] = []
    for (const root of new Set((await Promise.all(dirs.map(d => rootOf(t.env, d)))).filter((r): r is string => !!r))) {
      if ((await loadRepo(env, root)).files.length) dirty.push(root)
    }
    extra = [...new Set([...extra, ...dirty])]
    await $.store.set(`extra:${t.session}`, extra).catch(() => undefined)
    await refresh($, t.session, true)
    await $.ui.open({ id: PANE, title: 'git-explain', columns: 200 }) // no focus: the person keeps the dialog
    startPoll($, t.session)
  } catch {
    ask = ask || /\bgit\b[\s\S]*\bcommit\b/.test(command)
  }
  if (!ask) return null
  try {
    return (await $.ui.ask('¿Apruebas este commit?', ['Aprobar', 'Rechazar'])) === 'Aprobar' ? null : REJECTED
  } catch {
    return REJECTED // dismissed
  }
}

// ------------------------------------------------------------- /gex: pick a folder

async function pickFolder($: any, env: GitEnv): Promise<string | null> {
  const cwd: string = await $.session.cwd()
  const home: string | undefined = await $.env.get('HOME')
  const here = await gitRoot(env, cwd).catch(() => null)
  const label = here ? `Esta carpeta: ${here}` : 'Escribir otra ruta'
  let answer: string = await $.ui.ask('Esta sesión aún no modificó ningún repositorio. ¿Qué carpeta quieres abrir?', [label, 'Cancelar'])
  for (let i = 0; i < 3; i++) {
    if (answer === 'Cancelar') return null
    if (here && answer === label) return here
    if (answer === label) answer = await $.ui.ask('Escribe la ruta de una carpeta dentro de un repositorio git.', ['Cancelar', 'Volver'])
    if (answer === 'Cancelar') return null
    const typed = answer.trim().replace(/^['"]|['"]$/g, '')
    const abs = normpath(typed.startsWith('~/') && home ? home + typed.slice(1) : typed.startsWith('/') ? typed : `${cwd}/${typed}`)
    const root = typed && answer !== 'Volver' ? await gitRoot(env, abs).catch(() => null) : null
    if (root) return root
    $.ui.log(`"${typed.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')}" no está dentro de un repositorio git.`)
    answer = await $.ui.ask('¿Qué carpeta quieres abrir?', [label, 'Cancelar'])
  }
  return null
}

// ------------------------------------------------------------------ drawing

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
const fit = (s: string, w: number) => (s.length > w ? s.slice(0, Math.max(0, w - 1)) + '…' : s.padEnd(w))
const num = (n: number | null) => (n === null ? '    ' : String(n).padStart(4))

const bgp = (c?: string) => (c ? { backgroundColor: c } : {})

// The saved theme, read once from the store (a view without `theme` falls back to it).
let savedTheme: string | undefined
let savedLoaded = false
// One path for `/gex <theme>` and the footer button: remember it and repaint, keeping the view state.
const setTheme = async ($: any, name: string) => {
  savedTheme = name
  savedLoaded = true
  await $.store.set('theme', name)
  await update($, view, v => ({ ...v, theme: name }))
}

const resize = ($: any, full: boolean) => $.ui.open({ id: PANE, title: 'git-explain', ...(full ? { placement: 'full' } : { columns: 200 }) })

async function ctxOf($: any): Promise<Ctx> {
  return { m: model, d: dims }
}

type Seg = { t: string; color: string; bold?: boolean }
/** Cuts a list of coloured segments to `w` columns. */
function clip(segs: Seg[], w: number): Seg[] {
  const out: Seg[] = []
  let left = w
  for (const s of segs) {
    if (left <= 0) break
    out.push(s.t.length <= left ? s : { ...s, t: s.t.slice(0, left) })
    left -= s.t.length
  }
  return out
}
const width = (segs: Seg[]) => segs.reduce((n, s) => n + s.t.length, 0)

/** The `.catch` of the tool.call hook: cut off or crashed, a commit of the main thread nobody approved must not run. */
export async function failClosed(interactive: boolean, $: any, e: any, next: any): Promise<any> {
  // next.called: replay, never run twice
  if (next.called || !interactive || e.agentId || String(e.tool) !== 'Bash' || typeof e.command !== 'string') return next(e)
  let commit: boolean
  try {
    commit = commitDirs(e.command, await $.session.cwd(), await $.env.get('HOME')).length > 0
  } catch {
    commit = /\bgit\b[\s\S]*\bcommit\b/.test(e.command)
  }
  return commit ? { deny: 'No se pudo confirmar este commit a tiempo. Vuelve a intentarlo.' } : next(e)
}

let gexTail: Promise<unknown> = Promise.resolve()
/** The body of /gex without arguments. */
async function openGex($: any): Promise<Record<string, never>> {
  const t = await trackOf($)
  try {
    const uses = (await $.session.messages()).flatMap((m: any) => m.toolUses)
    for (const a of await $.agent.list()) {
      const rows = await $.session.messages({ agentId: a.id })
      if (!('deny' in rows)) uses.push(...rows.flatMap((m: any) => m.toolUses))
    }
    await backfill(t, uses)
  } catch {
    // without the backfill the list is just what the hooks recorded
  }
  const keep = extra.length > 0 && (await $.ui.panes().catch(() => [])).some((p: { id: string }) => p.id === PANE) // the pane this /gex opened earlier
  const own = (await sessionRepos(t.store, t.session)).length > 0
  if (own || !keep) {
    extra = []
    await $.store.delete(`extra:${t.session}`).catch(() => undefined)
  }
  if (!own && !extra.length) {
    const picked = await pickFolder($, makeEnv($))
    if (!picked) {
      $.ui.log('git-explain: no se abrió ninguna carpeta.')
      return {}
    }
    extra = [picked]
    await $.store.set(`extra:${t.session}`, extra).catch(() => undefined)
  }
  await refresh($, t.session, true)
  await $.ui.open({ id: PANE, title: 'git-explain', columns: 200, focus: true })
  startPoll($, t.session)
  await explainAll($) // once per /gex: the blocks still missing
  return {}
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    interactive = e.isInteractive !== false
    savedLoaded = false // the saved theme is read again
    await $.command.register({ name: 'gex', description: `Abre git-explain con los cambios sin confirmar de esta sesión. Temas: ${THEME_NAMES.join(', ')}`, argumentHint: `[${THEME_NAMES.join('|')}]`, immediate: true })
    // After a hot reload or a resume the pane may still be open: bring refresh and polling back by themselves.
    try {
      if ((await $.ui.panes()).some((p: { id: string }) => p.id === PANE)) {
        const session: string = await $.session.id()
        const kept = await $.store.get(`extra:${session}`)
        extra = Array.isArray(kept) ? kept.filter((x): x is string => typeof x === 'string') : []
        await refresh($, session, true)
        startPoll($, session)
      }
    } catch {
      // without it the next /gex does the same
    }
    return next(e)
  })

  // ---- tracking: must never block, slow or break a tool, so every failure behaves as if this hook did not exist
  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    const input = e as unknown as Record<string, unknown>
    if (tool === 'Bash' && typeof input.command === 'string') {
      const command = input.command
      if (!(e as { agentId?: string }).agentId) {
        const denied = await gate($, command)
        if (denied) return { deny: denied }
      }
      let t: Track | undefined
      let before: Awaited<ReturnType<typeof bashBefore>> | undefined
      try {
        t = await trackOf($)
        before = await bashBefore(t, command)
      } catch {
        before = undefined
      }
      const r = await next(e)
      try {
        if (t && before) await bashAfter(t, command, before)
      } catch {
        // tracking is best effort
      }
      return r
    }
    if (FILE_TOOLS.includes(tool)) {
      const r = await next(e)
      try {
        const file = input.file_path ?? input.notebook_path
        const failed = ('deny' in r && !!r.deny) || ('isError' in r && !!r.isError)
        if (!failed && typeof file === 'string' && file) await fileChanged(await trackOf($), file)
      } catch {
        // tracking is best effort
      }
      return r
    }
    return next(e)
  }).catch(($, e, next) => failClosed(interactive, $, e, next))

  on('command.run', { command: 'gex' }, async ($, e) => {
    // `/gex <theme>` changes (and remembers) the colors only: it opens nothing and explains nothing.
    const arg = String((e as { args?: string }).args ?? '').trim()
    if (arg) {
      if (!THEMES[arg]) return { text: `Temas disponibles: ${THEME_NAMES.join(', ')}. Usa /gex <tema>.`, isTextDisplayOnly: true }
      await setTheme($, arg)
      return { text: `Tema de git-explain: ${arg}.`, isTextDisplayOnly: true }
    }
    // Two /gex in a row run one after the other: the second one sees the folder the first one picked and the run under way.
    const mine = gexTail.then(() => openGex($))
    gexTail = mine.catch(() => undefined)
    return mine
  })

  on('ui.scroll', { requestId: PANE }, async ($, e) => {
    const isSide = e.pointer !== undefined && e.pointer.column < dims.sbW
    const by = e.pointer ? e.by * 3 : e.by
    const v0 = await read($, view)
    const c = await ctxOf($)
    const run = isSide ? scrollSide : scrollDiff
    if (run(v0, by, c) === v0) return {}
    await update($, view, v => run(v, by, c))
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const v = await read($, view)
    const ex = await read($, explanations)
    await read($, rev) // subscribes this drawing to refreshes
    // ponytail: comparing JSON on every draw; fine for a few hundred explained blocks, key it by a counter beyond that.
    const sig = JSON.stringify(ex) + JSON.stringify(notes())
    if (sig !== modelEx) {
      model = buildModel(repoList(), ex, notes())
      modelEx = sig
    }
    const m = model

    const B = e.props.bodyColumns
    const R = e.props.scroll.bodyRows
    // Sidebar threshold: hidden under 70 columns, 28 wide under 110, else 36.
    const sbW = B < 70 ? 0 : B < 110 ? 28 : 36
    const n = Math.max(3, R - 2 - (sbW ? 0 : m.files.length ? 1 : 0))
    const isFull = e.props.placement === 'full'
    const w = B - sbW
    dims = { w, n, sbW }

    if (!savedLoaded) {
      savedLoaded = true
      try {
        const t = await $.store.get('theme')
        if (typeof t === 'string') savedTheme = t
      } catch {
        // without the store the pane just draws `base`
      }
    }
    const th = themeOf(v.theme ?? savedTheme)
    const hasBar = th.barBg !== undefined

    const lay = getLayout(m, v, w)
    const { starts, items } = lay
    const top = topOf(m, lay, v.anchor, n)
    const curFile = fileAtTop(m, lay, top)
    const opened = new Set(v.open)
    const tw = textW(w)
    const nw = noteW(w)
    let it0 = 0
    if (items.length) {
      let lo = 0
      let hi = items.length - 1
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (starts[mid]! <= top) lo = mid
        else hi = mid - 1
      }
      it0 = lo
    }

    // One draw of the tree. `lvl` is the degrade level: 0 full, 1 no syntax tokens, 2 also no hover and flat
    // sidebar rows. `est` counts what the tree will cost serialized (NODE per element + text chars), to stay under
    // the engine's 100,000-character limit; the first level that fits wins and the last one is always drawn.
    const draw = (lvl: number) => {
      let est = 0
      const cost = (nodes: number, chars: number) => void (est += nodes * NODE + chars)
      const useTok = lvl < 1 && th.tok !== undefined
      const useHover = lvl < 2

      // A Box row whose background paints the whole width: no padding in the text.
      const plainRow = (key: string, bg: string | undefined, color: string, text: string, bold = false) => {
        cost(2, text.length)
        return (
          <Box key={key} {...bgp(bg)}>
            <Text color={color} wrap="truncate-end" {...(bold ? { weight: 'bold' as const } : {})}>{text}</Text>
          </Box>
        )
      }
      // One element per screen row: long code wraps onto continuation rows.
      const lineRows = (ix: number, l: Line): JSX.Element[] => {
        const key = `row:${ix}`
        if (l.kind === 'repo') {
          const r = m.repos[l.repo]!
          return [plainRow(key, th.repoBg, th.accent, ` ${v.collapsed.includes(r.path) ? '▸' : '▾'} ${r.name} · ${r.branch} · ${plural(r.files.length, 'archivo')}  +${r.add} -${r.del}`, true)]
        }
        if (l.kind === 'file') {
          const f = m.files[l.file]!
          return [plainRow(key, th.codeBg, th.fileTitle, `${f.status} ${f.disp}  +${f.add} -${f.del}`, true)]
        }
        if (l.kind === 'hunk') return [plainRow(key, th.codeBg, th.muted, l.text)]
        if (l.kind === 'note') {
          return Array.from({ length: lineH(l, w) }, (_, k) => plainRow(k ? `${key}:${k}` : key, th.codeBg, th.muted, '  ' + l.text.slice(k * nw, (k + 1) * nw)))
        }
        const bg = l.kind === 'add' ? th.addBg : l.kind === 'del' ? th.delBg : th.codeBg
        const signColor = l.kind === 'add' ? th.add : l.kind === 'del' ? th.del : th.muted
        const lang = useTok ? langOf(m.files[l.file]!.path) : null
        const segs = lang ? tokenize(l.text, lang) : null
        const gkey = l.gkey
        return Array.from({ length: lineH(l, w) }, (_, k) => {
          const isIcon = k === 0 && l.icon === true
          // The gutter minus the bar column: the 5-column icon slot, both numbers and the sign.
          const slot = isIcon ? `${ICON}    ` : ' '.repeat(ICON_W)
          const g = slot + (k ? ' '.repeat(GUTTER - BAR_W - ICON_W - 1) : `${num(l.old)} ${num(l.neu)} `)
          const sign = k ? ' ' : l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '
          const text = l.text.slice(k * tw, (k + 1) * tw)
          let codeKids: (string | JSX.Element)[]
          let nSeg = 0
          if (!segs) codeKids = [' ' + text]
          else {
            const sl = sliceSegs(segs, k * tw, (k + 1) * tw)
            codeKids = [' ', ...sl.map((x, i) => (x.c && th.tok![x.c] !== th.fg ? (nSeg++, <Text key={`s${i}`} color={th.tok![x.c]}>{x.t}</Text>) : x.t))]
          }
          cost(nSeg, text.length + nSeg * 24)
          const key = k ? `row:${ix}:${k}` : `row:${ix}`
          if (!gkey) {
            // Context / import rows: the row Box paints the background; bar column, gutter and sign are one Text.
            cost(4, GUTTER + 4)
            return (
              <Box flexDirection="row" key={key} {...bgp(bg)}>
                <Text color={th.muted}>{' ' + g}</Text>
                <Text color={signColor}>{sign}</Text>
                <Text color={th.fg}>{codeKids}</Text>
              </Box>
            )
          }
          cost(isIcon ? 9 : 7, GUTTER + 6)
          if (useHover) est += isIcon ? 220 : 110
          // Every row of a group lights together (one hover scope) and a press on any of them toggles the group's box.
          // The Button reserves BAR_W at its left: the outer Box paints and lights that column; on the icon row it is
          // the amber start of the chip ("✦ " follows), and the rest of the row wears the row color.
          const hover = (c: string) => (useHover ? { hover: { scope: `g:${gkey}`, backgroundColor: c } } : {})
          return (
            <Box flexDirection="row" key={key} {...bgp(isIcon ? th.accent : bg)} {...hover(isIcon ? th.accent : th.hoverBg)}>
              <Button plain label={`línea ${l.neu ?? l.old}`} key={isIcon ? `i:${gkey}` : `g:${gkey}:${ix}:${k}`} onPress={() => pressGroup($, gkey)}>
                <Box flexDirection="row" width={w - BAR_W} {...(isIcon ? { ...bgp(bg), ...hover(th.hoverBg) } : {})}>
                  {isIcon && <Text key="chip" color={th.iconOpenFg} backgroundColor={th.accent} weight="bold">{g.slice(0, 2)}</Text>}
                  <Text key="n" color={th.muted}>{isIcon ? g.slice(2) : g}</Text>
                  <Text color={signColor}>{sign}</Text>
                  <Text color={th.fg}>{codeKids}</Text>
                </Box>
              </Button>
            </Box>
          )
        })
      }

      // ---- diff window: only visible rows, from the anchor item on
      const diff: JSX.Element[] = []
      if (items.length) {
        let skip = top - starts[it0]!
        for (let it = it0; it < items.length && diff.length < n; it++) {
          const ix = items[it]!
          const l = m.lines[ix]!
          const isOpen = !!l.grp && opened.has(l.grp.key) // the box hangs under the group's LAST line
          const lr = lineRows(ix, l)
          for (let k = 0; k < lr.length && diff.length < n; k++) {
            if (skip > 0) skip--
            else diff.push(lr[k]!)
          }
          if (!isOpen) continue
          const rows = boxRows(l.grp!, w)
          for (let k = 0; k < rows.length && diff.length < n; k++) {
            if (skip > 0) {
              skip--
              continue
            }
            const head = !rows[k]!.startsWith(' ')
            const t = ' ' + rows[k]!
            cost(5, GUTTER + t.length)
            diff.push(
              <Box flexDirection="row" key={`box:${ix}:${k}`} {...bgp(th.codeBg)}>
                <Text>{' '.repeat(GUTTER)}</Text>
                <Box width={w - GUTTER} backgroundColor={th.boxBg}>
                  <Text color={head ? th.boxTitle : th.boxFg} weight={head ? 'bold' : 'regular'} wrap="truncate-end">{t}</Text>
                </Box>
              </Box>,
            )
          }
        }
      } else {
        diff.push(plainRow('empty', th.codeBg, th.muted, '  Sin cambios sin confirmar'))
      }
      while (diff.length < n) {
        cost(2, 1)
        diff.push(<Box key={`pad:${diff.length}`} {...bgp(th.codeBg)}><Text> </Text></Box>)
      }

      // ---- sidebar window: the column Box paints the background, so rows carry colors only
      const side: JSX.Element[] = []
      if (sbW > 0) {
        const rows = sidebarRows(m, v.collapsed)
        const at = sidebarTop(m, v, dims, curFile)
        for (let i = at; i < Math.min(rows.length, at + n); i++) {
          const r = rows[i]!
          const repo = m.repos[r.r]!
          if (r.k === 'repo') {
            const isCol = v.collapsed.includes(repo.path)
            cost(4, sbW + 60)
            side.push(
              <Button plain label={repo.name} key={`r:${r.r}`} onPress={() => ctxOf($).then(cx => update($, view, p => toggleRepo(p, repo.path, cx)))}>
                <Text color={th.accent} weight="bold">{fit(`${isCol ? '▸' : '▾'} ${repo.name}`, sbW - 2)}</Text>
                <Text color={th.border}>{' │'}</Text>
              </Button>,
            )
          } else if (r.k === 'info') {
            cost(3, sbW + 20)
            side.push(
              <Text color={th.muted}>
                {fit(`  ${repo.branch} · ${plural(repo.files.length, 'archivo')}`, sbW - 2)}
                <Text color={th.border}>{' │'}</Text>
              </Text>,
            )
          } else {
            const f = m.files[r.f]!
            const cur = r.f === curFile
            const right = `+${f.add} -${f.del}`
            const room = Math.max(1, sbW - 2 - 4 - right.length - 1)
            const path = f.path.length > room ? '…' + f.path.slice(f.path.length - room + 1) : f.path.padEnd(room)
            const label = f.path.slice(f.path.lastIndexOf('/') + 1)
            if (lvl >= 2) {
              // Flat row: one Text, no nested colors.
              cost(4, sbW + 60)
              side.push(
                <Button plain label={label} key={`f:${r.f}`} onPress={() => update($, view, p => jumpToFile(p, model, r.f))}>
                  <Text color={cur ? th.fg : th.muted} {...bgp(cur ? th.curBg : undefined)}>{`${cur ? '▸ ' : '  '}${f.status} ${path} ${right} │`}</Text>
                </Button>,
              )
            } else {
              cost(8, sbW + 110)
              side.push(
                <Button plain label={label} key={`f:${r.f}`} onPress={() => update($, view, p => jumpToFile(p, model, r.f))}>
                  <Text color={cur ? th.fg : th.muted} {...bgp(cur ? th.curBg : undefined)}>
                    <Text color={f.status === 'A' ? th.add : th.accent}>{(cur ? '▸ ' : '  ') + f.status + ' '}</Text>
                    {path + ' '}
                    <Text color={th.add}>{`+${f.add}`}</Text>
                    <Text color={th.del}>{` -${f.del}`}</Text>
                  </Text>
                  <Text color={th.border}>{' │'}</Text>
                </Button>,
              )
            }
          }
        }
        while (side.length < n) {
          cost(2, sbW)
          side.push(<Text key={`sp:${side.length}`} color={th.border}>{' '.repeat(sbW - 1) + '│'}</Text>)
        }
      }

      // ---- header: [title][explain slot][resize]. The button never gets cut: the title takes whatever is left.
      const barText = (c: string) => (hasBar ? th.barFg! : c)
      const N = pending(m, ex)
      const narrow = B < 72
      // The slot is sized for its widest state (phase 2: "Explicando 1 de 3 · Detener") so it never jumps.
      const slot = narrow ? `${ICON} 99/99 · Detener`.length : `${ICON} Explicando 99 de 99 · Detener`.length
      const run = S.run
      const k = run ? Math.min(run.done + 1, run.total) : 0
      const label = run
        ? narrow ? `${ICON} ${k}/${run.total} · Detener` : `${ICON} Explicando ${k} de ${run.total} · Detener`
        : N === 0 ? 'Todo explicado' : narrow ? `${ICON} Explicar (${N})` : `${ICON} Explicar todo (${N})`
      const sizeLabel = isFull ? '⛶ Reducir' : '⛶ Ampliar'
      const hot = 3 // the "e: " a plain Button with a hotkey draws before its label
      const avail = Math.max(0, B - (N === 0 && !run ? slot : slot + hot) - 1 - sizeLabel.length)
      const stats: Seg[] = [{ t: `+${m.add}`, color: th.add }, { t: ` -${m.del}`, color: th.del }]
      const forms: Seg[][] = [
        [{ t: 'git-explain', color: th.accent, bold: true }, { t: ` · ${plural(m.repos.length, 'repo')} · ${plural(m.files.length, 'archivo')} · `, color: barText(th.muted) }, ...stats],
        [{ t: 'git-explain', color: th.accent, bold: true }, { t: ' · ', color: barText(th.muted) }, ...stats],
        [...stats],
      ]
      const chosen = clip(forms.find(f => width(f) + 1 <= avail) ?? forms[forms.length - 1]!, Math.max(0, avail - 1))
      const pad = ' '.repeat(Math.max(0, avail - width(chosen)))
      const explain =
        N === 0 && !run ? (
          <Text color={barText(th.muted)}>{label.padEnd(slot)}</Text>
        ) : (
          <Button plain hotkey="e" key={run ? 'stop' : 'explain'} onPress={() => (run ? (stop(), update($, rev, n => n + 1)) : explainAll($))}>
            <Text color={th.accent} weight="bold">{label.padEnd(slot)}</Text>
          </Button>
        )

      // ---- footer: halt notice or hint, and the theme switch (the first thing to go in a narrow pane)
      const notice = haltedReason() || S.notice
      const footColor = notice ? th.del : barText(th.muted)
      const nextTheme = THEME_NAMES[(THEME_NAMES.indexOf(th.name) + 1) % THEME_NAMES.length]!
      const themeBtn = `Tema: ${th.name}`
      // the button stays whenever the hint fits beside it; the hint shortens first, the button goes last
      const { foot, showTheme } = footLayout(B, themeBtn.length, notice)
      cost(30, 3 * B + 600)
      return {
        est,
        tree: (
          <Box flexDirection="column">
            <Box flexDirection="row" {...bgp(th.barBg)}>
              <Text>
                {chosen.map(s => (
                  <Text color={s.color} weight={s.bold ? 'bold' : 'regular'}>{s.t}</Text>
                ))}
                {pad}
              </Text>
              {explain}
              <Text>{' '}</Text>
              <Button plain key="size" onPress={() => resize($, !isFull)}>
                <Text color={th.accent}>{sizeLabel}</Text>
              </Button>
            </Box>
            {sbW === 0 && m.files.length > 0 && (
              <Box {...bgp(th.barBg)}>
                <Text color={barText(th.muted)} wrap="truncate-end">{`archivo ${curFile + 1} de ${m.files.length} · ${m.files[Math.max(0, curFile)]!.path}`}</Text>
              </Box>
            )}
            <Box flexDirection="row">
              {sbW > 0 && <Box flexDirection="column" width={sbW} {...bgp(th.sideBg)}>{side}</Box>}
              <Box flexDirection="column" width={w}>{diff}</Box>
            </Box>
            {showTheme ? (
              <Box flexDirection="row" {...bgp(th.barBg)}>
                <Text color={footColor} wrap="truncate-end">{fit(foot, B - themeBtn.length - 1)}</Text>
                <Button plain key="theme" onPress={() => setTheme($, nextTheme)}>
                  <Text color={th.accent}>{themeBtn}</Text>
                </Button>
              </Box>
            ) : (
              <Box {...bgp(th.barBg)}>
                <Text color={footColor} wrap="truncate-end">{foot}</Text>
              </Box>
            )}
          </Box>
        ),
      }
    }

    // Deterministic degrade: the first level whose estimate fits the budget; the last one is always drawn.
    let out = draw(0)
    for (let lvl = 1; lvl <= MAX_LVL && out.est > BUDGET; lvl++) out = draw(lvl)
    return out.tree
  })
}
