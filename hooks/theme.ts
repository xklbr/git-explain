// Every color of the pane lives here: one table per theme, plus the small
// syntax tokenizer the themes with `tok` use. Pure, no `$`; copy this file as is.

export type Theme = {
  name: string
  fg: string // code text
  muted: string // line numbers, hunk headers, info
  accent: string // ✦ chip background, titles, repo names
  add: string // + sign and counts
  del: string // - sign and counts
  fileTitle: string // file header row
  addBg: string
  delBg: string
  iconOpenFg: string // ✦ chip text (on the accent)
  hoverBg: string // whole group under the pointer
  boxBg: string
  boxFg: string
  boxTitle: string
  curBg: string // selected file in the sidebar
  border: string // sidebar divider
  repoBg: string // repo rows in the diff
  codeBg?: string // diff surface (context and empty rows too)
  sideBg?: string // sidebar surface
  barBg?: string // header and footer bars
  barFg?: string
  /** Syntax colors; absent = no tokenizing. */
  tok?: Record<Tok, string>
}

export type Tok = 'kw' | 'str' | 'fn' | 'type' | 'num' | 'com' | 'key' | 'var' | 'prop' | 'op' | 'cst'

// `base`: the original look, unchanged.
const base: Theme = {
  name: 'base',
  fg: '#d7dce4',
  muted: '#8f99a8',
  accent: '#f2b441',
  add: '#6fd3b8',
  del: '#f0937a',
  fileTitle: '#6fd3b8',
  addBg: '#0e2a28',
  iconOpenFg: '#0d0f12',
  delBg: '#2c1a17',
  hoverBg: '#3a2e14',
  boxBg: '#191507',
  boxFg: '#ece4cf',
  boxTitle: '#f2b441',
  curBg: '#1d2330',
  border: '#8f99a8',
  repoBg: '#161a21',
}

// Contrast (WCAG) of the text colors on these surfaces is in the report, not here.
const onedark: Theme = {
  name: 'onedark',
  fg: '#abb2bf',
  muted: '#959ca8',
  accent: '#e5c07b',
  add: '#6CC4A1',
  del: '#e06c75',
  fileTitle: '#abb2bf',
  addBg: '#1a2f29',
  iconOpenFg: '#27272a',
  delBg: '#32222a',
  hoverBg: '#3a311c',
  boxBg: '#21252b',
  boxFg: '#abb2bf',
  boxTitle: '#e5c07b',
  curBg: '#2c313a',
  border: '#3e4452',
  repoBg: '#374151',
  codeBg: '#27272a',
  sideBg: '#18181b',
  barBg: '#374151',
  barFg: '#f8fafc',
  tok: { kw: '#f472b6', str: '#6CC4A1', fn: '#61afef', type: '#e5c07b', num: '#d19a66', com: '#959ca8', key: '#f472b6', var: '#ff8882', prop: '#cbd5e1', op: '#abb2bf', cst: '#f472b6' },
}

// `dracula`: official palette; muted is the hue of #6272A4 lightened to 4.5:1 on code, add, del and hover.
const dracula: Theme = {
  name: 'dracula',
  fg: '#F8F8F2',
  muted: '#b2b9d2',
  accent: '#BD93F9',
  add: '#50FA7B',
  del: '#FF5555',
  fileTitle: '#F8F8F2',
  addBg: '#2d453f',
  iconOpenFg: '#191A21',
  delBg: '#483037',
  hoverBg: '#44475A',
  boxBg: '#343746',
  boxFg: '#F8F8F2',
  boxTitle: '#BD93F9',
  curBg: '#44475A',
  border: '#44475A',
  repoBg: '#21222C',
  codeBg: '#282A36',
  sideBg: '#21222C',
  barBg: '#191A21',
  barFg: '#F8F8F2',
  tok: { kw: '#FF79C6', str: '#F1FA8C', fn: '#50FA7B', type: '#8BE9FD', num: '#BD93F9', com: '#b2b9d2', key: '#8BE9FD', var: '#F8F8F2', prop: '#F8F8F2', op: '#FF79C6', cst: '#BD93F9' },
}

