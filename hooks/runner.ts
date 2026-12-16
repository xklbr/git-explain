// What is being explained right now, and how a model call ends up on screen. Calls start only from /gex, the header
// button or a click on a pending group (register.tsx); this module never starts one by itself.
import { explainBlocks, haltedReason } from './explain'
import type { ExplainItem, FileResult, Group } from './explain'
import type { Block, Repo } from './git'

export const S = {
  /** The "explain all" run under way, if any. */
  run: null as null | { done: number; total: number; ctrl: AbortController },
  /** Ids of the blocks with a call under way (all-run or single): never asked twice. */
  busy: new Set<string>(),
  /** Blocks whose last call failed: they stay pending; `retry` says whether a click may try again. */
  failed: new Map<string, { msg: string; retry: boolean }>(),
  /** One line for the footer: why a run did not happen (not the subscription, plan limit). */
  notice: '',
}

export function resetRunner(): void {
  S.run?.ctrl.abort()
  S.run = null
  S.busy.clear()
  S.failed.clear()
  S.notice = ''
}

/** Text the box of a block without explanation shows. */
export function notes(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [id, f] of S.failed) out[id] = f.retry ? `${f.msg} Haz clic para reintentar.` : f.msg
  for (const id of S.busy) out[id] = 'Explicando…'
  return out
}

/** The pending blocks (no explanation, no call under way) of the repos, grouped by file; `only` keeps one block. */
export function pendingItems(repos: Repo[], ex: Record<string, unknown>, only?: string): ExplainItem[] {
  const out: ExplainItem[] = []
  for (const r of repos)
    for (const f of r.files) {
      const blocks = f.blocks.filter(b => !ex[b.id] && !S.busy.has(b.id) && (only === undefined || b.id === only))
      if (blocks.length) out.push({ repo: r.path, file: f, blocks })
    }
  return out
}

export type Io = {
  /** Ids of the blocks on screen right now: a result for any other is dropped. */
  current: () => Set<string>
  put: (id: string, block: Block, groups: Group[]) => Promise<void>
  bump: () => Promise<unknown>
}

/**
 * Marks `items` as under way (at once, so a second press finds them busy) and explains them in the background.
 * `all` is the header run, with progress and Detener; otherwise a single block. Returns false when nothing was started.
 */
export function launch($: any, items: ExplainItem[], all: boolean, io: Io): boolean {
  if (!items.length || (all && S.run) || haltedReason()) return false
  const ids = items.flatMap(i => i.blocks.map(b => b.id))
  const ctrl = new AbortController()
  for (const id of ids) {
    S.busy.add(id)
    S.failed.delete(id)
  }
  S.notice = ''
  if (all) S.run = { done: 0, total: ids.length, ctrl }
  const byId = new Map(items.flatMap(i => i.blocks.map(b => [b.id, b] as const)))
  const answered = new Set<string>()
  let chain: Promise<unknown> = Promise.resolve()
  // Detener lets go of the run at once (button back to "Explicar todo", blocks pending, free to launch again): whatever
  // the stopped run does later (a step still waiting on auth, mktemp or open) must not touch what a new run marked.
  let released = false
  const release = () => {
    if (released) return
    released = true
    for (const id of ids) if (!answered.has(id)) S.busy.delete(id)
    if (S.run?.ctrl === ctrl) S.run = null
    io.bump().catch(() => {})
  }
  ctrl.signal.addEventListener('abort', release, { once: true })
  const onResult = (r: FileResult) => {
    if (released) return // arrived after Detener: the cache keeps it; a new run picks it up from there
    chain = chain.then(async () => {
      const live = io.current()
      for (const [id, res] of Object.entries(r.blocks)) {
        answered.add(id)
        S.busy.delete(id)
        if (!live.has(id)) continue // the block changed or vanished meanwhile
        if (res.ok) await io.put(id, byId.get(id)!, res.groups)
        else S.failed.set(id, { msg: res.error, retry: res.retry })
      }
      await io.bump()
    }).catch(() => {})
  }
  const go = async () => {
    let why = ''
    let retry = true
    if (released) return // stopped before the deferred launch fired: no cache, no auth, no child
    try {
      const sum = await explainBlocks($, items, {
        signal: ctrl.signal,
        onProgress: p => {
          if (all && S.run?.ctrl === ctrl) Object.assign(S.run, { done: p.done, total: p.total })
          chain = chain.then(() => io.bump()).catch(() => {})
        },
        onResult,
      })
      if (sum.halted) [why, retry] = [sum.halted, false]
      else if (sum.refused) why = S.notice = sum.refused
    } catch (e) {
      why = S.notice = 'No se pudo explicar: ' + String((e as Error)?.message ?? e).slice(0, 160)
    }
    await chain
    if (released) return
    // Aborted, halted or refused before their call: still pending; a block somebody clicked says why nothing came.
    for (const id of ids) {
      if (answered.has(id)) continue
      S.busy.delete(id)
      if (why && !all) S.failed.set(id, { msg: why, retry })
    }
    if (all && S.run?.ctrl === ctrl) S.run = null
    await io.bump().catch(() => {})
  }
  $.clock.after(0, () => void go()) // outside the hook that pressed: a model call outlives its 10 s budget
  io.bump().catch(() => {})
  return true
}

/** Detener: kills the calls of the run under way; what already arrived stays. */
export function stop(): void {
  S.run?.ctrl.abort()
}
