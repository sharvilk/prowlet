// One browser tab as the flows use it: evaluate, click, press keys, wait for a condition, take a screenshot, and keep
// what the page wrote to its console so a flow can say that nothing threw.

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { Cdp, ConsoleLine } from './chrome.js'
import { WATCH_NOTICE } from './notices.js'

const KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Escape: { code: 'Escape', vk: 27 },
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Backspace: { code: 'Backspace', vk: 8 },
  Tab: { code: 'Tab', vk: 9 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
  ' ': { code: 'Space', vk: 32, text: ' ' },
}

export type Mods = { meta?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean }
const modBits = (m: Mods): number =>
  (m.alt ? 1 : 0) | (m.ctrl ? 2 : 0) | (m.meta ? 4 : 0) | (m.shift ? 8 : 0)

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

export class Page {
  readonly console: ConsoleLine[] = []
  private constructor(
    private cdp: Cdp,
    private session: string,
    private shots: string,
  ) {}

  static async open(cdp: Cdp, shots: string): Promise<Page> {
    const created = (await cdp.send('Target.createTarget', { url: 'about:blank' })) as {
      targetId: string
    }
    const attached = (await cdp.send('Target.attachToTarget', {
      targetId: created.targetId,
      flatten: true,
    })) as { sessionId: string }
    const page = new Page(cdp, attached.sessionId, shots)
    cdp.on((method, params, session) => {
      if (session !== attached.sessionId) return
      if (method === 'Runtime.consoleAPICalled') {
        const args = (params['args'] as { value?: unknown; description?: string }[]) ?? []
        page.console.push({
          level: String(params['type']),
          text: args.map((a) => String(a.value ?? a.description ?? '')).join(' '),
        })
      } else if (method === 'Runtime.exceptionThrown') {
        const detail = params['exceptionDetails'] as {
          text?: string
          exception?: { description?: string }
        }
        page.console.push({
          level: 'exception',
          text: detail.exception?.description ?? detail.text ?? 'exception',
        })
      } else if (method === 'Log.entryAdded') {
        const entry = params['entry'] as { level: string; text: string }
        page.console.push({ level: `log-${entry.level}`, text: entry.text })
      }
    })
    for (const domain of ['Page', 'Runtime', 'Log', 'Network', 'DOM'])
      await page.send(`${domain}.enable`)
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH_NOTICE })
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    })
    return page
  }

  /** Another tab of the same browser, so the same sign-in; close it with `close`. */
  async newTab(): Promise<Page> {
    return Page.open(this.cdp, this.shots)
  }

  async close(): Promise<void> {
    await this.send('Page.close')
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.cdp.send(method, params, this.session)
  }

  async goto(url: string): Promise<void> {
    await this.send('Page.navigate', { url })
    await sleep(150)
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const reply = (await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result: { value?: T }
      exceptionDetails?: { text: string; exception?: { description?: string } }
    }
    if (reply.exceptionDetails !== undefined)
      throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
    return reply.result.value as T
  }

  /** Polls `expression` until it is truthy; throws with `what` when it is not within `ms`. */
  async waitFor(expression: string, what: string, ms = 8000): Promise<void> {
    for (let waited = 0; waited <= ms; waited += 100) {
      try {
        if ((await this.eval<unknown>(expression)) as boolean) return
      } catch {
        // the page may be between documents
      }
      await sleep(100)
    }
    throw new Error(`timed out waiting for ${what}`)
  }

  async text(selector = 'body'): Promise<string> {
    return this.eval<string>(
      // a pull request's name is drawn in parts, which innerText sets on lines of their own: they are joined again
      `(document.querySelector(${JSON.stringify(selector)})?.innerText ?? '').replace(/\\n(?=\\/|#\\d)/g, '')`,
    )
  }

  async exists(selector: string): Promise<boolean> {
    return this.eval<boolean>(`document.querySelector(${JSON.stringify(selector)}) !== null`)
  }

  async count(selector: string): Promise<number> {
    return this.eval<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`)
  }

  /** A real mouse click at the centre of the first visible match of `selector` (or the n-th with `at`). */
  async click(selector: string, at = 0): Promise<void> {
    const point = await this.eval<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelectorAll(${JSON.stringify(selector)})[${at}]
      if (!el) return null
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    if (point === null) throw new Error(`nothing to click: ${selector}`)
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
      await this.send('Input.dispatchMouseEvent', {
        type,
        x: point.x,
        y: point.y,
        button: type === 'mouseMoved' ? 'none' : 'left',
        clickCount: type === 'mouseMoved' ? 0 : 1,
      })
    await sleep(120)
  }

  /** Clicks the first element matching `selector` whose text contains `text`. */
  async clickText(selector: string, text: string): Promise<void> {
    const index = await this.eval<number>(
      `[...document.querySelectorAll(${JSON.stringify(selector)})].findIndex((e) => (e.innerText ?? e.textContent).includes(${JSON.stringify(text)}))`,
    )
    if (index < 0) throw new Error(`no ${selector} says "${text}"`)
    await this.click(selector, index)
  }

  async press(key: string, mods: Mods = {}): Promise<void> {
    const known = KEYS[key]
    const printable = key.length === 1 ? key : null
    const code = known?.code ?? (printable !== null ? `Key${printable.toUpperCase()}` : key)
    const vk = known?.vk ?? (printable !== null ? printable.toUpperCase().charCodeAt(0) : 0)
    const text = mods.meta || mods.ctrl ? undefined : (known?.text ?? printable ?? undefined)
    const base = { key, code, windowsVirtualKeyCode: vk, modifiers: modBits(mods) }
    await this.send('Input.dispatchKeyEvent', {
      ...base,
      type: text !== undefined ? 'keyDown' : 'rawKeyDown',
      ...(text !== undefined ? { text } : {}),
    })
    await this.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' })
    await sleep(120)
  }

  async type(text: string): Promise<void> {
    await this.send('Input.insertText', { text })
    await sleep(120)
  }

  /** The window's size in page pixels; `zoom` 2 is what 200% zoom makes of a window twice that size. */
  async viewport(width: number, height = 800, zoom = 1): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: zoom,
      mobile: false,
    })
    await sleep(150)
  }

  async reducedMotion(on: boolean): Promise<void> {
    await this.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: on ? 'reduce' : 'no-preference' }],
    })
  }

  /**
   * Switches reduced motion off and on once more. Beside other browsers Chrome now and then answers the media query
   * with "reduce" and lets the animations that ran before go on; a rule missing from the style sheet fails both times.
   */
  async reducedMotionAgain(): Promise<void> {
    await this.reducedMotion(false)
    await sleep(150)
    await this.reducedMotion(true)
    await sleep(150)
  }

  /** A screenshot of one element, scaled up, for looking at small drawings. */
  async shotOf(name: string, selector: string, scale = 1): Promise<void> {
    const box = await this.eval<{ x: number; y: number; width: number; height: number }>(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } })()`,
    )
    const reply = (await this.send('Page.captureScreenshot', {
      format: 'png',
      clip: { ...box, scale },
    })) as { data: string }
    await writeFile(join(this.shots, `${name}.png`), Buffer.from(reply.data, 'base64'))
  }

  async shot(name: string): Promise<void> {
    const reply = (await this.send('Page.captureScreenshot', { format: 'png' })) as { data: string }
    await writeFile(join(this.shots, `${name}.png`), Buffer.from(reply.data, 'base64'))
  }
}