export const THEMES: Record<string, Theme> = { base, onedark, dracula }
export const THEME_NAMES = Object.keys(THEMES)
export const themeOf = (name: string | undefined): Theme => (name && THEMES[name]) || base

// ---------------------------------------------------------------- tokenizer
// One line at a time, no state across lines, one linear pass (no regex that
// backtracks): only what is reliably identified gets a role, the rest stays plain.

export type Seg = { t: string; c?: Tok }

const KW = new Set(
  'const let var function return if else throw new async await import from export class extends implements interface type private public protected readonly static try catch finally for while of in as typeof instanceof void default switch case break continue this'.split(' '),
)
const CST = new Set(['null', 'undefined', 'true', 'false'])
// Operators, longest first; `<`, `>`, `/`, `?`, `:`, `!` alone are ambiguous (generics, JSX, regex, optional) and stay plain.
const OPS = ['===', '!==', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '+=', '-=', '*=', '=', '+', '-', '*', '%']
const PRIM = new Set(['string', 'number', 'boolean', 'unknown', 'any', 'never', 'object'])
const IDENT = /[A-Za-z_$][\w$]*/y
const NUM = /\d[\d_]*(?:\.\d+)?/y
const KEYISH = /^[A-Za-z_][\w.\-/]*$/
const NUMISH = /^\d+(?:\.\d+)?[A-Za-z]{0,2}$/

const push = (out: Seg[], t: string, c?: Tok) => {
  if (!t) return
  const last = out[out.length - 1]
  if (last && last.c === c) last.t += t
  else out.push(c ? { t, c } : { t })
}

/** End index (exclusive) of the string starting at i, honouring `\` escapes; -1 if it never closes. */
function stringEnd(s: string, i: number): number {
  const q = s[i]
  for (let j = i + 1; j < s.length; j++) {
    const ch = s[j]
    if (ch === '\\') j++
    else if (ch === q) return j + 1
  }
  return -1
}

function tokenizeTs(s: string): Seg[] {
  const out: Seg[] = []
  let i = 0
  let plain = 0 // start of the pending plain text
  const flush = (to: number) => {
    push(out, s.slice(plain, to))
  }
  const prevNonSpace = (j: number) => {
    for (let k = j - 1; k >= 0; k--) if (s[k] !== ' ') return k
    return -1
  }
  const nextNonSpace = (j: number) => {
    for (let k = j; k < s.length; k++) if (s[k] !== ' ') return s[k]
    return ''
  }
  while (i < s.length) {
    const ch = s[i]!
    if (ch === '/' && s[i + 1] === '/') {
      flush(i)
      push(out, s.slice(i), 'com')
      return out
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const e = stringEnd(s, i)
      if (e < 0) {
        i++
        continue
      }
      flush(i)
      push(out, s.slice(i, e), 'str')
      i = plain = e
      continue
    }
    if (/[0-9]/.test(ch) && !/[\w$]/.test(s[i - 1] ?? '')) {
      NUM.lastIndex = i
      const m = NUM.exec(s)!
      flush(i)
      push(out, m[0], 'num')
      i = plain = i + m[0].length
      continue
    }
    if ('=!<>&|?+-*%'.includes(ch)) {
      const op = OPS.find(o => s.startsWith(o, i))
      if (op) {
        flush(i)
        push(out, op, 'op')
        i = plain = i + op.length
        continue
      }
    }
    IDENT.lastIndex = i
    const m = /[A-Za-z_$]/.test(ch) ? IDENT.exec(s) : null
    if (!m) {
      i++
      continue
    }
    const w = m[0]
    const end = i + w.length
    const pk = prevNonSpace(i)
    const prev = pk >= 0 ? s[pk]! : ''
    const nx = nextNonSpace(end)
    let role: Tok | undefined
    if (CST.has(w)) role = 'cst'
    else if (KW.has(w)) role = 'kw'
    else if (PRIM.has(w) && (prev === ':' || prev === '<' || prev === '|')) role = 'type'
    else if (prev === '.') role = nx === '(' ? 'fn' : 'prop'
    else if (nx === '(') role = pk >= 2 && s.slice(pk - 2, pk + 1) === 'new' ? 'type' : 'fn'
    else if (pk >= 0 && /(?:^|[^\w$])(?:const|let|var)$/.test(s.slice(Math.max(0, pk - 5), pk + 1))) role = 'var'
    else if (/^[A-Z][a-z]/.test(w)) role = 'type'
    else if ((nx === ':' || (nx === '?' && s[end] === '?' && s[end + 1] === ':')) && (prev === '{' || prev === ',' || prev === '(' || prev === '')) role = 'prop'
    if (role) {
      flush(i)
      push(out, w, role)
      plain = end
    }
    i = end
  }
  flush(s.length)
  return out
}

