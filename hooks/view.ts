// Pure module: flat model of all repos, layout, wrapping and the scroll/anchor math. No `$`.
// Mods run without a JIT: every per-scroll function here is O(visible rows) or a binary search over a cached layout.
import { hash } from './git'
import type { GitExplainAnchor as Anchor, GitExplainExplanation as Explanation, GitExplainRepo as Repo, GitExplainView as View } from '../types'

export type { Anchor, View }
export type Kind = 'repo' | 'file' | 'hunk' | 'ctx' | 'add' | 'del' | 'note'
export type Line = {
  kind: Kind
  repo: number
  /** Index in `Model.files`; -1 on a repo line. */
  file: number
  old: number | null
  neu: number | null
  text: string
  /** Hash of `text`, computed once on demand (the anchor stores only this, never the text). */
  h?: string
  /** Index among the file's diff lines (its hint for re-anchoring); -1 on header and note lines. */
  fi: number
  /** Key of the group this changed line belongs to (block id + group `from`): one hover and click target. */
  gkey?: string
  /** True on the group's FIRST changed line, where its icon sits. */
  icon?: boolean
  /** On the group's LAST changed line, where its box opens. */
  grp?: Group
}
export type Group = { key: string; label: string; what: string | null; why: string; inferred: boolean }
export type FileInfo = { path: string; disp: string; status: string; add: number; del: number; repo: number; line: number; dstart: number; end: number }
export type RepoInfo = { path: string; name: string; branch: string; files: number[]; add: number; del: number; line: number }
export type Model = { repos: RepoInfo[]; files: FileInfo[]; lines: Line[]; add: number; del: number; blocks: string[]; rev: number }
export type Dims = { w: number; n: number; sbW: number }

export const INITIAL: View = { anchor: { repo: '', file: '', kind: 'repo', text: '', at: -1, off: 0 }, collapsed: [], open: [], sbTop: null }

// ------------------------------------------------------------------- model

let revs = 0
const base = (p: string) => p.slice(p.lastIndexOf('/') + 1)

/** `notes`: what a block without explanation says in its box ("Explicando…", a failure); empty = "Aún sin explicar". */
export function buildModel(repos: Repo[], ex: Record<string, Explanation> = {}, notes: Record<string, string> = {}): Model {
  const lines: Line[] = []
  const files: FileInfo[] = []
  const infos: RepoInfo[] = []
  const blocks: string[] = []
  const live = repos.filter(r => r.files.length)
  const names = live.map(r => base(r.path))
  live.forEach((r, ri) => {
    const parent = base(r.path.slice(0, Math.max(0, r.path.lastIndexOf('/'))))
    const name = names.filter(n => n === base(r.path)).length > 1 && parent ? `${parent}/${base(r.path)}` : base(r.path)
    const info: RepoInfo = { path: r.path, name, branch: r.branch, files: [], add: 0, del: 0, line: lines.length }
    infos.push(info)
    lines.push({ kind: 'repo', repo: ri, file: -1, old: null, neu: null, text: name, fi: -1 })
    if (r.notice) lines.push({ kind: 'note', repo: ri, file: -1, old: null, neu: null, text: r.notice, fi: -1 })
    for (const f of r.files) {
      const fx = files.length
      const disp = f.old && f.old !== f.path ? `${f.old} → ${f.path}` : f.path
      const fi: FileInfo = { path: f.path, disp, status: f.status, add: f.add, del: f.del, repo: ri, line: lines.length, dstart: 0, end: 0 }
      files.push(fi)
      info.files.push(fx)
      info.add += f.add
      info.del += f.del
      lines.push({ kind: 'file', repo: ri, file: fx, old: null, neu: null, text: disp, fi: -1 })
      for (const n of f.notes) lines.push({ kind: 'note', repo: ri, file: fx, old: null, neu: null, text: n, fi: -1 })
      fi.dstart = lines.length
      f.lines.forEach((l, i) => {
        lines.push({ kind: l.k === '@' ? 'hunk' : l.k === '+' ? 'add' : l.k === '-' ? 'del' : 'ctx', repo: ri, file: fx, old: l.old, neu: l.neu, text: l.text, fi: i })
      })
      for (const b of f.blocks) {
        blocks.push(b.id)
        const len = b.to - b.from + 1
        // Before explaining, the block is one group; after, Claude's groups (lines outside them get nothing).
        const groups: { from: number; to: number; what: string | null; why: string; inferred: boolean }[] = ex[b.id]?.groups ?? [{ from: 0, to: len - 1, what: null, why: notes[b.id] ?? '', inferred: false }]
        for (const g of groups) {
          const a = Math.max(0, g.from)
          const z = Math.min(len - 1, g.to)
          if (z < a) continue
          const key = `${b.id}:${a}`
          const nums = f.lines.slice(b.from + a, b.from + z + 1).map(l => l.neu ?? l.old).filter((x): x is number => x !== null)
          const x = nums[0] ?? 0
          const y = nums[nums.length - 1] ?? x
          for (let q = a; q <= z; q++) lines[fi.dstart + b.from + q]!.gkey = key
          lines[fi.dstart + b.from + a]!.icon = true
          lines[fi.dstart + b.from + z]!.grp = { key, label: x === y ? `línea ${x}` : `líneas ${x}–${y}`, what: g.what, why: g.why, inferred: g.inferred }
        }
      }
      fi.end = lines.length
    }
  })
  return { repos: infos, files, lines, add: infos.reduce((s, r) => s + r.add, 0), del: infos.reduce((s, r) => s + r.del, 0), blocks, rev: ++revs }
}

