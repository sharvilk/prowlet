// The `[publishing]` table: what a posted review lists, as opposed to what decides it.
//
//   [publishing]   fold_duplicates   true or false   findings the examiner called the same problem are one entry   true
//                  fold_nits         true or false     every nit of a posted review goes in one closed section at the end   true
//                  fix_first         true or false     a review starts with what to fix before merging                     true
//                  nit_detail        "title"           a posted nit: place and title only                         default
//                                    "short"           a posted nit: place, title, first sentence of its body
//                                    "full"            a posted nit: its whole body
//                  diagrams          true or false     a posted finding carries its diagram, when it has one     true
//                  footer_style      "full"            the footer names each pass and why it ran                 default
//                                    "names"           the footer names the passes, without why
//                                    "one_line"        the footer's first line only
//
// `footer_style` is the footer of a posted review and of a private draft.
//
// None of them changes the verdict, and so no hold and not the gate: it is computed from every finding either way
// (foldDuplicates.ts). `fold_nits`, `nit_detail` and `diagrams` change only the posted review; a private draft and the
// kept record always have the whole text, and a draft shows its nits inline as before.

import { rejectUnknownKeys } from './limits.js'
import type { Say } from './limits.js'
import type { TomlTable } from './toml.js'

/** How much of a nit a posted Comment shows. */
export type NitDetail = 'short' | 'title' | 'full'

export const NIT_DETAILS: readonly NitDetail[] = ['short', 'title', 'full']

/** How much a review's footer says. */
export type FooterStyle = 'full' | 'names' | 'one_line'

export const FOOTER_STYLES: readonly FooterStyle[] = ['full', 'names', 'one_line']

export const DEFAULT_FOOTER_STYLE: FooterStyle = 'full'

export type PublishingSettings = {
  /** Post findings of one group that the cross-examiner called the same problem as one entry. */
  foldDuplicates: boolean
  /** Every nit of a posted review is one line in a closed section at the end of the body, and none is an inline comment. */
  foldNits: boolean
  /** A review names at its top the findings to fix before merging, then how many can follow. */
  fixFirst: boolean
  /** A posted nit shows its place and title (`title`), its place, title and first sentence (`short`), or its whole body (`full`). */
  nitDetail: NitDetail
  /** A posted finding carries its diagram, when it has one. */
  diagrams: boolean
  /** How much the footer of a review says (`footerLines`). */
  footerStyle: FooterStyle
}

export const DEFAULT_PUBLISHING: PublishingSettings = {
  foldDuplicates: true,
  foldNits: true,
  fixFirst: true,
  nitDetail: 'title',
  diagrams: true,
  footerStyle: DEFAULT_FOOTER_STYLE,
}

export const PUBLISHING_KEYS = {
  foldDuplicates: 'fold_duplicates',
  foldNits: 'fold_nits',
  fixFirst: 'fix_first',
  nitDetail: 'nit_detail',
  diagrams: 'diagrams',
  footerStyle: 'footer_style',
} as const

/** The `[publishing]` table (already known to be a table, or absent), each key checked; a wrong one is an issue and leaves that key's default. */
export function resolvePublishing(table: TomlTable | undefined, say: Say): PublishingSettings {
  if (table === undefined) return DEFAULT_PUBLISHING
  rejectUnknownKeys(table, Object.values(PUBLISHING_KEYS), 'publishing', say)
  const flag = (key: 'foldDuplicates' | 'foldNits' | 'fixFirst' | 'diagrams'): boolean => {
    const value = table[PUBLISHING_KEYS[key]]
    if (value === undefined) return DEFAULT_PUBLISHING[key]
    if (typeof value === 'boolean') return value
    say(`publishing.${PUBLISHING_KEYS[key]}`, 'must be true or false (without quotes)')
    return DEFAULT_PUBLISHING[key]
  }
  const detail = table[PUBLISHING_KEYS.nitDetail]
  let nitDetail = DEFAULT_PUBLISHING.nitDetail
  if (detail !== undefined) {
    if (typeof detail === 'string' && (NIT_DETAILS as readonly string[]).includes(detail)) {
      nitDetail = detail as NitDetail
    } else {
      say(`publishing.${PUBLISHING_KEYS.nitDetail}`, 'must be "short", "title" or "full"')
    }
  }
  const style = table[PUBLISHING_KEYS.footerStyle]
  let footerStyle = DEFAULT_PUBLISHING.footerStyle
  if (style !== undefined) {
    if (typeof style === 'string' && (FOOTER_STYLES as readonly string[]).includes(style)) {
      footerStyle = style as FooterStyle
    } else {
      say(`publishing.${PUBLISHING_KEYS.footerStyle}`, 'must be "full", "names" or "one_line"')
    }
  }
  return {
    footerStyle,
    foldDuplicates: flag('foldDuplicates'),
    foldNits: flag('foldNits'),
    fixFirst: flag('fixFirst'),
    nitDetail,
    diagrams: flag('diagrams'),
  }
}

/** The settings that differ from their default, as `key = value` text for `status` and `doctor`. */
export function describePublishing(settings: PublishingSettings): string[] {
  const lines: string[] = []
  if (settings.foldDuplicates !== DEFAULT_PUBLISHING.foldDuplicates) {
    lines.push(`publishing.${PUBLISHING_KEYS.foldDuplicates} = ${settings.foldDuplicates}`)
  }
  if (settings.foldNits !== DEFAULT_PUBLISHING.foldNits) {
    lines.push(`publishing.${PUBLISHING_KEYS.foldNits} = ${settings.foldNits}`)
  }
  if (settings.fixFirst !== DEFAULT_PUBLISHING.fixFirst) {
    lines.push(`publishing.${PUBLISHING_KEYS.fixFirst} = ${settings.fixFirst}`)
  }
  if (settings.nitDetail !== DEFAULT_PUBLISHING.nitDetail) {
    lines.push(`publishing.${PUBLISHING_KEYS.nitDetail} = "${settings.nitDetail}"`)
  }
  if (settings.diagrams !== DEFAULT_PUBLISHING.diagrams) {
    lines.push(`publishing.${PUBLISHING_KEYS.diagrams} = ${settings.diagrams}`)
  }
  if (settings.footerStyle !== DEFAULT_PUBLISHING.footerStyle) {
    lines.push(`publishing.${PUBLISHING_KEYS.footerStyle} = "${settings.footerStyle}"`)
  }
  return lines
}