function tokenizeYaml(s: string): Seg[] {
  const out: Seg[] = []
  const ind = s.length - s.trimStart().length
  const body = s.slice(ind)
  if (body.startsWith('#')) return [{ t: s.slice(0, ind) }, { t: body, c: 'com' }]
  const dash = body.startsWith('- ') ? 2 : 0
  // The key ends at the first ": " (or a trailing ":") outside quotes.
  let colon = -1
  for (let j = ind + dash; j < s.length; j++) {
    const ch = s[j]
    if (ch === "'" || ch === '"') {
      const e = stringEnd(s, j)
      if (e < 0) break
      j = e - 1
    } else if (ch === ':' && (j === s.length - 1 || s[j + 1] === ' ')) {
      colon = j
      break
    } else if (ch === '#' && s[j - 1] === ' ') break
  }
  let at = ind + dash
  if (colon > 0 && KEYISH.test(s.slice(ind + dash, colon))) {
    push(out, s.slice(0, ind + dash))
    push(out, s.slice(ind + dash, colon), 'key')
    push(out, ':')
    at = colon + 1
  }
  const rest = s.slice(at)
  const v = rest.trim()
  const lead = rest.length - rest.trimStart().length
  if (!v) {
    push(out, rest)
  } else if ((v[0] === '"' || v[0] === "'") && stringEnd(v, 0) === v.length) {
    push(out, rest.slice(0, lead))
    push(out, v, 'str')
    push(out, rest.slice(lead + v.length))
  } else if (NUMISH.test(v)) {
    push(out, rest.slice(0, lead))
    push(out, v, 'num')
    push(out, rest.slice(lead + v.length))
  } else push(out, rest)
  if (!out.length) push(out, s)
  return out
}

const CACHE_MAX = 4000
const cache = new Map<string, Seg[]>()
/** Segments of one source line, cached by language and text; the cache is bounded (emptied when full), as real lines change. */
export function tokenize(text: string, lang: Lang): Seg[] {
  const key = lang + text
  let hit = cache.get(key)
  if (!hit) {
    if (cache.size >= CACHE_MAX) cache.clear()
    hit = lang === 'yaml' ? tokenizeYaml(text) : tokenizeTs(text)
    cache.set(key, hit)
  }
  return hit
}
export type Lang = 'ts' | 'yaml'
/** Syntax by file extension; null (an unknown one) means plain text. */
export function langOf(path: string): Lang | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(path)
  const ext = m ? m[1]!.toLowerCase() : ''
  if (['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'].includes(ext)) return 'ts'
  if (ext === 'yaml' || ext === 'yml') return 'yaml'
  return null
}
/** Uncached, for tests. */
export const tokenizeLine = (text: string, lang: Lang): Seg[] => (lang === 'yaml' ? tokenizeYaml(text) : tokenizeTs(text))

/** The part of `segs` covering columns [from, to), segments cut at the edges. */
export function sliceSegs(segs: Seg[], from: number, to: number): Seg[] {
  const out: Seg[] = []
  let pos = 0
  for (const s of segs) {
    const a = Math.max(from, pos)
    const b = Math.min(to, pos + s.t.length)
    if (a < b) out.push(s.c ? { t: s.t.slice(a - pos, b - pos), c: s.c } : { t: s.t.slice(a - pos, b - pos) })
    pos += s.t.length
    if (pos >= to) break
  }
  return out
}
