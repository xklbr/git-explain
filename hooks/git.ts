// Pure module: git output parsing, rules about what is explainable, and the read-only repo loader.
// No `$` here: the caller injects how to run git and how to touch files (see `GitEnv`).
import type { GitExplainBlock as Block, GitExplainDLine as DLine, GitExplainFileDiff as FileDiff, GitExplainRepo as Repo } from '../types'

export type { Block, DLine, FileDiff, Repo }

// Per-file limits, as in the Python version.
const CONCURRENCY = 8

export type GitResult = { code: number; out: string; err: string; truncated: boolean }
export type GitEnv = {
  /** Runs `git <args>` in `cwd` (read-only commands only). */
  git: (cwd: string, args: string[]) => Promise<GitResult>
  /** What the path is, or null when it cannot be read. */
  stat: (abs: string) => Promise<{ kind: 'file' | 'dir' | 'other'; size: number; isLink: boolean; mtimeMs: number; /** Where a link lands (changes when it is retargeted). */ real?: string } | null>
  /** The file's text, or null when it cannot be read. */
  read: (abs: string) => Promise<string | null>
}

// ------------------------------------------------------------------ text

// Control characters, C1, line/paragraph separators and bidi marks: nothing from a file may reach the terminal as one.
const CTRL = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

const MAX_LINE = 2000
/** A displayed code line: cleaned, and cut at MAX_LINE characters with the number of missing ones said. */
export function shown(s: string): string {
  if (s.length <= MAX_LINE) return clean(s)
  return clean(s.slice(0, MAX_LINE)) + ` … faltan ${s.length - MAX_LINE} caracteres`
}

/** Strips control characters (shown as their symbol) and expands tabs to 4 columns. */
export function clean(s: string): string {
  if (!s.includes('\t')) return s.replace(CTRL, c => (c.charCodeAt(0) < 0x20 ? String.fromCharCode(0x2400 + c.charCodeAt(0)) : '\ufffd'))
  let out = ''
  let col = 0
  for (const ch of s) {
    if (ch === '\t') {
      const n = 4 - (col % 4)
      out += ' '.repeat(n)
      col += n
    } else {
      out += ch
      col++
    }
  }
  return out.replace(CTRL, c => {
    const n = c.charCodeAt(0)
    return n < 0x20 ? String.fromCharCode(0x2400 + n) : '\ufffd'
  })
}

// ponytail: two FNV-1a 32-bit passes, 64 bits in all. Not cryptographic and not collision-proof; ids only key UI state
// and (in phase 2) a cache. Ceiling: if a collision ever matters, swap for crypto.subtle (async) here, nowhere else.
export function hash(...parts: string[]): string {
  let a = 0x811c9dc5
  let b = 0x9747b28c
  for (const ch of parts.join('\0')) {
    const c = ch.codePointAt(0)!
    a = Math.imul(a ^ c, 0x01000193) >>> 0
    b = Math.imul(b ^ c, 0x85ebca6b) >>> 0
    b ^= b >>> 13
  }
  return a.toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0')
}

// -------------------------------------------------------- what to explain

const SENSITIVE = ['.env*', '*.env', '*.pem', '*.key', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', '*.p12', '*.p8', '*.pfx', '*.jks', '*.keystore', '.npmrc', '.netrc', '.pypirc', '.pgpass', '.git-credentials', '.htpasswd', 'kubeconfig', 'service-account*.json', '*.tfvars.json', '*.kdbx', '*.tfstate', '*.tfstate.*', '*.tfvars', '*.gpg', '*.asc']
// Names that hint at secrets. Source code with such a name (secretsPanel.tsx) is code, not a secret: it stays explainable.
const SENSITIVE_HINTS = ['*credential*', '*secret*', '*password*']
const SOURCE_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.rb', '.php', '.cs', '.swift', '.c', '.cc', '.cpp', '.h', '.hpp', '.vue', '.svelte', '.dart', '.scala', '.sh']
const SENSITIVE_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.kube', 'secrets'])
const GENERATED = ['*.lock', '*.lockfile', 'bun.lockb', 'packages.lock.json', '.terraform.lock.hcl', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'go.sum', '*.min.js', '*.min.css', '*.map', '*.snap', '*.pb.go', '*_pb2.py', '*.generated.*', '*.g.dart']
const GEN_DIRS = new Set(['node_modules', 'dist', 'build', 'generated', '__generated__', '.next', 'vendor'])
const CATALOG_EXT = ['.po', '.pot', '.arb', '.xliff', '.xlf', '.strings', '.stringsdict']
const CATALOG_DATA = ['.json', '.yaml', '.yml', '.properties', '.resx']
const LANG_DIRS = new Set(['locale', 'locales', 'translation', 'translations', 'lang', 'langs'])
const I18N_DIRS = new Set(['i18n', 'l10n', 'messages'])
const LANG_RE = /^[a-z]{2}([-_][a-z0-9]{2,4})*$/i
const DOC_EXT = ['.md', '.markdown', '.txt']
const DOC_CONFIG = ['requirements*.txt', 'constraints*.txt', 'cmakelists.txt'] // configuration: explained

const globs = new Map<string, RegExp>()
function fnmatch(name: string, pattern: string): boolean {
  let re = globs.get(pattern)
  if (!re) {
    re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 's')
    globs.set(pattern, re)
  }
  return re.test(name)
}
const anyGlob = (name: string, list: string[]) => list.some(g => fnmatch(name, g))
const endsWithAny = (s: string, list: string[]) => list.some(x => s.endsWith(x))

