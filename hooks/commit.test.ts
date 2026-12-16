import { expect, test } from 'claude-code/testing'
import { commitDirs } from './commit'

const CWD = '/work/repo'
// Cases: plain, quoted, wrapped and chained commits, plus quotes, newlines, comments and edge forms.
const CASES: [string, string[]][] = [
  ['git commit -m x', ['/work/repo']],
  ['git add -A && git commit -m x', ['/work/repo']],
  ['git -C /other commit -m x', ['/other']],
  ['git -C sub commit -m x', ['/work/repo/sub']],
  ['git -C ../sib -C x commit -m x', ['/work/sib/x']],
  ['cd /other && git commit -m x', ['/other']],
  ['cd x && git commit', ['/work/repo/x']],
  ['cd -- x && git commit', ['/work/repo/x']],
  ['cd ~ && git commit', ['/home/u']],
  ['cd ~/p && git commit', ['/home/u/p']],
  ['cd $HOME && git commit', ['/work/repo']], // unresolvable target: stays where it was
  ['cd && git commit', ['/home/u']],
  ['(cd /other; git commit -am x)', ['/other']],
  ['FOO=1 BAR=2 git commit -m x', ['/work/repo']],
  ['env FOO=1 git -c user.name=a commit -m x', ['/work/repo']],
  ['/usr/bin/git commit -m x', ['/work/repo']],
  ["git add .\ngit commit -m 'a\nb'", ['/work/repo']],
  ['git commit -m "$(cat <<\'EOF\'\nmsg\nEOF\n)"', ['/work/repo']],
  ['git add .\ncd sub\ngit commit -m x', ['/work/repo/sub']],
  ['git commit -m x; git commit -m y', ['/work/repo', '/work/repo']],
  ['git commit -m x || git commit -m y', ['/work/repo', '/work/repo']],
  ['git --no-pager commit -m x', ['/work/repo']],
  ['git commit --dry-run', []],
  ['git commit -n --dry-run -m x', []],
  ['git commit --dry-run=short', []],
  ['GIT_EXPLAIN_GATE=off git commit -m x', ['/work/repo']], // no bypass: it still asks
  ['env GIT_EXPLAIN_GATE=off git commit -m x', ['/work/repo']],
  ['echo "git commit"', []],
  ["echo 'git commit' | cat", []],
  ['git log --grep commit', []],
  ['git status && git diff', []],
  ['git commit-tree abc', []],
  ['git', []],
  ['', []],
  ['FOO=1', []],
  ['# git commit -m x', []],
  ['git status # git commit', []],
  ['# note\ngit commit -m x', ['/work/repo']],
  ['git add a#b.ts && git commit', ['/work/repo']],
  ['bash -c "git commit"', ['/work/repo']],
  ["sh -c 'git commit -m x'", ['/work/repo']],
  ['zsh -c "cd sub && git commit"', ['/work/repo/sub']],
  ['eval "git commit -m x"', ['/work/repo']],
  ['sudo git commit', ['/work/repo']],
  ['sudo -u root git commit', ['/work/repo']],
  ['timeout 20 git commit', ['/work/repo']],
  ['xargs git commit', ['/work/repo']],
  ['env -i git commit', ['/work/repo']],
  ['time -p git commit', ['/work/repo']],
  ['if x; then git commit; fi', ['/work/repo']],
  ['! git commit', ['/work/repo']],
  ['git commit -m "--dry-run: x"', ['/work/repo']],
  ['git commit -am "--dry-run"', ['/work/repo']],
  ['git commit --amend --no-edit', ['/work/repo']],
  ['git commit --allow-empty -m x', ['/work/repo']],
  ['echo "$(git commit -m x)"', ['/work/repo']],
  ['git commit --dry-run -m x', []],
  ['bash -lc "git commit"', ['/work/repo']],
  ['bash -euo pipefail -c "git commit"', ['/work/repo']],
  ['env -S "git commit"', ['/work/repo']],
  ['find . -exec git commit \\;', ['/work/repo']],
  ['git \\\ncommit', ['/work/repo']],
  ['timeout -k 5 10s git commit', ['/work/repo']],
  ['xargs -I{} git commit -m {}', ['/work/repo']],
  ['bash <<EOF\ngit commit\nEOF', ['/work/repo']],
  ['grep -r "git commit" .', []],
]

test('commitDirs: every case of the table', () => {
  for (const [command, expected] of CASES) {
    expect({ command, got: commitDirs(command, CWD, '/home/u') }).toEqual({ command, got: expected })
  }
})

test('commitDirs: normalizes paths like os.path.normpath', () => {
  expect(commitDirs('git -C ../../x commit', '/a/b', '/h')).toEqual(['/x'])
  expect(commitDirs('git -C /a//b/./c/.. commit', '/z', '/h')).toEqual(['/a/b'])
  expect(commitDirs('git -C //net commit', '/z', '/h')).toEqual(['//net'])
})

test('commitDirs: an unparsable command that reads git ... commit asks (returns cwd); one that does not, no', () => {
  for (const command of ["git commit 'x", 'git commit "x', 'git commit \\', "git -C sub commit -m 'x"]) {
    expect(commitDirs(command, CWD, '/h')).toEqual([CWD])
  }
  for (const command of ["echo 'x", 'echo "x', 'ls \\']) expect(commitDirs(command, CWD, '/h')).toEqual([])
})

test('commitDirs: heredoc messages with an apostrophe', () => {
  const sub = `git commit -m "$(cat <<'EOF'\nfeat: it's done\n\nbody\nEOF\n)"`
  expect(commitDirs(sub, CWD, '/h')).toEqual([CWD])
  const dash = `git commit -F - <<'EOF'\nfeat: it's done\nEOF`
  expect(commitDirs(dash, CWD, '/h')).toEqual([CWD]) // unparsable: asks
  expect(commitDirs(`cd sub && git commit -F - <<'EOF'\nno apostrophe\nEOF`, CWD, '/h')).toEqual(['/work/repo/sub'])
  expect(commitDirs(`cat <<'EOF'\nit's git commit\nEOF`, CWD, '/h')).toEqual([CWD]) // conservative: text says git commit
})

test('commitDirs: hostile inputs neither hang nor throw, and stay fast (size-capped)', () => {
  const gens = [
    (n: number) => 'git '.repeat(n / 4),
    (n: number) => 'bash -' + 'c'.repeat(n) + '!',
    (n: number) => 'env -S '.repeat(n / 7) + 'git commit',
    (n: number) => 'find . -exec '.repeat(n / 13) + 'git commit \\;',
    (n: number) => '"'.repeat(n),
    (n: number) => 'git commit;'.repeat(n / 11),
  ]
  const t = Date.now()
  for (const g of gens) for (const n of [2_000, 20_000, 200_000]) expect(Array.isArray(commitDirs(g(n), CWD, '/h'))).toBe(true)
  expect(commitDirs('git '.repeat(100_000) + 'commit', CWD, '/h')).toEqual([CWD]) // over the cap: not parsed, still asks
  expect(Date.now() - t).toBeLessThan(500)
})
