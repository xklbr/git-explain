import { expect, test } from 'claude-code/testing'

import { boxRows, buildModel, footLayout, getLayout, GUTTER, BAR_W, ICON_W, INITIAL, pending } from './view'
import { findBlocks } from './git'
import type { DLine, Repo } from './git'

const ls = (...t: string[]): DLine[] => t.map((text, i) => ({ k: '+', old: null, neu: i + 1, text }))
function repoOf(lines: DLine[]): Repo {
  const blocks = findBlocks(lines, '/r/tienda-api', 'a.ts')
  return { path: '/r/tienda-api', branch: 'main', notice: '', files: [{ path: 'a.ts', old: null, status: 'M', add: lines.length, del: 0, lines, blocks, notes: [] }] }
}
const texts = (m: ReturnType<typeof buildModel>, f: (l: any) => boolean) => m.lines.filter(f).map(l => l.text)

test('gutter width is derived from one constant set: bar, icon, numbers and sign', async () => {
  expect(GUTTER).toBe(BAR_W + ICON_W + 11)
  expect(ICON_W).toBe(5)
})

test('before explaining, the block is one group: icon on its first row, box after its last', async () => {
  const m = buildModel([repoOf(ls('const a = compute(1)', 'const b = compute(2)', 'return a + b'))])
  expect(texts(m, l => l.icon)).toEqual(['const a = compute(1)'])
  expect(texts(m, l => l.grp)).toEqual(['return a + b'])
  expect(m.lines.filter(l => l.gkey).length).toBe(3)
  const g = m.lines.find(l => l.grp)!.grp!
  expect(boxRows(g, 80)).toEqual(['Bloque · líneas 1–3', '  Aún sin explicar'])
  expect(pending(m, {})).toBe(1)
})

test('an explanation splits a block into groups; lines outside them get nothing; N still counts blocks', async () => {
  const repo = repoOf(ls("import { x } from 'x'", 'const a = compute(1)', 'const b = compute(2)', 'return a + b'))
  const id = repo.files[0]!.blocks[0]!.id
  const ex = { [id]: { groups: [{ from: 1, to: 2, what: 'Calcula los dos valores.', why: 'Hacen falta para el total.', inferred: false }, { from: 3, to: 3, what: 'Devuelve la suma.', why: 'El total lo usa el carrito.', inferred: true }] } }
  const m = buildModel([repo], ex)
  expect(texts(m, l => l.icon)).toEqual(['const a = compute(1)', 'return a + b'])
  expect(texts(m, l => l.grp)).toEqual(['const b = compute(2)', 'return a + b'])
  expect(m.lines.find(l => l.text.startsWith('import'))!.gkey).toBeUndefined()
  expect(m.lines.find(l => l.text === 'const b = compute(2)')!.gkey).toBe(`${id}:1`)
  const [first, second] = m.lines.filter(l => l.grp).map(l => l.grp!)
  expect(boxRows(first!, 80)).toEqual(['Qué hace · líneas 2–3', '  Calcula los dos valores.', 'Por qué', '  Hacen falta para el total.'])
  expect(boxRows(second!, 80)[2]).toBe('Por qué (deducido)')
  expect(pending(m, ex)).toBe(0)
  expect(pending(m, {})).toBe(1)
})

test('each open group adds its own box rows to the layout, keyed by block id and group start', async () => {
  const repo = repoOf(ls('const a = compute(1)', 'const b = compute(2)'))
  const id = repo.files[0]!.blocks[0]!.id
  const m = buildModel([repo])
  const closed = getLayout(m, INITIAL, 80).total
  const open = getLayout(m, { ...INITIAL, open: [`${id}:0`] }, 80).total
  expect(open - closed).toBe(2)
  expect(getLayout(m, { ...INITIAL, open: [id] }, 80).total).toBe(closed) // the bare block id is not a group key
})

test('footer: full hint beside the button from about 70 columns, short hint below, button last', () => {
  const btn = 'Tema: onedark'.length
  expect(footLayout(72, btn)).toEqual({ foot: expect.stringContaining('rueda: desplazar'), showTheme: true })
  const mid = footLayout(50, btn)
  expect(mid.showTheme).toBe(true)
  expect(mid.foot).not.toContain('rueda')
  expect(footLayout(35, btn).showTheme).toBe(false)
  expect(footLayout(50, btn, 'aviso')).toEqual({ foot: 'aviso', showTheme: true })
})