function isDoc(base: string): boolean {
  return endsWithAny(base, DOC_EXT) && !anyGlob(base, DOC_CONFIG)
}

/** Translation catalogs (read only): by extension, or JSON/YAML/... under language folders. */
export function isCatalog(path: string): boolean {
  const parts = path.toLowerCase().split('/')
  const base = parts[parts.length - 1]!
  const dirs = parts.slice(0, -1)
  if (endsWithAny(base, CATALOG_EXT)) return true
  if (!endsWithAny(base, CATALOG_DATA)) return false
  if (dirs.some(d => LANG_DIRS.has(d))) return true
  const stem = base.slice(0, base.lastIndexOf('.'))
  return dirs.some(d => I18N_DIRS.has(d)) && [stem, ...dirs].some(x => LANG_RE.test(x))
}

export type Blocked = { kind: 'sensitive' | 'generated' | 'doc' | 'catalog'; note: string }

export function blockedReason(path: string): Blocked | null {
  const p = path.replace(/\\/g, '/')
  const base = p.slice(p.lastIndexOf('/') + 1).toLowerCase()
  const dirs = p.toLowerCase().split('/').slice(0, -1)
  if (anyGlob(base, SENSITIVE) || dirs.some(d => SENSITIVE_DIRS.has(d)) || (anyGlob(base, SENSITIVE_HINTS) && !endsWithAny(base, SOURCE_EXT))) return { kind: 'sensitive', note: SENSITIVE_NOTE }
  if (anyGlob(base, GENERATED) || dirs.some(d => GEN_DIRS.has(d))) return { kind: 'generated', note: 'No se explica: es un lockfile o un archivo generado o minificado.' }
  if (isDoc(base)) return { kind: 'doc', note: 'No se explica: es documentación; se muestra solo para leerla.' }
  if (isCatalog(p)) return { kind: 'catalog', note: 'No se explica: son textos de traducción; se muestran solo para leerlos.' }
  return null
}

