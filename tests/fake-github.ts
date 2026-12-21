import assert from 'node:assert/strict'

import type { GetOptions, GithubHttp, HttpResponse } from '../src/core/watch-ports.js'

export type Reply = HttpResponse | ((path: string, options: GetOptions) => HttpResponse)

export const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): HttpResponse => ({
  status,
  headers,
  body,
})

/**
 * A scripted GitHub. Routes match on the start of the path (a prefix ending in `$` must match the whole
 * path); the first route that matches answers.
 */
export class FakeGithub implements GithubHttp {
  readonly calls: { path: string; options: GetOptions }[] = []
  private routes: { prefix: string; reply: Reply }[] = []
  /** GitHub's clock: when set, every answer carries it as its `date` header. */
  date: (() => number) | null = null

  on(prefix: string, reply: Reply): this {
    this.routes.unshift({ prefix, reply })
    return this
  }

  /** The paths asked for that start with `prefix`. */
  paths(prefix = ''): string[] {
    return this.calls.map((c) => c.path).filter((p) => p.startsWith(prefix))
  }

  clear(): void {
    this.calls.length = 0
  }

  get(path: string, options: GetOptions = {}): Promise<HttpResponse> {
    this.calls.push({ path, options })
    const route = this.routes.find((r) =>
      r.prefix.endsWith('$') ? path === r.prefix.slice(0, -1) : path.startsWith(r.prefix),
    )
    assert.ok(route, `the test did not expect a request for ${path}`)
    const reply = typeof route.reply === 'function' ? route.reply(path, options) : route.reply
    return Promise.resolve(
      this.date === null
        ? reply
        : { ...reply, headers: { ...reply.headers, date: new Date(this.date()).toUTCString() } },
    )
  }
}
