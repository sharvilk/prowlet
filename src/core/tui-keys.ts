// Turns what a terminal sends for a key press into key names. A named key is `up`, `down`, `left`, `right`,
// `pageup`, `pagedown`, `home`, `end`, `enter`, `escape`, `backspace` or `ctrl-c`; a printable key is the
// character itself (`j`, `R`, `?`). Anything else (other control characters, function keys, sequences this
// program does not use) gives no key at all.

/** A key name, as described above. */
export type Key = string

const ESC = '\u001b'

const CSI_FINAL: Record<string, Key> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
}

const CSI_TILDE: Record<string, Key> = {
  '1': 'home',
  '4': 'end',
  '5': 'pageup',
  '6': 'pagedown',
  '7': 'home',
  '8': 'end',
}

/** The keys in one chunk of input, in order. A lone escape byte is the Escape key. */
export function parseKeys(chunk: string): Key[] {
  const keys: Key[] = []
  const chars = [...chunk]
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] as string
    if (ch === ESC) {
      const next = chars[i + 1]
      if (next !== '[' && next !== 'O') {
        keys.push('escape')
        continue
      }
      let j = i + 2
      let params = ''
      while (j < chars.length && /[0-9;]/.test(chars[j] as string)) params += chars[j++]
      const final = chars[j] ?? ''
      i = j
      const key = final === '~' ? CSI_TILDE[params] : CSI_FINAL[final]
      if (key !== undefined) keys.push(key)
      continue
    }
    if (ch === '\r' || ch === '\n') keys.push('enter')
    else if (ch === '\u007f' || ch === '\b') keys.push('backspace')
    else if (ch === '\u0003') keys.push('ctrl-c')
    else if (ch >= ' ' && !/[\u007f-\u009f]/.test(ch)) keys.push(ch)
  }
  return keys
}