/** Blocks with no explanation yet. */
export const pending = (m: Model, ex: Record<string, Explanation>) => m.blocks.reduce((n, id) => n + (ex[id] ? 0 : 1), 0)

export function wrap(text: string, w: number): string[] {
  const out: string[] = []
  let cur = ''
  for (let word of text.split(' ')) {
    while (word.length > w) {
      if (cur) out.push(cur)
      out.push(word.slice(0, w))
      word = word.slice(w)
      cur = ''
    }
    if (!cur) cur = word
    else if (cur.length + 1 + word.length <= w) cur += ' ' + word
    else {
      out.push(cur)
      cur = word
    }
  }
  if (cur) out.push(cur)
  return out
}

/** Rows of a group's box. Without an explanation yet it only says so. */
export function boxRows(g: Group, w: number): string[] {
  const inner = Math.max(10, w - 17)
  if (g.what === null) return [`Bloque · ${g.label}`, ...wrap(g.why || 'Aún sin explicar', inner).map(s => '  ' + s)]
  return [`Qué hace · ${g.label}`, ...wrap(g.what, inner).map(s => '  ' + s), g.inferred ? 'Por qué (deducido)' : 'Por qué', ...wrap(g.why, inner).map(s => '  ' + s)]
}

// ------------------------------------------------------------------- layout

/** The group icon: a chip of the Button's reserved column plus "✦ " (the 5-column slot continues with 3 blank columns). */
export const ICON = '✦'
/** Width of the icon slot. */
const HINT_FULL = `rueda: desplazar · ${ICON}: explicar · clic en archivo: saltar`
const HINT_SHORT = `${ICON}: explicar · clic: saltar`

/** Footer: the full hint if it fits beside the theme button, else the short one; the button goes last (a notice keeps 30 columns). */
export function footLayout(B: number, btnLen: number, notice?: string): { foot: string; showTheme: boolean } {
  return {
    foot: notice || (B >= HINT_FULL.length + 1 + btnLen ? HINT_FULL : HINT_SHORT),
    showTheme: B >= (notice ? 30 : HINT_SHORT.length) + 1 + btnLen,
  }
}

export const ICON_W = 5
/** Column the terminal reserves at the left of a Button (where its pointer bar is drawn); rows outside a group pad the same. */
export const BAR_W = 1
/** Gutter: bar column, icon, old and new line numbers (4 + 1 + 4 + 1) and the sign. Box indent and text width follow it. */
export const GUTTER = BAR_W + ICON_W + 11
/** Text columns of a code line at pane width w (gutter, a space, and one column of slack). */
export const textW = (w: number) => Math.max(4, w - GUTTER - 2)
/** Columns of a note line (indented by two). */
export const noteW = (w: number) => Math.max(4, w - 2)
/** Screen rows of a line itself (long code and notes wrap), box excluded. */
export function lineH(l: Line, w: number): number {
  if (l.kind === 'note') return Math.max(1, Math.ceil(l.text.length / noteW(w)))
  return l.kind === 'ctx' || l.kind === 'add' || l.kind === 'del' ? Math.max(1, Math.ceil(l.text.length / textW(w))) : 1
}