const WORD = /[\p{L}\p{N}_]/u
// ponytail: import detection is a regex heuristic over the usual JS/TS, Python, Go, Rust, C, C#, Ruby spellings.
// Ceiling: an unusual import syntax simply keeps its icon (a false "explain", never a hidden real change).
const IMPORT_LINE = /^\s*(?:import\b|export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s*(?:as\s+\w+\s*)?from\b|from\s+[\w.]+\s+import\b|#\s*(?:include|import)\b|using\s+[\w.= ]+;|(?:pub\s+)?use\s+[\w:{}*, ]+;|(?:(?:const|let|var)\s+[\w${},\s:]+=\s*(?:await\s+)?)?require(?:_once)?\b|extern\s+crate\b|@import\b)/
const IMPORT_TAIL = /^\s*[}\]]\s*from\s+['"]/
const IMPORT_OPEN = /^\s*(?:import|export|from\b.*\bimport)\b[^'"]*[({]\s*$/
const IMPORT_MEMBER = /^\s*(?:(?:type\s+)?[\w$]+(?:\s+as\s+[\w$]+)?|(?:\w+\s+)?"[^"]*")\s*,?\s*$/

function insideImport(lines: DLine[], at: number): boolean {
  const side = lines[at]!.k === '-' ? '+' : '-' // the other side's lines are not in this version of the file
  for (let p = at - 1, n = 0; p >= 0 && n < 80; p--, n++) {
    const l = lines[p]!
    if (l.k === '@') return false
    if (l.k === side) continue
    if (IMPORT_OPEN.test(l.text)) return true
    if (l.text.trim() !== '' && !IMPORT_MEMBER.test(l.text)) return false
  }
  return false
}

const squash = (xs: string[]) => xs.join('').replace(/\s+/g, '')
const normSorted = (xs: string[]) => xs.map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean).sort().join('\n')

/** Whether a run of consecutive changed lines (lines[i..j]) deserves an explanation. */
export function explainableRun(lines: DLine[], i: number, j: number): boolean {
  const run = lines.slice(i, j + 1)
  if (!run.some(l => l.k === '+')) return false // pure deletions are shown, not explained
  if (!run.some(l => WORD.test(l.text))) return false // blank or symbol-only
  const del = run.filter(l => l.k === '-').map(l => l.text)
  const add = run.filter(l => l.k === '+').map(l => l.text)
  if (del.length && add.length && squash(del) === squash(add)) return false // whitespace only
  if (del.length && add.length && normSorted(del) === normSorted(add)) return false // pure reorder
  const isImport = (l: DLine, p: number) => IMPORT_LINE.test(l.text) || IMPORT_TAIL.test(l.text) || (IMPORT_MEMBER.test(l.text) && insideImport(lines, i + p))
  return !run.every((l, p) => !WORD.test(l.text) || isImport(l, p))
}

/** Splits the lines into runs of changed lines and marks the last line of each explainable run with its block id. */
export function findBlocks(lines: DLine[], repoPath: string, path: string): Block[] {
  const blocks: Block[] = []
  const seen = new Map<string, number>()
  let i = 0
  while (i < lines.length) {
    if (lines[i]!.k !== '+' && lines[i]!.k !== '-') {
      i++
      continue
    }
    let j = i
    while (j + 1 < lines.length && (lines[j + 1]!.k === '+' || lines[j + 1]!.k === '-')) j++
    if (explainableRun(lines, i, j)) {
      const h = hash(repoPath, path, lines.slice(i, j + 1).map(l => l.k + l.text).join('\n'))
      const n = seen.get(h) ?? 0
      seen.set(h, n + 1)
      const nums = lines.slice(i, j + 1).map(l => l.neu ?? l.old).filter((x): x is number => x !== null)
      const a = nums[0] ?? 0
      const z = nums[nums.length - 1] ?? a
      const b: Block = { id: n ? `${h}.${n}` : h, from: i, to: j, at: j, label: a === z ? `línea ${a}` : `líneas ${a}–${z}` }
      lines[j]!.block = b.id
      blocks.push(b)
    }
    i = j + 1
  }
  return blocks
}

// ---------------------------------------------------------------- parsing

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

/** Parses one file's patch (without the `diff --git` line) into display lines: hunk headers (`@`) and their lines. */
export function parsePatch(text: string): { lines: DLine[]; binary: boolean } {
  const lines: DLine[] = []
  let binary = false
  let inHunk = false
  let o = 0
  let n = 0
  for (const raw of text.split('\n')) {
    const c = raw[0]
    const m = c === '@' ? HUNK_RE.exec(raw) : null
    if (m) {
      inHunk = true
      o = Number(m[1])
      n = Number(m[2])
      lines.push({ k: '@', old: null, neu: null, text: clean(raw) })
    } else if (!inHunk) {
      binary = binary || raw.startsWith('Binary files') || raw.startsWith('GIT binary patch')
    } else if (c === '+') {
      lines.push({ k: '+', old: null, neu: n++, text: shown(raw.slice(1).replace(/\r$/, '')) })
    } else if (c === '-') {
      lines.push({ k: '-', old: o++, neu: null, text: shown(raw.slice(1).replace(/\r$/, '')) })
    } else if (c === ' ') {
      lines.push({ k: ' ', old: o++, neu: n++, text: shown(raw.slice(1).replace(/\r$/, '')) })
    }
  }
  return { lines, binary }
}

export type RawEntry = { s: string; old: string | null; path: string; submodule: boolean; om?: string; nm?: string; oo?: string }

/** Parses `git diff --raw -z`. */
export function parseRaw(out: string): RawEntry[] {
  const toks = out.split('\0')
  const entries: RawEntry[] = []
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!
    if (!t.startsWith(':')) continue
    const f = t.split(/\s+/)
    const s = f[f.length - 1]![0]!
    const old = s === 'R' || s === 'C' ? (toks[++i] ?? null) : null
    const path = toks[++i] ?? ''
    entries.push({ s, old, path, submodule: f[0] === ':160000' || f[1] === '160000', om: f[0]!.slice(1), nm: f[1], oo: f[2] })
  }
  return entries
}

