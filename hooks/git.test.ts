import { expect, test } from 'claude-code/testing'

import { fingerprint, alignChunks, blockedReason, clean, explainableRun, findBlocks, loadRepo, makeFile, parsePatch, parseRaw, splitPatch } from './git'
import type { GitEnv } from './git'
import type { DLine } from './git'

const kind = (p: string) => blockedReason(p)?.kind ?? null
const d = (k: DLine['k'], text: string): DLine => ({ k, old: null, neu: null, text })

test('sensitive, generated, docs and catalogs are told apart by name', async () => {
  for (const p of ['.env', '.ENV.local', 'a/id_rsa.pub', 'x/Server.PEM', 'my.key', 'AWS_Credentials.json', 'client_secret.json']) expect(kind(p)).toBe('sensitive')
  for (const p of ['package-lock.json', 'a/yarn.lock', 'app.min.js', 'dist/x.js']) expect(kind(p)).toBe('generated')
  for (const p of ['src/locales/es-419.json', 'src/i18n/locales/fr-ca.json', 'src/i18n/es.json', 'locales/en/common.json', 'ios/de.lproj/Localizable.strings', 'po/app.pot', 'lib/l10n/app_es.arb'])
    expect(kind(p)).toBe('catalog')
  // Translation code and config are explained.
  for (const p of ['scripts/sync-i18n.mjs', 'src/locales/index.ts', 'src/locales/locales.test.ts', 'src/i18n/routes.json', 'src/i18n/helpers.ts', 'src/data/i18n/load-locale-messages.ts', 'scripts/i18n-untranslated-allowlist.json', 'next-i18next.config.js', 'src/app.py'])
    expect(kind(p)).toBe(null)
  for (const p of ['README.md', 'docs/a.txt', 'CHANGELOG.markdown', 'notes/Todo.TXT']) expect(kind(p)).toBe('doc')
  for (const p of ['requirements-dev.txt', 'requirements.txt', 'constraints-py311.txt', 'CMakeLists.txt', 'page.mdx']) expect(kind(p)).toBe(null)
  expect(blockedReason('.env')?.note).toContain('nunca se envía a Claude')
})

test('clean strips controls and expands tabs; parsePatch numbers lines and drops CR', async () => {
  expect(clean('a\u001b[31mb\tc')).not.toContain('\u001b')
  expect(clean('a\tb')).toBe('a   b')
  const { lines } = parsePatch('index 1..2\n--- a/x\n+++ b/x\n@@ -10,4 +20,5 @@ fn\n ctx\n-old\r\n+new\r\n+more\n ctx2\n')
  expect(lines.map(l => l.k).join('')).toBe('@ -++ ')
  expect(lines[2]).toMatchObject({ k: '-', old: 11, neu: null, text: 'old' })
  expect(lines[3]).toMatchObject({ k: '+', neu: 21, text: 'new' })
  expect(lines[5]).toMatchObject({ k: ' ', old: 12, neu: 23 })
  expect(parsePatch('Binary files a/x and b/x differ\n').binary).toBe(true)
})

test('the icon goes on the last changed line of each run; skipped runs get none', async () => {
  const run = [d(' ', 'x'), d('-', 'const a = 1'), d('-', 'const b = 2'), d('+', 'const a = 10'), d('+', 'const b = 20'), d(' ', 'y'), d('+', 'return total'), d(' ', 'z')]
  const blocks = findBlocks(run, '/r', 'a.ts')
  expect(blocks.map(b => b.at)).toEqual([4, 6])
  expect(run[4]!.block).toBe(blocks[0]!.id)
  expect(run[1]!.block).toBeUndefined()
  // Same content, same id; other path, other id; duplicates get a suffix.
  expect(findBlocks([d('+', 'return total')], '/r', 'a.ts')[0]!.id).toBe(blocks[1]!.id)
  expect(findBlocks([d('+', 'return total')], '/r', 'b.ts')[0]!.id).not.toBe(blocks[1]!.id)
  const twice = findBlocks([d('+', 'same'), d(' ', ''), d('+', 'same')], '/r', 'a.ts')
  expect(twice[1]!.id).toBe(`${twice[0]!.id}.1`)
})

