// The directories from which each real `git commit` of a Bash command runs.
// Real = not --dry-run. No bypass: every commit asks. shlex rules (posix, punctuation_chars, whitespace_split) are
// reproduced state by state, comments included.

const SEPARATORS = new Set('();|&')
const PUNCT = new Set('();<>|&')
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/
// Words that run another command, with the options that take a value (their other options are skipped alone).
const WRAPPERS: Record<string, string[]> = {
  env: ['-u', '-C', '--unset', '--chdir'],
  command: [],
  exec: ['-a'],
  time: ['-f', '-o', '--format', '--output'],
  nohup: [],
  nice: ['-n'],
  sudo: ['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U', '-D', '-R', '-T'],
  doas: ['-u', '-C'],
  timeout: ['-s', '-k', '--signal', '--kill-after'],
  xargs: ['-n', '-I', '-P', '-L', '-s', '-d', '-E', '-a', '-l'],
  stdbuf: ['-i', '-o', '-e'],
  setsid: [],
  caffeinate: ['-t', '-w'],
  builtin: [],
  watch: ['-n', '-d', '--interval'],
}
const KEYWORDS = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done'])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])
// `git` followed anywhere by `commit`. Linear: the first `git` is searched, then `commit` after it (a single `[\s\S]*` pattern is quadratic).
function readsCommit(s: string): boolean {
  const m = /\bgit\b/.exec(s)
  return m !== null && /\bcommit\b/.test(s.slice(m.index + 3))
}
// `-c`, `-lc`, `-ec`: a short-option cluster with a c (no regex: a long run of c's would backtrack quadratically)
const isShellC = (a: string) => a.length > 1 && a[0] === '-' && a[1] !== '-' && a.includes('c') && ![...a.slice(1)].some(ch => !/[a-zA-Z]/.test(ch))
const MAX_PARSE = 50_000
const EXEC_FLAGS = new Set(['-exec', '-execdir', '-ok', '-okdir'])

/** The command cannot be tokenized (unclosed quote or trailing backslash). */
export class UnparsableCommand extends Error {}

/** shlex.shlex(s, posix=True, punctuation_chars=True) with whitespace_split=True. */
function tokens(s: string): string[] {
  const out: string[] = []
  const chars = [...s]
  let i = 0
  let token = ''
  let quoted = false
  let state = ' ' // ' ' start, 'a' word, 'c' punctuation, a quote char, or '\\' (escape, back to `back`)
  let back = 'a'
  const push = () => {
    if (token !== '' || quoted) out.push(token)
    token = ''
    quoted = false
  }
  const skipLine = () => {
    while (i < chars.length && chars[i] !== '\n') i++
  }
  for (;;) {
    const c = i < chars.length ? chars[i++]! : ''
    if (state === ' ') {
      if (!c) return out
      if (c === '\n') out.push(';')
      else if (c === ' ' || c === '\t' || c === '\r') push()
      else if (c === '#') skipLine()
      else if (c === '\\') [back, state] = ['a', '\\']
      else if (PUNCT.has(c)) [token, state] = [c, 'c']
      else if (c === "'" || c === '"') state = c
      else [token, state] = [c, 'a']
    } else if (state === 'a' || state === 'c') {
      if (!c) {
        push()
        return out
      }
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
        push()
        if (c === '\n') out.push(';')
        state = ' '
      } else if (state === 'c') {
        if (PUNCT.has(c)) token += c
        else {
          i--
          push()
          state = ' '
        }
      } else if (c === "'" || c === '"') state = c
      else if (c === '\\') [back, state] = ['a', '\\']
      else if (PUNCT.has(c)) {
        i--
        push()
        state = ' '
      } else token += c
    } else if (state === '\\') {
      if (!c) throw new UnparsableCommand('No escaped character')
      // a backslash before a newline joins the lines (outside single quotes, which never reach this state)
      if (c === '\n' || (c === '\r' && chars[i] === '\n')) {
        if (c === '\r') i++
        state = back
        continue
      }
      // inside double quotes a backslash only escapes `"` and `\`; otherwise it stays
      if ((back === '"' || back === "'") && c !== back && c !== '\\') token += '\\'
      token += c
      state = back
    } else {
      quoted = true
      if (!c) throw new UnparsableCommand('No closing quotation')
      if (c === state) state = 'a'
      else if (c === '\\' && state === '"') [back, state] = ['"', '\\']
      else token += c
    }
  }
}

function* segments(command: string): Generator<string[]> {
  let seg: string[] = []
  for (const tok of tokens(command)) {
    if (tok && [...tok].every(c => SEPARATORS.has(c))) {
      if (seg.length) yield seg
      seg = []
    } else seg.push(tok)
  }
  if (seg.length) yield seg
}

// ponytail: `~user` is not looked up (the system would be asked); only `~` and `~/...` are expanded.
const expandUser = (p: string, home: string) => (p === '~' ? home : p.startsWith('~/') ? home + p.slice(1) : p)

function normpath(p: string): string {
  if (!p) return '.'
  const initial = p.startsWith('/') ? (p.startsWith('//') && !p.startsWith('///') ? 2 : 1) : 0
  const out: string[] = []
  for (const c of p.split('/')) {
    if (c === '' || c === '.') continue
    if (c !== '..' || (!initial && !out.length) || out[out.length - 1] === '..') out.push(c)
    else if (out.length) out.pop()
  }
  const path = '/'.repeat(initial) + out.join('/')
  return path || '.'
}

const join = (base: string, p: string) => (p.startsWith('/') ? p : base.endsWith('/') ? base + p : base + '/' + p)

