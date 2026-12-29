// The window's icons, in one place: line drawings on a 24 unit square that take the colour of the text around them.
// An icon is decoration (`aria-hidden`); a control that shows only an icon names itself (`iconButton` in parts.js).
import { h } from './render.js'

const PATHS = {
  home: ['M 4 4h7v7H4zM 13 4h7v7h-7zM 4 13h7v7H4zM 13 13h7v7h-7z'],
  activity: ['M 3 12h4l3-8 4 16 3-8h4'],
  usage: ['M 5 20V11M 12 20V4M 19 20v-6'],
  memory: ['M 7 4h10a1.5 1.5 0 0 1 1.5 1.5V20L12 16l-6.5 4V5.5A1.5 1.5 0 0 1 7 4z'],
  settings: [
    'M 4 7h9M 17 7h3M 4 17h3M 11 17h9',
    'M 15 5a2 2 0 1 0 .01 0z',
    'M 9 15a2 2 0 1 0 .01 0z',
  ],
  needs: ['M 4 13.5 6.5 5h11L20 13.5V19H4z', 'M 4 13.5h5l1 2.5h4l1-2.5h5'],
  people: ['M 12 4.5a3.5 3.5 0 1 0 .01 0z', 'M 5 19.5a7 7 0 0 1 14 0'],
  backlog: ['m12 4 8 4-8 4-8-4zM 4 12l8 4 8-4M 4 16l8 4 8-4'],
  bots: ['M 5 9h14v10H5zM 12 9V5M 9 13.5v.1M 15 13.5v.1'],
  commented: ['M 4 5h16v11H10l-4 4v-4H4z'],
  approved: ['m5 12.5 4.5 4.5L19 7.5'],
  changes: ['M 8 6 4 10l4 4M 4 10h10a5 5 0 0 1 0 10h-3'],
  none: ['M 6 12h12'],
  failed: ['M 12 4 3.5 19h17z', 'M 12 10v4M 12 16.6v.1'],
  pull: [
    'M 7 8v8',
    'M 7 4a2 2 0 1 0 .01 0z',
    'M 7 16a2 2 0 1 0 .01 0z',
    'M 17 16a2 2 0 1 0 .01 0z',
    'M 17 16v-6a3 3 0 0 0-3-3h-2.5m2-2.5L11 7l2.5 2.5',
  ],
  copy: ['M 9 9h9v11H9zM6 15V4h9'],
  close: ['M 7 7l10 10M 17 7 7 17'],
  search: ['M 11 4.5a6.5 6.5 0 1 0 .01 0z', 'm20 20-4.2-4.2'],
  refresh: ['M 20 11a8 8 0 0 0-14.5-3.5L4 9M 4 5v4h4M 4 13a8 8 0 0 0 14.5 3.5L20 15M 20 19v-4h-4'],
  pause: ['M 9 6v12M 15 6v12'],
  play: ['M 8 5.5v13l11-6.5z'],
  clock: ['M 12 4a8 8 0 1 0 .01 0z', 'M 12 8v4l2.5 2'],
  warning: ['M 13 3 5 13.5h6L10 21l8-10.5h-6z'],
  more: ['M 6 12v.1M 12 12v.1M 18 12v.1'],
  lock: ['M 6 11h12v9H6z', 'M 8.5 11V8a3.5 3.5 0 0 1 7 0v3'],
  external: ['M 8 16 17 7M 9 7h8v8'],
  chevron: ['m9 6 6 6-6 6'],
}

export const ICON_NAMES = Object.keys(PATHS)

/** The drawing of `name`, `size` px square; an unknown name draws nothing. */
export function icon(name, size = 15) {
  return h(
    'svg',
    {
      class: 'ic',
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    (PATHS[name] ?? []).map((d) => h('path', { d })),
  )
}