export type Layout = { items: number[]; starts: number[]; itemOf: Int32Array; total: number }

function build(m: Model, collapsed: string[], open: string[], w: number): Layout {
  const col = new Set<number>()
  m.repos.forEach((r, i) => collapsed.includes(r.path) && col.add(i))
  const opened = new Set(open)
  const items: number[] = []
  const starts: number[] = []
  const itemOf = new Int32Array(m.lines.length).fill(-1)
  let row = 0
  m.lines.forEach((l, ix) => {
    if (l.kind !== 'repo' && col.has(l.repo)) return
    itemOf[ix] = items.length
    items.push(ix)
    starts.push(row)
    row += lineH(l, w) + (l.grp && opened.has(l.grp.key) ? boxRows(l.grp, w).length : 0)
  })
  starts.push(row)
  return { items, starts, itemOf, total: row }
}

let cache: { key: string; lay: Layout } | null = null
export function getLayout(m: Model, v: View, w: number): Layout {
  const key = `${m.rev}|${w}|${v.collapsed.join(',')}|${v.open.join(',')}`
  if (cache?.key !== key) cache = { key, lay: build(m, v.collapsed, v.open, w) }
  return cache.lay
}

function itemAt(lay: Layout, row: number): number {
  let lo = 0
  let hi = lay.items.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lay.starts[mid]! <= row) lo = mid
    else hi = mid - 1
  }
  return lo
}

// ------------------------------------------------------------------- anchor

const hashOf = (l: Line) => (l.h ??= hash(l.text))

/** Line of the model an anchor points at: same repo and file, the nearest line with equal text (the anchor keeps its hash), else the nearest position. */
export function resolveAnchor(m: Model, a: Anchor): number {
  const r = m.repos.findIndex(x => x.path === a.repo)
  if (r < 0) return 0
  const repo = m.repos[r]!
  if (a.kind === 'repo' || !a.file) return repo.line
  const fx = repo.files.find(i => m.files[i]!.path === a.file)
  if (fx === undefined) return repo.line
  const f = m.files[fx]!
  if (a.kind === 'file') return f.line
  if (a.kind === 'note') {
    for (let i = f.line + 1; i < f.dstart; i++) if (hashOf(m.lines[i]!) === a.text) return i
    return f.line
  }
  const hit = m.lines[f.dstart + a.at]
  if (hit && hit.kind === a.kind && hashOf(hit) === a.text) return f.dstart + a.at // nothing shifted: the common case
  let best = -1
  let bestD = Infinity
  for (let i = f.dstart; i < f.end; i++) {
    const l = m.lines[i]!
    if (l.kind === a.kind && hashOf(l) === a.text && Math.abs(l.fi - a.at) < bestD) {
      best = i
      bestD = Math.abs(l.fi - a.at)
    }
  }
  if (best >= 0) return best
  if (f.end === f.dstart) return f.line
  return Math.min(f.end - 1, Math.max(f.dstart, f.dstart + a.at)) // the text is gone: same place in the file
}

function anchorAt(m: Model, lay: Layout, row: number): Anchor {
  const it = itemAt(lay, row)
  const l = m.lines[lay.items[it]!]!
  const repo = m.repos[l.repo]!.path
  const file = l.file >= 0 ? m.files[l.file]!.path : ''
  return { repo, file, kind: l.kind, text: hashOf(l), at: l.fi, off: row - lay.starts[it]! }
}

function itemOfAnchor(m: Model, lay: Layout, a: Anchor): number {
  let it = lay.itemOf[resolveAnchor(m, a)]
  if (it === undefined || it < 0) {
    const r = m.repos.findIndex(x => x.path === a.repo)
    it = lay.itemOf[m.repos[Math.max(0, r)]?.line ?? 0] ?? 0
  }
  return Math.max(0, it)
}

