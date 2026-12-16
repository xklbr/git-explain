// What the plugin keeps in session state (survives hot reloads) and the shapes git.ts produces.

/** One displayed line of a file's diff: a hunk header (`@`), context, addition or deletion. */
export type GitExplainDLine = {
  k: ' ' | '+' | '-' | '@'
  old: number | null
  neu: number | null
  text: string
  /** Id of the block whose icon sits on this line (its last changed line), when it has one. */
  block?: string
}

/** A run of consecutive changed lines worth explaining. Phase 2 sends `lines[from..to]` to the model. */
export type GitExplainBlock = {
  /** Hash of repo, path and content: stable while the content is the same, whatever the line numbers. */
  id: string
  from: number
  to: number
  /** Index of the icon's line (the last changed line). */
  at: number
  label: string
}

export type GitExplainFileDiff = {
  path: string
  old: string | null
  /** Name for the screen (control characters cleaned, `old → path` for renames); `path` and `old` stay exact for git. */
  disp?: string
  status: string
  add: number
  del: number
  lines: GitExplainDLine[]
  blocks: GitExplainBlock[]
  /** Visible notes ("No se explica: ...", limits). Never silent. */
  notes: string[]
}

export type GitExplainRepo = { path: string; /** `path` cleaned for the screen. */ disp?: string; branch: string; files: GitExplainFileDiff[]; notice: string }

/** Where the diff window starts: re-resolved by content when lines shift, never by raw index. */
export type GitExplainAnchor = { repo: string; file: string; kind: string; text: string; at: number; off: number }

export type GitExplainView = {
  anchor: GitExplainAnchor
  /** Paths of the collapsed repos. */
  collapsed: string[]
  /** Keys (block id + group `from`) of the groups whose box is open. */
  open: string[]
  /** Manual sidebar offset; null while the sidebar follows the diff's current file. */
  sbTop: number | null
  /** Name of the color theme (`base` when absent); changes colors only. */
  theme?: string
}

/**
 * One explained part of a block. `from` and `to` are offsets inside the block (0 = its first changed line,
 * inclusive), so they survive the block shifting in the file.
 */
export type GitExplainGroup = { from: number; to: number; what: string; why: string; inferred: boolean }

/**
 * What explaining a block returns; a block counts as explained while its id is a key of the map. Changed lines of
 * the block outside every group (imports, say) get no icon. Before explaining, the block is one group.
 */
export type GitExplainExplanation = { groups: GitExplainGroup[] }

declare module 'claude-code' {
  interface PluginState {
    'git-explain': {
      view: Shaped<GitExplainView>
      /** Bumped on every refresh so the pane draws again. */
      rev: Shaped<number>
      explanations: Shaped<Record<string, GitExplainExplanation>>
    }
  }
}