test('imports-only, blank, symbol-only, whitespace-only and reorder have no icon', async () => {
  const ex = (...ls: DLine[]) => explainableRun(ls, 0, ls.length - 1)
  expect(ex(d('+', "import { a } from 'a'"), d('+', 'from x import y'))).toBe(false)
  expect(ex(d('+', ''), d('+', '   '))).toBe(false)
  expect(ex(d('+', '});'), d('-', '}'))).toBe(false)
  expect(ex(d('-', '  foo( a, b )'), d('+', 'foo(a,b)'))).toBe(false)
  expect(ex(d('-', 'one'), d('-', 'two'), d('+', 'two'), d('+', 'one'))).toBe(false)
  // Multi-line import members are imports too.
  expect(ex(d(' ', 'import {'), d('+', '  extra,'), d(' ', "} from 'm'")) ).toBe(false)
  const lines = [d(' ', 'import {'), d('+', '  extra,'), d(' ', "} from 'm'")]
  expect(findBlocks(lines, '/r', 'a.ts')).toEqual([])
  // Imports mixed into a larger block keep the icon.
  expect(ex(d('+', "import { a } from 'a'"), d('+', 'const v = a + 1'))).toBe(true)
})

test('parseRaw reads -z names with spaces, newlines and unicode, renames and submodules', async () => {
  const out = ':100644 100644 aaa bbb M\0src/a b.ts\0:100644 100644 aaa bbb R086\0old\nname.ts\0nuevo ñandú.ts\0:160000 160000 aaa bbb M\0vendor/lib\0:000000 100644 0000 bbb A\0x.ts\0'
  const e = parseRaw(out)
  expect(e.map(x => x.path)).toEqual(['src/a b.ts', 'nuevo ñandú.ts', 'vendor/lib', 'x.ts'])
  expect(e[1]).toMatchObject({ s: 'R', old: 'old\nname.ts' })
  expect(e[2]!.submodule).toBe(true)
  expect(splitPatch('diff --git a/x b/x\n+a\ndiff --git a/y b/y\n+b\n')).toHaveLength(2)
})

test('makeFile: notes for binary, rename, submodule, truncation and large files; sensitive is never kept', async () => {
  const E = (s: string, path: string, over: object = {}) => ({ s, old: null, path, submodule: false, ...over })
  expect(makeFile('/r', E('M', 'img.png'), 'index 1..2\nBinary files a/img.png and b/img.png differ\n').notes[0]).toContain('binario')
  expect(makeFile('/r', E('R', 'b.ts', { old: 'a.ts' }), 'similarity index 100%\n').notes[0]).toContain('renombró')
  expect(makeFile('/r', E('M', 'lib', { submodule: true }), '').notes[0]).toContain('Submódulo')
  expect(makeFile('/r', E('M', 'cut.ts'), null).notes[0]).toContain('No se pudo leer')
  const cut = makeFile('/r', E('M', 'cut.ts'), '@@ -1 +1 @@\n-a\n+b\n', { missing: 7, add: 10, del: 0 })
  expect(cut.notes.join()).toContain('Faltan 7 líneas')
  expect(cut.add).toBe(10)
  expect(makeFile('/r', E('M', 'a.png'), 'Binary files a/a.png and b/a.png differ\n', { size: '1 KB → 2 KB' }).notes[0]).toBe('Archivo binario (PNG, 1 KB → 2 KB): no se muestra el contenido.')
  const link = makeFile('/r', E('M', 'ln', { om: '120000', nm: '120000' }), '@@ -1 +1 @@\n-a.ts\n+b.ts\n\\ No newline at end of file\n')
  expect(link.lines.length).toBe(3)
  expect(link.blocks).toEqual([])
  const sub = makeFile('/r', E('M', 'lib', { submodule: true, nm: '160000' }), '@@ -1 +1 @@\n-Subproject commit aaa\n+Subproject commit bbb\n')
  expect(sub.lines.length).toBe(3)
  expect(sub.blocks).toEqual([])
  const long = makeFile('/r', E('M', 'min.ts'), '@@ -0,0 +1 @@\n+' + 'x'.repeat(5000) + '\n')
  expect(long.lines[1]!.text).toContain('faltan 3000 caracteres')

  const big = '@@ -1,0 +1,2100 @@\n' + Array.from({ length: 2100 }, (_, i) => `+linea ${i}`).join('\n')
  const f = makeFile('/r', E('M', 'big.ts'), big)
  expect(f.lines.length).toBe(2101)
  expect(f.add).toBe(2100)

  const secret = makeFile('/r', E('M', '.env'), '@@ -1 +1 @@\n-TOK' + 'EN=viejo-' + 'valor\n+TOK' + 'EN=nuevo-' + 'valor\n')
  expect(secret.lines.length).toBe(3)
  expect(secret.blocks).toEqual([])
  expect(secret.notes[0]).toContain('nunca se envía a Claude')

  const lock = makeFile('/r', E('M', 'package-lock.json'), '@@ -1 +1 @@\n-"a": 1\n+"a": 2\n')
  expect(lock.lines.length).toBe(3)
  expect(lock.blocks).toEqual([])
  const doc = makeFile('/r', E('M', 'README.md'), '@@ -1 +1 @@\n-hola\n+adios\n')
  expect(doc.blocks).toEqual([])
  expect(doc.notes[0]).toContain('No se explica')
  expect(makeFile('/r', E('M', 'src/i18n/es.json'), '@@ -1 +1 @@\n-"a": "x"\n+"a": "y"\n').blocks).toEqual([])
})

