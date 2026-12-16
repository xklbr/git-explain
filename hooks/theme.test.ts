import { expect, test } from 'claude-code/testing'
import { THEMES, THEME_NAMES, langOf, sliceSegs, themeOf, tokenize, tokenizeLine } from './theme'

const roles = (s: string, lang: 'ts' | 'yaml' = 'ts') => tokenizeLine(s, lang).filter(x => x.c && x.c !== 'op').map(x => `${x.c === 'cst' ? 'kw' : x.c}:${x.t}`)
const all = (s: string) => tokenizeLine(s, 'ts').filter(x => x.c).map(x => `${x.c}:${x.t}`)

test('three themes, base by default; an unknown name falls back to base', () => {
  expect(THEME_NAMES).toEqual(['base', 'onedark', 'dracula'])
  expect(themeOf(undefined).name).toBe('base')
  expect(themeOf('rojo').name).toBe('base')
  expect(themeOf('dracula').name).toBe('dracula')
  expect(THEMES.base!.tok).toBeUndefined()
})

test('tokenizer: strings, escapes, comments, yaml keys', () => {
  expect(roles(`const a = 'x // y' + "p\\"q"`)).toEqual(['kw:const', 'var:a', `str:'x // y'`, 'str:"p\\"q"'])
  expect(roles(`foo(1) // nota 'x'`)).toEqual(['fn:foo', 'num:1', "com:// nota 'x'"])
  expect(roles('  - name: tienda', 'yaml')).toEqual(['key:name'])
  expect(tokenizeLine("a: 'abierta", 'yaml').map(x => x.t).join('')).toBe("a: 'abierta")
  expect(sliceSegs(tokenizeLine('const a = 1', 'ts'), 6, 11).map(x => x.t).join('')).toBe('a = 1')
})

test('tokenizer: operators and constants are their own roles', () => {
  expect(all('a === b && c => d')).toEqual(['op:===', 'op:&&', 'op:=>'])
  expect(all('x = null')).toEqual(['op:=', 'cst:null'])
  expect(all(`'a = b' // x = y`)).toEqual(["str:'a = b'", 'com:// x = y'])
})

test('syntax by extension: unknown extensions are plain text', () => {
  expect(langOf('src/a.ts')).toBe('ts')
  expect(langOf('web/App.TSX')).toBe('ts')
  expect(langOf('ci/build.yml')).toBe('yaml')
  expect(langOf('README.md')).toBeNull()
  expect(langOf('Makefile')).toBeNull()
})

test('the token cache is bounded and never changes the answer', () => {
  const first = tokenize('const a = 1', 'ts')
  for (let i = 0; i < 9000; i++) tokenize(`const v${i} = ${i}`, 'ts')
  expect(tokenize('const a = 1', 'ts')).toEqual(first)
})

test('tokenizer stays linear on 2,000-char lines', () => {
  const t0 = performance.now()
  for (const line of ["'".repeat(2000), '\\'.repeat(1000), 'a?:'.repeat(600), '=>'.repeat(1000)])
    for (const lang of ['ts', 'yaml'] as const) expect(tokenizeLine(line, lang).map(x => x.t).join('')).toBe(line)
  expect(performance.now() - t0).toBeLessThan(500)
})
