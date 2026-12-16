// Which repos did this session change? Remembered per session id in the plugin's store.
// Every function here may throw: the hooks in register.tsx swallow it, so tracking can never break a tool.
import { fingerprint, gitRoot } from './git'
import type { GitEnv } from './git'

export const FILE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
const MAX_CANDIDATES = 8
const RETRIES = 12
const KEEP_MS = 30 * 86_400_000
const NEGATIVE_MS = 60_000

export type StoreLike = {
  get: (key: string, o: { isVersioned: true }) => Promise<{ value: unknown; version: number }>
  set: (key: string, value: never, o: { ifVersion: number }) => Promise<{ isSet: boolean; version: number }>
  keys: () => Promise<string[]>
  delete: (key: string) => Promise<unknown>
}
export type Track = { env: GitEnv; store: StoreLike; session: string; cwd: string; home?: string | undefined }

type Entry = { t: number; repos: string[] }
const keyOf = (session: string) => `repos:${session}`
const isEntry = (v: unknown): v is Entry => typeof v === 'object' && v !== null && Array.isArray((v as Entry).repos)

// ---------------------------------------------------------------- store

/** Roots this session is known to have changed, in the order they were first seen. */
export async function sessionRepos(store: StoreLike, session: string): Promise<string[]> {
  const { value } = await store.get(keyOf(session), { isVersioned: true })
  return isEntry(value) ? value.repos.filter(r => typeof r === 'string') : []
}

/**
 * Adds roots to the session's list. Compare-and-set on the key's version: several agents recording at once retry
 * on a miss and re-merge, so none is lost.
 */
export async function recordRepos(store: StoreLike, session: string, roots: string[]): Promise<void> {
  for (let i = 0; i < RETRIES; i++) {
    const { value, version } = await store.get(keyOf(session), { isVersioned: true })
    const known = isEntry(value) ? value.repos : []
    const fresh = roots.filter(r => !known.includes(r))
    if (!fresh.length) return
    const next: Entry = { t: Date.now(), repos: [...known, ...fresh] }
    const r = await store.set(keyOf(session), next as never, { ifVersion: version })
    if (r.isSet) {
      if (version === 0) await prune(store, session)
      return
    }
  }
}

// ponytail: sessions older than 30 days are dropped when a new session's first repo is written. Ceiling: a store full of
// recent sessions is never trimmed; at ~100 bytes a session that is far from the 4 MiB limit.
async function prune(store: StoreLike, session: string): Promise<void> {
  const now = Date.now()
  for (const k of await store.keys()) {
    if (!k.startsWith('repos:') || k === keyOf(session)) continue
    const { value } = await store.get(k, { isVersioned: true })
    if (!isEntry(value) || now - (value.t ?? 0) > KEEP_MS) await store.delete(k)
  }
}

// ----------------------------------------------------------------- roots

const roots = new Map<string, { root: string | null; at: number }>()

/** Git root of a path (cached; a path that is no repo is asked again after a minute). */
export async function rootOf(env: GitEnv, path: string): Promise<string | null> {
  const hit = roots.get(path)
  const now = Date.now()
  if (hit && (hit.root || now - hit.at < NEGATIVE_MS)) return hit.root
  const root = await gitRoot(env, path)
  roots.set(path, { root, at: now })
  return root
}

export const dirname = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/'

export function normpath(p: string): string {
  const out: string[] = []
  for (const s of p.split('/')) {
    if (s === '' || s === '.') continue
    if (s === '..') out.pop()
    else out.push(s)
  }
  return '/' + out.join('/')
}

const absolute = (p: string, cwd: string, home?: string) => normpath(p.startsWith('~/') && home ? home + p.slice(1) : p.startsWith('/') ? p : `${cwd}/${p}`)

/** Words of a shell command, honouring quotes; `;`, `&`, `|`, `(`, `)`, `<`, `>` and newlines separate. */
export function shellWords(command: string): string[] {
  const words: string[] = []
  let cur = ''
  let has = false
  let q = ''
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (q) {
      if (c === q) q = ''
      else if (c === '\\' && q === '"' && i + 1 < command.length) cur += command[++i]
      else cur += c
    } else if (c === "'" || c === '"') {
      q = c
      has = true
    } else if (c === '\\' && i + 1 < command.length) {
      cur += command[++i]
      has = true
    } else if (/[\s;&|()<>]/.test(c)) {
      if (has || cur) words.push(cur)
      cur = ''
      has = false
    } else {
      cur += c
      has = true
    }
  }
  if (has || cur) words.push(cur)
  return words
}

/** The cwd plus the absolute paths and the targets of `cd` and `git -C` found in a command. */
export function candidatePaths(command: string, cwd: string, home?: string): string[] {
  const out = [normpath(cwd)]
  const words = shellWords(command)
  words.forEach((w, i) => {
    const prev = words[i - 1]
    const target = i && (prev === 'cd' || prev === '-C') ? w : w.startsWith('/') || w.startsWith('~/') ? w : null
    if (target && !target.includes('$') && !target.includes('`')) out.push(absolute(target, cwd, home))
  })
  return [...new Set(out)].slice(0, MAX_CANDIDATES)
}

// ------------------------------------------------------------- the hooks

/** An Edit/Write/NotebookEdit that succeeded on `file`. */
export async function fileChanged(t: Track, file: string): Promise<void> {
  const root = await rootOf(t.env, dirname(absolute(file, t.cwd, t.home)))
  if (root) await recordRepos(t.store, t.session, [root])
}

/** Fingerprint of each candidate's repo, taken before a Bash command runs. */
export async function bashBefore(t: Track, command: string): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>()
  await Promise.all(
    candidatePaths(command, t.cwd, t.home).map(async p => {
      const root = await rootOf(t.env, p)
      out.set(root ?? p, root ? await fingerprint(t.env, root).catch(() => null) : null)
    }),
  )
  return out
}

/** Records the repos whose fingerprint differs after the command (and the ones that were not repos before). */
export async function bashAfter(t: Track, command: string, before: Map<string, string | null>): Promise<void> {
  const changed: string[] = []
  await Promise.all(
    candidatePaths(command, t.cwd, t.home).map(async p => {
      const root = await rootOf(t.env, p)
      if (!root || changed.includes(root)) return
      const was = before.get(root)
      if (was === undefined) return // not a candidate before: nothing to compare
      if (was !== (await fingerprint(t.env, root).catch(() => null))) changed.push(root)
    }),
  )
  if (changed.length) await recordRepos(t.store, t.session, changed)
}

type Use = { tool: string; input: Record<string, unknown>; isError?: true; text?: string }

/** Roots touched by the Edit/Write/NotebookEdit calls of a transcript (answered, without error). */
export async function backfill(t: Track, uses: Use[]): Promise<void> {
  const dirs = new Set<string>()
  for (const u of uses) {
    if (!FILE_TOOLS.includes(u.tool) || u.isError || u.text === undefined) continue
    const f = u.input.file_path ?? u.input.notebook_path
    if (typeof f === 'string' && f) dirs.add(dirname(absolute(f, t.cwd, t.home)))
  }
  const found: string[] = []
  for (const d of dirs) {
    const r = await rootOf(t.env, d)
    if (r && !found.includes(r)) found.push(r)
  }
  if (found.length) await recordRepos(t.store, t.session, found)
}