// A fake git: `raw` (-z) and `patch` outputs as the real one would give them.
const fakeEnv = (raw: string, patch: string): GitEnv => ({
  git: async (_cwd, args) => {
    const out = args.includes('--raw') ? raw : args.includes('-p') ? patch : args[0] === 'symbolic-ref' ? 'main\n' : args[0] === 'rev-parse' ? 'abc\n' : ''
    return { code: 0, out, err: '', truncated: false }
  },
  stat: async () => null,
  read: async () => null,
})
const chunk = (a: string, b: string, body = '@@ -1 +1 @@\n-uno\n+dos\n') => `diff --git a/${a} b/${b}\nindex 1..2 100644\n--- a/${a}\n+++ b/${b}\n${body}`

test('type change: one raw entry, two chunks, matched without rebuilding names from headers', async () => {
  const raw = ':100644 120000 aaa bbb T\0link.ts\0:100644 100644 aaa bbb M\0src/ok.ts\0'
  const patch = chunk('link.ts', 'link.ts', '@@ -1 +0,0 @@\n-const a = 1\n') + chunk('link.ts', 'link.ts', '@@ -0,0 +1 @@\n+x\n') + chunk('src/ok.ts', 'src/ok.ts')
  const repo = await loadRepo(fakeEnv(raw, patch), '/r')
  const [link, ok] = repo.files
  expect(link!.path).toBe('link.ts')
  expect(link!.lines.length).toBe(4)
  expect(link!.blocks).toEqual([])
  expect(link!.notes[0]).toContain('Cambió de tipo')
  expect(ok!.blocks.length).toBe(1)
  expect(alignChunks(parseRaw(raw), splitPatch(patch), false)![0]).toHaveLength(2)
})

test('counts that do not match: no content and no blocks, names stay the raw ones (a file renamed to .env)', async () => {
  // x.ts was renamed to .env, but the patch carries x.ts's header only once and a stray extra chunk.
  const raw = ':100644 100644 aaa bbb R100\0x.ts\0.env\0:100644 100644 aaa bbb M\0a.ts\0'
  const patch = chunk('x.ts', 'x.ts', '@@ -1 +1 @@\n-TOK' + 'EN=viejo-' + 'valor\n+TOK' + 'EN=nuevo-' + 'valor\n') + chunk('a.ts', 'a.ts') + chunk('b.ts', 'b.ts')
  const repo = await loadRepo(fakeEnv(raw, patch), '/r')
  expect(repo.files.map(f => f.path)).toEqual(['.env', 'a.ts'])
  for (const f of repo.files) {
    expect(f.lines).toEqual([])
    expect(f.blocks).toEqual([])
  }
  expect(JSON.stringify(repo)).not.toContain('valor')
  expect(repo.files[0]!.notes.join()).toContain('No se pudo leer el diff')
  // A header that names another file than the entry is a mismatch as well.
  expect(alignChunks(parseRaw(':100644 100644 a b M\0a.ts\0'), [chunk('b.ts', 'b.ts')], false)).toBe(null)
})