export function topOf(m: Model, lay: Layout, a: Anchor, n: number): number {
  if (!lay.items.length) return 0
  const it = itemOfAnchor(m, lay, a)
  const h = lay.starts[it + 1]! - lay.starts[it]!
  return Math.min(lay.starts[it]! + Math.min(a.off, h - 1), Math.max(0, lay.total - n))
}

/** Index in `Model.files` of the file at the top row (the repo's first file on a repo line); -1 with none. */
export function fileAtTop(m: Model, lay: Layout, top: number): number {
  if (!lay.items.length) return -1
  const l = m.lines[lay.items[itemAt(lay, top)]!]!
  return l.file >= 0 ? l.file : (m.repos[l.repo]?.files[0] ?? -1)
}

// ------------------------------------------------------- state transitions
// All take the stored view and return the next one (or the same object when nothing changes). The anchor is
// normalised to the DISPLAYED top first, so a clamped view never jumps when a box opens or a repo collapses.

export type Ctx = { m: Model; d: Dims }

function normalised(v: View, c: Ctx): View {
  const lay = getLayout(c.m, v, c.d.w)
  if (!lay.items.length) return v
  return { ...v, anchor: anchorAt(c.m, lay, topOf(c.m, lay, v.anchor, c.d.n)) }
}

export function scrollDiff(v: View, by: number, c: Ctx): View {
  const lay = getLayout(c.m, v, c.d.w)
  if (!lay.items.length) return v
  const cur = topOf(c.m, lay, v.anchor, c.d.n)
  const top = Math.max(0, Math.min(cur + by, Math.max(0, lay.total - c.d.n)))
  if (top === cur && v.sbTop === null) return v
  return { ...v, anchor: anchorAt(c.m, lay, top), sbTop: null }
}

export type SbRow = { k: 'repo' | 'info' | 'file'; r: number; f: number }
let sbCache: { key: string; rows: SbRow[] } | null = null
export function sidebarRows(m: Model, collapsed: string[]): SbRow[] {
  const key = `${m.rev}|${collapsed.join(',')}`
  if (sbCache?.key !== key) {
    const rows: SbRow[] = []
    m.repos.forEach((r, ri) => {
      rows.push({ k: 'repo', r: ri, f: -1 }, { k: 'info', r: ri, f: -1 })
      if (!collapsed.includes(r.path)) for (const f of r.files) rows.push({ k: 'file', r: ri, f })
    })
    sbCache = { key, rows }
  }
  return sbCache.rows
}

/** First sidebar row shown: manual, or centred on the diff's current file. */
export function sidebarTop(m: Model, v: View, d: Dims, curFile: number): number {
  const rows = sidebarRows(m, v.collapsed)
  const max = Math.max(0, rows.length - d.n)
  if (v.sbTop !== null) return Math.max(0, Math.min(v.sbTop, max))
  const at = rows.findIndex(r => r.k === 'file' && r.f === curFile)
  return Math.max(0, Math.min((at < 0 ? 0 : at) - (d.n >> 1), max))
}

export function scrollSide(v: View, by: number, c: Ctx): View {
  const lay = getLayout(c.m, v, c.d.w)
  const base = sidebarTop(c.m, v, c.d, fileAtTop(c.m, lay, topOf(c.m, lay, v.anchor, c.d.n)))
  const max = Math.max(0, sidebarRows(c.m, v.collapsed).length - c.d.n)
  const next = Math.max(0, Math.min(base + by, max))
  return next === v.sbTop ? v : { ...v, sbTop: next }
}

export function toggleOpen(v: View, id: string, c: Ctx): View {
  const b = normalised(v, c)
  return { ...b, open: v.open.includes(id) ? v.open.filter(x => x !== id) : [...v.open, id] }
}

export function toggleRepo(v: View, path: string, c: Ctx): View {
  const b = normalised(v, c)
  return { ...b, collapsed: v.collapsed.includes(path) ? v.collapsed.filter(x => x !== path) : [...v.collapsed, path] }
}

export function jumpToFile(v: View, m: Model, file: number): View {
  const f = m.files[file]
  if (!f) return v
  const repo = m.repos[f.repo]!.path
  return { ...v, collapsed: v.collapsed.filter(x => x !== repo), anchor: { repo, file: f.path, kind: 'file', text: hash(f.disp), at: -1, off: 0 }, sbTop: null }
}