/** Splits `git diff -p` output into one chunk per file (each starting after `diff --git `). */
export function splitPatch(out: string): string[] {
  return out.split(/^diff --git /m).slice(1)
}

/** Changed lines (`+`/`-` after the first hunk header) of some chunks. */
function changedIn(chunks: string[]): number {
  let n = 0
  for (const c of chunks) {
    let inHunk = false
    for (const l of c.split('\n')) {
      if (!inHunk) inHunk = l.startsWith('@@')
      else if (l[0] === '+' || l[0] === '-') n++
    }
  }
  return n
}

function emptyFile(path: string, old: string | null, status: string): FileDiff {
  // `path` and `old` stay exact (git and fs need them); `disp` is what the UI shows.
  const disp = clean(old && old !== path ? `${old} → ${path}` : path)
  return { path, old, status, disp, add: 0, del: 0, lines: [], blocks: [], notes: [] }
}

export const SENSITIVE_NOTE = 'Se muestra aquí, pero nunca se envía a Claude: es un archivo sensible (secretos, claves o credenciales).'
/** The reason a name blocks explaining; sensitive wins when the old or the new name is. */
function blockedOf(e: { path: string; old: string | null }): Blocked | null {
  const a = blockedReason(e.path)
  const b = e.old ? blockedReason(e.old) : null
  return a?.kind === 'sensitive' || b?.kind === 'sensitive' ? { kind: 'sensitive', note: SENSITIVE_NOTE } : (a ?? b)
}