test('more sensitive names: *.env, .htpasswd, *.p8, tfstate, secret folders, lockfiles; plain source stays explainable', async () => {
  for (const p of ['prod.env', 'deploy/staging.env', '.htpasswd', 'AuthKey_ABC.p8', 'infra/terraform.tfstate', 'infra/terraform.tfstate.backup', 'home/.ssh/config', 'x/.aws/config', 'x/.gnupg/pubring.kbx', 'app/secrets/db.yaml', 'a/Secrets/x.ts'])
    expect(kind(p)).toBe('sensitive')
  for (const p of ['bun.lockb', 'packages.lock.json', 'sub/.terraform.lock.hcl']) expect(kind(p)).toBe('generated')
  for (const p of ['src/env.ts', 'src/secretsPanel.tsx', 'src/credentials.ts', 'lib/password_form.py']) expect(kind(p)).toBe(null)
  expect(kind('client_secret.json')).toBe('sensitive')
  // Old and new names both count, and sensitive wins over any other reason.
  const E = (path: string, old: string) => ({ s: 'R', old, path, submodule: false })
  expect(makeFile('/r', E('src/a.ts', 'prod.env'), '@@ -1 +1 @@\n-A=b\n+const a = 1\n').blocks).toEqual([])
  expect(makeFile('/r', E('bun.lockb', 'a.env'), '@@ -1 +1 @@\n-A=b\n+c\n').blocks).toEqual([])
})

test('names for the screen are cleaned; the exact path is kept for git', async () => {
  const bad = 'dir/\u001b[31mred\nname.ts'
  const raw = `:100644 100644 aaa bbb M\0${bad}\0`
  const repo = await loadRepo(fakeEnv(raw, chunk(bad, bad)), '/r/\u001b]0;x\u0007repo')
  const f = repo.files[0]!
  expect(f.path).toBe(bad)
  expect(f.disp).not.toMatch(/[\u0000-\u001f]/)
  expect(repo.disp).not.toMatch(/[\u0000-\u001f]/)
  expect(repo.path).toBe('/r/\u001b]0;x\u0007repo')
})

test('pure deletions are shown but never get a block', async () => {
  const lines = [d('@', '@@ -1,2 +0,0 @@'), d('-', 'const a = 1'), d('-', 'const b = 2')]
  expect(findBlocks(lines, '/r', 'a.ts')).toEqual([])
})

test('fingerprint notices a symlink retargeted; the sensitive note no longer says the content is hidden', async () => {
  let real = '/r/a'
  const env: GitEnv = {
    git: async (_c, args) => ({ code: 0, out: args[0] === 'status' ? '## main\0?? ln\0' : 'abc\n', err: '', truncated: false }),
    stat: async () => ({ kind: 'file', size: 1, isLink: true, mtimeMs: 1, real }),
    read: async () => null,
  }
  const a = await fingerprint(env, '/r')
  real = '/r/b'
  expect(await fingerprint(env, '/r')).not.toBe(a)
  expect(blockedReason('.env')!.note).not.toContain('no se muestra su contenido')
})

test('a cut --raw output says how many files are missing', async () => {
  const raw = ':100644 100644 a b M\0a.ts\0:100644 100644 a b M\0b.ts\0:100644 100644 a b M\0c.t'
  const env: GitEnv = {
    git: async (_c, args) => {
      const cut = args.includes('--raw')
      const out = cut ? raw : args.includes('--shortstat') ? ' 5 files changed, 5 insertions(+)\n' : args.includes('-p') ? chunk('a.ts', 'a.ts') : args[0] === 'symbolic-ref' ? 'main\n' : args[0] === 'rev-parse' ? 'abc\n' : ''
      return { code: 0, out, err: '', truncated: cut }
    },
    stat: async () => null,
    read: async () => null,
  }
  const repo = await loadRepo(env, '/r')
  expect(repo.notice).toContain('Faltan archivos por mostrar: 3')
})