const base = (w: string) => w.split('/').pop()!
// Options of `git commit` whose value is the next word (and may say anything, e.g. a message "--dry-run: x").
const VALUE_OPTS = new Set(['--message', '--file', '--reuse-message', '--reedit-message', '--template', '--author', '--date', '--cleanup', '--fixup', '--squash', '--trailer'])

/** Directory of the real `git commit` whose `git` word is seg[g], or null (not a commit, or --dry-run). */
function gitCommit(seg: string[], g: number, cwd: string, home: string): string | null {
  let where = cwd
  let j = g + 1
  while (j < seg.length && seg[j]!.startsWith('-')) {
    if (seg[j] === '-C' && j + 1 < seg.length) {
      where = normpath(join(where, expandUser(seg[j + 1]!, home)))
      j += 2
    } else if (['-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'].includes(seg[j]!)) j += 2
    else j++
  }
  if (seg[j] !== 'commit') return null
  for (let k = j + 1; k < seg.length; k++) {
    const a = seg[k]!
    if (a === '--dry-run' || a.startsWith('--dry-run=')) return null
    if (VALUE_OPTS.has(a) || /^-[a-zA-Z]*[mFCct]$/.test(a)) k++
  }
  return where
}

/**
 * Directories from which each real `git commit` of `command` runs. The gate asks before EVERY commit, so what is not
 * parsed with certainty (an unclosed quote, `$(...)`, backticks, a command word from a variable) answers `[cwd]` when
 * it reads `git ... commit`; plain mentions parsed with certainty (`echo "git commit"`, `git log --grep commit`) answer `[]`.
 */
function commitDirsRaw(command: string, cwd: string, home: string, depth = 0): string[] {
  let segs: string[][]
  try {
    segs = [...segments(command)]
  } catch (e) {
    if (!(e instanceof UnparsableCommand)) throw e
    return readsCommit(command) ? [cwd] : []
  }
  if (depth >= 4) return readsCommit(command) ? [cwd] : [] // nested too deep to follow: ask if it reads `git ... commit`
  const found: string[] = []
  let unsure = /\$\(|`|<\(|>\(/.test(command)
  let budget = 200 // nested find -exec scans in total (each can branch: without a shared cap it is exponential)
  const scan = (seg: string[], nest = 0): void => {
    if (--budget < 0 || nest > 8) {
      unsure = true // too many nested wrappers to follow
      return
    }
    let splits = 0
    let i = 0
    for (let guard = 0; guard < 10_000; guard++) {
      const w = seg[i]
      if (w === undefined) break
      if (ENV_ASSIGN.test(w) || KEYWORDS.has(w)) i++
      else if (base(w) in WRAPPERS) {
        const valued = WRAPPERS[base(w)]!
        const isEnv = base(w) === 'env'
        i++
        let split = false
        while (i < seg.length && seg[i]!.startsWith('-')) {
          const a = seg[i]!
          if (isEnv && splits++ >= 20) unsure = true
          else if (isEnv && (a === '--split-string' || a.startsWith('--split-string=') || (/^-[a-zA-Z]*S/.test(a) && !a.startsWith('--')))) {
            // env -S "git commit": the value is a command line of its own
            const attached = a.startsWith('--split-string=') ? a.slice(15) : a.startsWith('--') ? undefined : a.slice(a.indexOf('S') + 1)
            const value = attached ? attached : seg[i + 1] ?? ''
            let words: string[] = []
            try {
              words = tokens(value)
            } catch {
              unsure = true
            }
            seg = [...seg.slice(0, i), ...words, ...seg.slice(i + (attached ? 1 : 2))]
            split = true
            break
          }
          i += valued.includes(a) ? 2 : 1
        }
        if (split) continue
        if (base(w) === 'timeout' && /^\d+(\.\d+)?[smhd]?$/.test(seg[i] ?? '')) i++
      } else break
    }
    if (i >= seg.length) return
    const word = seg[i]!
    if (word.startsWith('$')) unsure = true
    if (word === 'cd') {
      const args = seg.slice(i + 1).filter(a => a !== '--')
      const target = expandUser(args[0] ?? '~', home)
      if (!target.includes('$') && !target.includes('`')) cwd = normpath(join(cwd, target))
    } else if (word === 'eval') found.push(...commitDirsRaw(seg.slice(i + 1).join(' '), cwd, home, depth + 1))
    else if (SHELLS.has(base(word)) || base(word) === 'su' || base(word) === 'script') {
      const c = seg.findIndex((a, k) => k > i && (isShellC(a) || (a === '-c' || a === '--command')))
      if (c >= 0 && seg[c + 1] !== undefined) found.push(...commitDirsRaw(seg[c + 1]!, cwd, home, depth + 1))
      else if (SHELLS.has(base(word)) && !seg.slice(i + 1).some(a => !a.startsWith('-')) ) unsure = true // reads the script from stdin
    } else if (base(word) === 'find') {
      seg.forEach((a, k) => {
        if (k > i && budget > 0 && EXEC_FLAGS.has(a)) scan(seg.slice(k + 1), nest + 1)
      })
    } else if (base(word) === 'git') {
      const where = gitCommit(seg, i, cwd, home)
      if (where) found.push(where)
    }
  }
  for (const seg of segs) scan(seg)
  return found.length || !unsure || !readsCommit(command) ? found : [cwd]
}

/** Never throws: anything that breaks the analysis asks when the text reads `git ... commit`. */
export function commitDirs(command: string, cwd: string, home = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.HOME ?? '/'): string[] {
  // Over 50 KB the tokenizer is too slow in the plugin engine: no parsing, ask if it reads `git ... commit`.
  if (command.length > MAX_PARSE) return readsCommit(command) ? [cwd] : []
  try {
    return commitDirsRaw(command, cwd, home)
  } catch {
    return readsCommit(command) ? [cwd] : []
  }
}