const NEEDS_QUOTE = /[\u0000-\u001f\u007f"\\]/
const UNREADABLE = 'No se pudo leer el diff de este archivo: no se muestra el contenido.'

/**
 * Pairs each raw entry with its patch chunk(s). A type change (file <-> symlink) has one raw entry and two chunks.
 * Every chunk header must end with the entry's new name (when git does not quote it). null = they cannot be told apart.
 * A file whose chunk was cut off (or never arrived) is null in the result.
 */
export function alignChunks(entries: RawEntry[], chunks: string[], truncated: boolean): (string | string[] | null)[] | null {
  const out: (string | string[] | null)[] = []
  let at = 0
  for (const e of entries) {
    const need = e.s === 'T' ? 2 : 1
    if (at + need > chunks.length || (truncated && at + need >= chunks.length)) {
      if (!truncated) return null
      out.push(null) // cut off or never arrived
      at = chunks.length
      continue
    }
    for (let k = 0; k < need; k++) {
      const h = chunks[at + k]!.split('\n', 1)[0]!
      if (!NEEDS_QUOTE.test(e.path) && !h.endsWith(` b/${e.path}`)) return null
    }
    out.push(need === 2 ? chunks.slice(at, at + 2) : chunks[at]!)
    at += need
  }
  return !truncated && at !== chunks.length ? null : out
}

function finish(f: FileDiff, repoPath: string, blocked: Blocked | null, noBlocks = false): FileDiff {
  f.add = Math.max(f.add, f.lines.reduce((s, l) => s + (l.k === '+' ? 1 : 0), 0))
  f.del = Math.max(f.del, f.lines.reduce((s, l) => s + (l.k === '-' ? 1 : 0), 0))
  if (blocked) f.notes.unshift(blocked.note)
  if (!blocked && !noBlocks && f.lines.length) f.blocks = findBlocks(f.lines, repoPath, f.path)
  return f
}

const BIN_TYPES: Record<string, string> = { png: 'PNG', jpg: 'JPEG', jpeg: 'JPEG', gif: 'GIF', webp: 'WebP', ico: 'ICO', bmp: 'BMP', pdf: 'PDF', zip: 'ZIP', gz: 'GZIP', tar: 'TAR', '7z': '7z', woff: 'WOFF', woff2: 'WOFF2', ttf: 'TTF', otf: 'OTF', mp3: 'MP3', mp4: 'MP4', mov: 'MOV', wasm: 'WASM', sqlite: 'SQLite', db: 'DB', exe: 'EXE', dll: 'DLL', so: 'SO', dylib: 'DYLIB', jar: 'JAR', class: 'CLASS', psd: 'PSD' }
export const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`)
export function binaryNote(path: string, size?: string): string {
  const ext = path.includes('.') ? path.slice(path.lastIndexOf('.') + 1).toLowerCase() : ''
  const type = BIN_TYPES[ext] ?? (ext && ext.length < 8 ? ext.toUpperCase() : 'sin tipo conocido')
  return `Archivo binario (${type}${size ? ', ' + size : ''}): no se muestra el contenido.`
}

/** Extra facts the loader knows: `missing` changed lines cut off (-1 = unknown), the file's real totals, a size text for binaries. */
export type Extra = { missing?: number; add?: number; del?: number; size?: string }

/** Builds one tracked file from its raw entry and patch chunk(s). null = its diff could not be read. */
export function makeFile(repoPath: string, e: RawEntry, chunk: string | string[] | null, x: Extra = {}): FileDiff {
  const f = emptyFile(e.path, e.old, e.s)
  const blocked = blockedOf(e)
  const noBlocks = e.s === 'T' || e.submodule || e.nm === '120000' || e.nm === '160000'
  if (e.s === 'T') f.notes.push('Cambió de tipo (archivo, enlace u otro): se muestran los dos lados; no se explica.')
  else if (e.submodule) f.notes.push('Submódulo: se muestra el commit al que apunta; no se explica.')
  else if (e.nm === '120000' || e.om === '120000') f.notes.push('Enlace simbólico: se muestra a dónde apunta; no se explica.')
  if (chunk === null) {
    f.notes.push(UNREADABLE)
    return finish(f, repoPath, blocked, true)
  }
  let binary = false
  for (const c of typeof chunk === 'string' ? [chunk] : chunk) {
    const p = parsePatch(c)
    binary = binary || p.binary
    f.lines = f.lines.concat(p.lines)
  }
  if (binary) {
    f.lines = []
    f.notes.push(binaryNote(e.path, x.size))
  } else if (!f.lines.length) {
    f.notes.push(e.s === 'R' || e.s === 'C' ? 'Solo se renombró o copió el archivo.' : 'Sin cambios de contenido (permisos u otro metadato).')
  }
  if (x.missing) {
    f.add = x.add ?? 0
    f.del = x.del ?? 0
    f.notes.push(x.missing > 0 ? `Faltan ${x.missing} líneas: la salida de git superó 4 MiB y se cortó.` : 'La salida de git superó 4 MiB y se cortó; no se pudo contar cuántas líneas faltan.')
  }
  return finish(f, repoPath, blocked, noBlocks)
}

const DIFF_OPTS = ['--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/']
const notRead = (path: string, note: string): FileDiff => {
  const f = emptyFile(path, null, 'A')
  f.notes.push(note)
  return f
}

/** Facts about a possibly cut single-file output: drops the partial last line, counts the lines that never arrived. */
async function cutInfo(env: GitEnv, cwd: string, out: string, numstat: string[]): Promise<{ out: string; x: Extra }> {
  const whole = out.slice(0, out.lastIndexOf('\n') + 1)
  const n = await env.git(cwd, numstat).catch(() => null)
  const m = n && n.code <= 1 ? /^(\d+)\t(\d+)\t/.exec(n.out) : null
  if (!m) return { out: whole, x: { missing: -1 } }
  const shown = changedIn(splitPatch(whole))
  return { out: whole, x: { missing: Math.max(1, Number(m[1]) + Number(m[2]) - shown), add: Number(m[1]), del: Number(m[2]) } }
}

/** Builds a tracked file after fetching its binary size, when its chunk says it is binary. */
async function build(env: GitEnv, repoPath: string, e: RawEntry, chunk: string | string[] | null, x: Extra = {}): Promise<FileDiff> {
  if (typeof chunk === 'string' && /^(Binary files|GIT binary patch)/m.test(chunk)) {
    const parts: string[] = []
    if (e.s !== 'A' && e.oo && !/^0+$/.test(e.oo)) {
      const r = await env.git(repoPath, ['cat-file', '-s', e.oo]).catch(() => null)
      if (r && !r.code) parts.push(fmtSize(Number(r.out.trim())))
    }
    if (e.s !== 'D') {
      const s = await env.stat(repoPath.replace(/\/$/, '') + '/' + e.path)
      if (s) parts.push(fmtSize(s.size))
    }
    x = { ...x, size: parts.join(' → ') }
  }
  return makeFile(repoPath, e, chunk, x)
}

/** One file's own diff (literal pathspecs, old and new name so renames pair up). Used when the whole-repo output is unusable. */
async function loadOne(env: GitEnv, repoPath: string, base: string, opts: string[], e: RawEntry): Promise<FileDiff> {
  const names = (e.old && e.old !== e.path ? [e.old, e.path] : [e.path]).map(n => ':(literal)' + n)
  const r = await env.git(repoPath, ['diff', ...opts, '-p', base, '--', ...names]).catch(() => null)
  if (!r || r.code) return makeFile(repoPath, e, null)
  let out = r.out
  let x: Extra = {}
  if (r.truncated) ({ out, x } = await cutInfo(env, repoPath, out, ['diff', ...opts, '--numstat', '-z', base, '--', ...names]))
  const chunks = splitPatch(out)
  if (!chunks.length || (!r.truncated && chunks.length !== (e.s === 'T' ? 2 : 1))) return makeFile(repoPath, e, null)
  return build(env, repoPath, e, e.s === 'T' ? chunks : chunks[0]!, x)
}

const NESTED = 'Repositorio de git anidado sin seguimiento: no se muestra su contenido (sus cambios están en su propio repositorio).'
const NO_READ = 'No se pudo leer este archivo: no se muestra su contenido.'
const READ_MAX = 1_000_000

/** An untracked file: all its lines are additions. Symlinks and big files go through `git diff --no-index` (never follows a link). */
export async function untrackedFile(env: GitEnv, repoPath: string, rel: string): Promise<FileDiff> {
  const blocked = blockedOf({ path: rel, old: null })
  if (rel.endsWith('/')) return finish(notRead(rel, NESTED), repoPath, blocked, true)
  const f = emptyFile(rel, null, 'A')
  const abs = repoPath.replace(/\/$/, '') + '/' + rel
  const info = await env.stat(abs)
  if (info && !info.isLink && info.kind !== 'file') {
    f.notes.push('No es un archivo regular (carpeta, socket u otro): no se muestra el contenido.')
    return finish(f, repoPath, blocked, true)
  }
  const size = info && !info.isLink ? fmtSize(info.size) : undefined
  if (!info || info.isLink || info.size > READ_MAX) {
    const args = ['diff', '--no-index', ...DIFF_OPTS, '-p', '--', '/dev/null', rel]
    const r = await env.git(repoPath, args).catch(() => null)
    if (!r || r.code > 1 || !r.out) return finish(notRead(rel, NO_READ), repoPath, blocked, true)
    let out = r.out
    let x: Extra = {}
    if (r.truncated) ({ out, x } = await cutInfo(env, repoPath, out, ['diff', '--no-index', '--numstat', '--', '/dev/null', rel]))
    const e: RawEntry = { s: 'A', old: null, path: rel, submodule: false, om: '000000', nm: info?.isLink || !info ? '120000' : '100644' }
    const chunks = splitPatch(out)
    return makeFile(repoPath, e, chunks[0] ?? null, { ...x, size })
  }
  const data = await env.read(abs)
  if (data === null) return finish(notRead(rel, NO_READ), repoPath, blocked, true)
  if (data.slice(0, 8000).includes('\0')) f.notes.push(binaryNote(rel, size))
  else if (data === '') f.notes.push('Archivo vacío.')
  else {
    const rows = data.split('\n')
    if (rows[rows.length - 1] === '') rows.pop()
    f.lines = [{ k: '@', old: null, neu: null, text: `@@ -0,0 +1,${rows.length} @@ archivo nuevo sin seguimiento` }]
    rows.forEach((t, i) => f.lines.push({ k: '+', old: null, neu: i + 1, text: shown(t.replace(/\r$/, '')) }))
  }
  return finish(f, repoPath, blocked)
}

// ------------------------------------------------------------------- loader

const sh = (r: GitResult) => {
  if (r.code) throw new Error(clean(r.err.trim()).slice(0, 200) || `git terminó con código ${r.code}`)
  return r
}

async function pool<T, R>(items: T[], fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i]!, i)
      }
    }),
  )
  return out
}

/** All uncommitted changes of a repo (staged, unstaged, untracked non-ignored). Never writes. */
export async function loadRepo(env: GitEnv, path: string): Promise<Repo> {
  const { git } = env
  const head = await git(path, ['rev-parse', '-q', '--verify', 'HEAD'])
  const base = head.code === 0 ? 'HEAD' : sh(await git(path, ['hash-object', '-t', 'tree', '/dev/null'])).out.trim()
  const opts = ['-M', '--no-ext-diff', '--no-textconv', '--no-color', '-U3', '--src-prefix=a/', '--dst-prefix=b/']
  const [br, raw, patch, others] = await Promise.all([
    git(path, ['symbolic-ref', '-q', '--short', 'HEAD']),
    git(path, ['diff', ...opts, '--raw', '--no-abbrev', '-z', base]).then(sh),
    git(path, ['diff', ...opts, '-p', base]).then(sh),
    git(path, ['ls-files', '-z', '--others', '--exclude-standard']).then(sh),
  ])
  let branch = br.out.trim()
  if (!branch) branch = 'detached ' + (await git(path, ['rev-parse', '--short', 'HEAD'])).out.trim()
  const entries = parseRaw(raw.out)
  let lost = ''
  if (raw.truncated) {
    entries.pop() // the last one may be cut
    const n = /(\d+) files? changed/.exec((await git(path, ['diff', ...opts, '--shortstat', base])).out)
    lost = n ? `Faltan archivos por mostrar: ${Math.max(1, Number(n[1]) - entries.length)}.` : 'Faltan archivos por mostrar.'
  }
  if (others.truncated) lost = (lost ? lost + ' ' : '') + 'Faltan archivos sin seguimiento por mostrar.'
  const chunks = splitPatch(patch.out)
  const repo: Repo = { path, branch: clean(branch), disp: clean(path), files: [], notice: '' }
  // Names always come from the raw entries (-z), never from the patch headers. When the whole-repo output is cut
  // (files after the cut) or cannot be paired, each affected file is asked for on its own.
  const paired = alignChunks(entries, chunks, patch.truncated || raw.truncated)
  const files = await pool(entries, (e, i) => {
    const c = paired?.[i]
    return c ? build(env, path, e, c) : loadOne(env, path, base, opts, e)
  })
  repo.notice = lost
  const rels = (others.truncated ? others.out.slice(0, others.out.lastIndexOf('\0') + 1) : others.out).split('\0').filter(Boolean)
  const extra = await pool(rels, r => untrackedFile(env, path, r).catch(() => finish(notRead(r, NO_READ), path, blockedOf({ path: r, old: null }), true)))
  files.push(...extra)
  repo.files = files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return repo
}

/** Cheap state of a repo: HEAD, status and size/date of each dirty file. Equal strings mean nothing changed. */
export async function fingerprint(env: GitEnv, path: string): Promise<string> {
  const [head, status] = await Promise.all([env.git(path, ['rev-parse', '-q', '--verify', 'HEAD']), env.git(path, ['status', '--porcelain=v1', '-b', '-z', '-uall'])])
  const toks = status.out.split('\0')
  const dirty: string[] = []
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i]!
    if (t.length <= 3) continue
    dirty.push(t.slice(3))
    if (t[0] === 'R' || t[0] === 'C' || t[1] === 'R' || t[1] === 'C') i++
  }
  // ponytail: stamps for the first 300 dirty files only; past that, status text alone decides. Ceiling: a re-edit of
  // the 301st file without a status change shows on the next real change.
  const stamps = await Promise.all(dirty.slice(0, 300).map(async p => {
    const s = await env.stat(path.replace(/\/$/, '') + '/' + p)
    return s ? `${s.mtimeMs}:${s.size}:${s.real ?? ''}` : '-'
  }))
  return hash(head.out, status.out, stamps.join('|'))
}

/** The git root (repo or worktree) holding `path`, climbing to the nearest existing folder; null when none. */
export async function gitRoot(env: GitEnv, path: string): Promise<string | null> {
  let dir = path.replace(/\/+$/, '') || '/'
  for (let i = 0; i < 40; i++) {
    const r = await env.git(dir, ['rev-parse', '--show-toplevel']).catch(() => null)
    if (r && r.code === 0) return r.out.trim() || null
    if (r && !/cannot change to|No such file|not a directory/i.test(r.err)) return null
    const up = dir.slice(0, dir.lastIndexOf('/')) || '/'
    if (up === dir) return null
    dir = up
  }
  return null
}
