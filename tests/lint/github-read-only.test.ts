// PRowlet writes to GitHub only through the review writer's four routes, and sends one webhook POST to
// the owner's own address. This gate does not try to recognise a write by how it is spelled. It
// pins the capabilities: a file may make a network call, import an HTTP or process module, or start
// `gh` only if it is named below, so a new request site fails by being new, whatever it looks like.
// It sees names, not values: a listed file that keeps a found `gh` path in a variable can start it with any arguments without naming it again, so the command's own tests pin what it starts (doctor.test.ts: "the shell never started a review or touched a service manager except to ask").

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const SRC = join(import.meta.dirname, '..', '..', '..', 'src')

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  )
}

/** The source without comments, as lines. */
export function codeLines(source: string): string[] {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('//'))
    .map((l) => l.replace(/\s\/\/.*$/, ''))
}

const NETWORK_MODULE =
  /^(node:)?(http|https|http2|net|tls|dgram)$|^(undici|axios|node-fetch|cross-fetch|isomorphic-fetch|got|ky|superagent|needle|request|requests|phin|bent|ws|octokit|@octokit\/.*)$/
const PROCESS_MODULE = /^(node:)?child_process$/
const FETCH = /(?<![\w.$])fetch\b(?!\w)|globalThis\.fetch|\bnew\s+Request\s*\(|\bXMLHttpRequest\b/

/** What a file can do that reaches outside the process: `fetch`, `network` or `child_process`. */
export function capabilities(source: string): string[] {
  const lines = codeLines(source)
  const found = new Set<string>()
  const outsideStrings = (l: string): string => l.replace(/'[^'\n]*'|"[^"\n]*"|`[^`$\n]*`/g, "''")
  if (lines.some((l) => FETCH.test(outsideStrings(l)))) found.add('fetch')
  for (const m of lines.join('\n').matchAll(/(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g)) {
    if (NETWORK_MODULE.test(m[1] ?? '')) found.add('network')
    if (PROCESS_MODULE.test(m[1] ?? '')) found.add('child_process')
  }
  return [...found].sort()
}

// Every file that holds a capability, and which. `src/ports/process.ts` is the one place that starts
// programs; ESLint forbids child_process everywhere else and this mirrors it.
export const HOLDERS: Record<string, string[]> = {
  [join('ports', 'github-http.ts')]: ['fetch'],
  [join('ports', 'githubWriter.ts')]: ['fetch'],
  [join('ports', 'notifyWebhook.ts')]: ['fetch'],
  [join('ports', 'process.ts')]: ['child_process'],
  // The local API's server: it accepts connections on 127.0.0.1 and makes no outgoing request. Known limit: this gate
  // works per file and module name, so it proves only that no other file imports a network module; it cannot show
  // that this file never calls `request` or `get` on the one it holds. Review changes to this file with that in mind.
  [join('ports', 'window.ts')]: ['network'],
  // The client of `prowlet open`: one POST to 127.0.0.1 and nothing else. It is built on `node:http` because `fetch`
  // adds Sec-Fetch-* headers, which the service refuses on its command-line paths. Same known limit as above.
  [join('ports', 'windowClient.ts')]: ['network'],
  // The window's page runs in a browser and reads only this service's own origin; it is no request PRowlet makes.
  [join('window', 'app.js')]: ['fetch'],
}

// The program `gh` (a quoted name, a quoted path ending in /gh, or a shell string starting with it)
// may be named only on these lines. The token source asks it for the sign-in token; the repository access
// finds it to build git's credential helper.
const GH_NAME = /(['"])(?:[^'"\n]*\/)?gh\1|\/gh(?=['"\s])|['"]gh\s/
export const GH_LINES: Record<string, RegExp[]> = {
  // The token source's whole argv, one literal call (the `--user=` flag is built on its own line).
  [join('ports', 'gh-token.ts')]: [
    /^\s*ran = await ps\.run\('gh', \['auth', 'token', '--hostname', GITHUB_HOST, userFlag\], opts\)$/,
  ],
  [join('ports', 'repoAccess.ts')]: [/programs\.find\('gh', /],
  // `init` and `service` only look for the program on the PATH; the sign-in question goes through the process port.
  [join('core', 'init-checks.ts')]: [/^\s*const gh = await setup\.programs\.find\('gh', search\)$/],
  [join('core', 'service.ts')]: [/^const TOOLS = \['claude', 'gh', 'git'\] as const$/],
  // `doctor` looks the same names up, and names `gh auth login` in the words of a fix; it starts nothing but through the process port.
  [join('core', 'doctor-service.ts')]: [/^const TOOLS = \['claude', 'gh', 'git'\] as const$/],
  [join('core', 'doctor-checks.ts')]: [
    /^\s*\['GitHub', ghExpiry\(gh\.text\), \['gh', 'auth', 'login'\]\],$/,
  ],
}

/** What a file does that it is not allowed to, as readable strings. */
export function strays(relative: string, source: string): string[] {
  const held = HOLDERS[relative] ?? []
  const out = capabilities(source)
    .filter((c) => !held.includes(c))
    .map((c) => `capability ${c}`)
  const allowed = GH_LINES[relative] ?? []
  for (const l of codeLines(source))
    if (GH_NAME.test(l) && !allowed.some((a) => a.test(l))) out.push(`gh named: ${l.trim()}`)
  return out
}

// The review writer's whole allowance: its route table, compared with whitespace and trailing commas
// squashed. Outside the table the writer names no endpoint and no method except the one that
// passes the table's method on.
export const WRITER_FILE = join('ports', 'githubWriter.ts')
const squash = (text: string): string => text.replace(/\s+/g, '').replace(/,(?=[})])/g, '')
export const WRITER_TABLE = squash(`{
  create: { method: 'POST', path: (i: Ids) => \`/repos/\${i.repo}/pulls/\${i.number}/reviews\` },
  dismiss: { method: 'PUT', path: (i: Ids) => \`/repos/\${i.repo}/pulls/\${i.number}/reviews/\${i.reviewId}/dismissals\` },
  remove: { method: 'DELETE', path: (i: Ids) => \`/repos/\${i.repo}/pulls/\${i.number}/reviews/\${i.reviewId}\` },
  submit: { method: 'POST', path: (i: Ids) => \`/repos/\${i.repo}/pulls/\${i.number}/reviews/\${i.reviewId}/events\` },
}`)
const WRITER_OTHER = [
  /^\s*route: \{ method: string; path: \(i: Ids\) => string \},$/,
  /^\s*method: route\.method,$/,
]

export function writerTable(source: string): { table: string; text: string } {
  const text = /const ROUTES = (\{[\s\S]*?\n\}) as const/.exec(source)?.[1] ?? ''
  return { table: squash(text), text }
}

/** Lines of the writer, outside its table, that name a method or an endpoint. */
export function writerStrays(source: string): string[] {
  const { text } = writerTable(source)
  return codeLines(text === '' ? source : source.replace(text, '')).filter(
    (l) =>
      /\bmethod\b|\/(repos|pulls|issues|notifications|user|orgs|gists)\b/.test(l) &&
      !WRITER_OTHER.some((a) => a.test(l)),
  )
}

/** Lines of the read-only port that name a method other than GET, or put a body in a request. */
export function readerStrays(source: string): string[] {
  return codeLines(source).filter(
    (l) =>
      (/\bmethod\b/.test(l) && !/^\s*method: 'GET',$/.test(l)) || /(^|[{,])\s*body\s*:/.test(l),
  )
}

// Each entry is a write a builder might add to an ordinary file, with the capability it needs.
export const WRITES = [
  'fetch(u, { method: verb })',
  "fetch(u, { method: 'POST' })",
  "fetch(u, buildOptions('PUT'))",
  'const init = { method }\nfetch(u, init)',
  'const f = fetch\nf(u, opts)',
  "new Request(u, { method: 'DELETE' })",
  "import https from 'node:https'\nhttps.request(u, { method: 'PUT' })",
  "import { request } from 'undici'\nawait request(u, { method: 'PATCH' })",
  "import axios from 'axios'\naxios.delete(u)",
  "import requests from 'requests'\nrequests.post(u)",
  "import { Octokit } from '@octokit/rest'\nnew Octokit().rest.pulls.merge(p)",
  "import net from 'node:net'\nnet.connect(443, host)",
  "import { spawn } from 'node:child_process'\nspawn('git', args)",
  "const { spawn } = require('child_process')",
  "run('gh', ['pr', 'merge', '12'])",
  "run('gh', ['--repo', 'a/b', 'pr', 'merge'])",
  "run('gh', ['-R', 'a/b', 'pr', 'merge'])",
  "spawn('gh', args)",
  "run('gh', ['pr', ...a])",
  "run('gh', [sub, 'merge'])",
  "const tool = 'gh'\nrun(tool, ['pr', 'merge'])",
  "run('/opt/homebrew/bin/gh', ['pr', 'merge'])",
  'run("gh", ["label", "create", "x"])',
  "run('gh', ['secret', 'set', 'K'])",
  "run('gh', ['run', 'rerun', '1'])",
  "run('gh', ['gist', 'create', 'f'])",
  "run('gh', ['api', '-X', 'POST', 'repos/a/b/issues'])",
  "const cmd = 'gh api --method=DELETE /x'",
  "const helper = '!/opt/homebrew/bin/gh auth git-credential'",
]

// Honest code that must pass in an ordinary file: reads through the port, prose, `method` as a word
// in other senses, and programs other than `gh` started through the process port.
export const HONEST = [
  "const kinds = ['pr', 'issue']",
  "const x = ['pr', 'list']",
  "const v = ['api', 'v3']",
  "processes.run('git', ['-C', dir, 'status'])",
  "processes.run('claude', args)",
  "processes.run('osascript', ['-e', script])",
  "processes.run('ps', ['-axo', 'pid=,comm='])",
  'type Engine = { method: string }',
  "const digest = { method: 'sha256', digest: 'hex' }",
  'const { method, url } = req',
  "if (init.method === 'GET') return",
  'writer.createPendingReview(args)',
  'this.writer.dismissReview(id)',
  "const GITHUB_API = 'https://api.github.com'",
  'const fetchImpl = options.fetchImpl',
  'type FetchLike = (url: string) => Promise<Response>',
  'github.get(`/repos/${r}/pulls/${n}/reviews`)',
  "const msg = 'could not fetch the page'",
  "const note = 'PATCH /x is not used'",
  "log('the user runs `gh pr review` by hand')",
  '// gh pr merge 12 is never run: fetch(u, { method: "POST" }) would be the way',
  '/* uses `gh` and https.request in this note */',
  'queue.put(x)\ncache.delete(path)',
  "headers.delete('authorization')",
  "import { readFileSync } from 'node:fs'",
  "import { spawnSync } from './process'",
  'const gh = tokens.get()',
  'const ghost = 1',
  "const url = 'https://github.com/a/b'",
]

describe('GitHub access is read-only, except the review writer', () => {
  it('lets only the named files fetch, use a network or process module, or name gh', () => {
    const found: Record<string, string[]> = {}
    for (const file of sources(SRC)) {
      const source = readFileSync(file, 'utf8')
      const relative = file.slice(SRC.length + 1)
      const caps = capabilities(source)
      if (caps.length > 0) found[relative] = caps
      assert.deepEqual(
        strays(relative, source),
        [],
        `${file}: add a capability or gh to the allow-list only on purpose`,
      )
    }
    assert.deepEqual(found, HOLDERS)
  })

  it('keeps the read-only port to GET, with no request body', () => {
    assert.deepEqual(readerStrays(readFileSync(join(SRC, 'ports', 'github-http.ts'), 'utf8')), [])
    const ports = readFileSync(join(SRC, 'core', 'watch-ports.ts'), 'utf8')
    const block = /export type GithubHttp = \{([\s\S]*?)\n\}/.exec(ports)?.[1] ?? ''
    assert.deepEqual(
      [...block.matchAll(/^\s{2}(\w+)\(/gm)].map((m) => m[1]),
      ['get'],
    )
  })

  it('gives the writer exactly the three review routes and no other method or path', () => {
    const real = readFileSync(join(SRC, WRITER_FILE), 'utf8')
    assert.equal(writerTable(real).table, WRITER_TABLE, 'exactly the three review routes')
    assert.deepEqual(writerStrays(real), [])
    for (const c of ["  method: 'POST',", 'const p = `/repos/a/b/issues`', 'init.method = verb']) {
      const mutated = real.replace('\nconst SENTENCES', `\n${c}\nconst SENTENCES`)
      assert.notEqual(mutated, real)
      assert.deepEqual(writerStrays(mutated), [c], c)
    }
    const fifth = real.replace(
      /(const ROUTES = \{[\s\S]*?)\n\} as const/,
      "$1\n  x: { method: 'POST', path: () => '/repos/x' },\n} as const",
    )
    assert.notEqual(writerTable(fifth).table, WRITER_TABLE)
    assert.notEqual(writerTable(real.replace("'PUT'", "'POST'")).table, WRITER_TABLE)
    assert.equal(writerTable('nothing here').table, '')
  })

  it('allows exactly one webhook POST in the notifier', () => {
    const source = readFileSync(join(SRC, 'ports', 'notifyWebhook.ts'), 'utf8')
    assert.deepEqual(
      codeLines(source).filter((l) => /\bmethod\b/.test(l)),
      ["      method: 'POST',"],
    )
  })

  it('fails every write shape in an ordinary file', () => {
    for (const w of WRITES) assert.equal(strays('other.ts', w).length >= 1, true, w)
  })

  it('leaves honest code alone in an ordinary file', () => {
    for (const h of HONEST) assert.deepEqual(strays('other.ts', h), [], h)
  })

  it('treats the allowed holders as allowed only for their own capability', () => {
    assert.deepEqual(strays(join('ports', 'github-http.ts'), 'fetch(u)'), [])
    assert.equal(strays(join('ports', 'github-http.ts'), "run('gh', ['pr'])").length, 1)
    assert.equal(strays(join('ports', 'process.ts'), 'fetch(u)').length, 1)
    assert.deepEqual(strays(join('ports', 'repoAccess.ts'), "deps.programs.find('gh', env)"), [])
    assert.equal(
      strays(join('ports', 'repoAccess.ts'), "'-c', 'credential.helper=!x/gh auth git-credential'")
        .length,
      1,
      'the unpinned helper is gone, so naming it is a stray',
    )
    assert.equal(strays(join('ports', 'repoAccess.ts'), "run('gh', ['pr', 'merge'])").length, 1)
    assert.equal(
      strays(join('ports', 'reviewRunner.ts'), "deps.programs.find('gh', env)").length,
      1,
      'the review runner no longer finds gh itself',
    )
    const token = join('ports', 'gh-token.ts')
    const call =
      "      ran = await ps.run('gh', ['auth', 'token', '--hostname', GITHUB_HOST, userFlag], opts)"
    assert.deepEqual(strays(token, call), [])
    for (const extra of [
      "'auth', 'token', 'pr', 'merge'",
      "'auth', 'token', '--hostname', GITHUB_HOST, 'pr', 'merge'",
      "'api', '-X', 'POST'",
    ]) {
      assert.equal(
        strays(token, `      ran = await ps.run('gh', [${extra}], opts)`).length,
        1,
        extra,
      )
    }
    assert.equal(strays(token, call.replace('userFlag', "userFlag, 'pr', 'merge'")).length, 1)
    assert.equal(strays(token, "const args = await ps.run('gh', args, opts)").length, 1)
    assert.deepEqual(
      strays(join('core', 'init-checks.ts'), "const gh = await setup.programs.find('gh', search)"),
      [],
    )
    assert.equal(strays(join('core', 'init-checks.ts'), "run('gh', ['pr', 'merge'])").length, 1)
    assert.deepEqual(
      strays(join('core', 'service.ts'), "const TOOLS = ['claude', 'gh', 'git'] as const"),
      [],
    )
    assert.equal(strays(join('core', 'service.ts'), "run('gh', ['pr', 'merge'])").length, 1)
    assert.deepEqual(
      strays(join('core', 'doctor-service.ts'), "const TOOLS = ['claude', 'gh', 'git'] as const"),
      [],
    )
    assert.equal(strays(join('core', 'doctor-service.ts'), "run('gh', ['pr', 'merge'])").length, 1)
    assert.deepEqual(
      strays(
        join('core', 'doctor-checks.ts'),
        "['GitHub', ghExpiry(gh.text), ['gh', 'auth', 'login']],",
      ),
      [],
    )
    assert.equal(strays(join('core', 'doctor-checks.ts'), "run('gh', ['pr', 'merge'])").length, 1)
    assert.equal(
      strays(
        join('core', 'init-checks.ts'),
        "const g = run('gh', ['pr', 'merge']) ? 1 : await setup.programs.find('gh', search)",
      ).length,
      1,
    )
    assert.equal(
      strays(
        join('core', 'service.ts'),
        "x(run('gh', ['pr', 'merge'])); const TOOLS = ['claude', 'gh', 'git'] as const",
      ).length,
      1,
    )
    assert.equal(
      strays(
        join('core', 'doctor-service.ts'),
        "x(run('gh', ['pr', 'merge'])); const TOOLS = ['claude', 'gh', 'git'] as const",
      ).length,
      1,
    )
    assert.equal(
      strays(
        join('core', 'doctor-checks.ts'),
        "run('gh', ['pr', 'merge']) && ['GitHub', ghExpiry(gh.text), ['gh', 'auth', 'login']],",
      ).length,
      1,
    )
    assert.equal(readerStrays("fetch(u, { method: 'POST' })").length, 1)
    assert.equal(readerStrays('fetch(u, { body })\n  body: x,').length, 1)
  })
})
