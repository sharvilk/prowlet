import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import {
  factsOf,
  thisComputer,
  useAccountEmail,
  useThisComputer,
  withoutLocalFacts,
  NO_FACTS,
} from '../../src/core/localFacts.js'
import { cleanAnswerText } from '../../src/core/askAnswer.js'
import { lookAt } from '../../src/core/lastLook.js'
import { withoutLocal } from '../../src/core/notifyEvent.js'
import { webhookPayload } from '../../src/core/webhookPayload.js'
import type { LocalFacts } from '../../src/core/localFacts.js'
import { shareable } from '../../src/core/doctor-share.js'
import { LIMITS, validateFindings, scrubText } from '../../src/core/findings.js'
import { parseDiff } from '../../src/core/diffParse.js'
import { redactHomePaths, redactSecrets } from '../../src/core/redact.js'

// Invented facts, handed in as values: nothing here is read from the machine.
export const FACTS: LocalFacts = factsOf({
  home: '/Users/riley',
  realHome: '/Users/riley',
  user: 'riley',
  hostName: 'Rileys-MacBook-Pro.local',
  temp: '/var/folders/j_/abc123/T',
  realTemp: '/private/var/folders/j_/abc123/T',
  stateFolder: '/Users/riley/.prowlet',
  configFolder: '/Volumes/Acme Disk/prowlet-config',
})

const gone = (text: string, ...secretParts: string[]): void => {
  const done = withoutLocalFacts(text, FACTS)
  for (const part of secretParts.length === 0
    ? ['riley', 'Riley', 'abc123', 'Acme']
    : secretParts) {
    assert.ok(!done.text.includes(part), `${JSON.stringify(text)} -> ${done.text}`)
  }
  assert.ok(done.count > 0, `not counted: ${text}`)
  assert.equal(withoutLocalFacts(done.text, FACTS).text, done.text, `unstable: ${done.text}`)
}

const LEAKS: Record<string, string[]> = {
  temporary: [
    'see /private/var/folders/j_/abc123/T/x/y.ts now',
    'in /var/folders/j_/abc123/T/x',
    'another /private/var/folders/zz/abc123/T/run',
    'clang -I/var/folders/j_/abc123/C/clang/x.h',
    'error\\n/var/folders/j_/abc123/C/x',
    '@fs/private/var/folders/j_/abc123/0/x',
    '-I/private/var/folders/j_/abc123/T/include',
    '%2Fprivate%2Fvar%2Ffolders%2Fj_%2Fabc123%2FT',
    'var/folders/j_/abc123/T/x',
    'file /private/tmp/prowlet-abc123/out.log',
    '/tmp/claude-501/abc123/x',
  ],
  volume: ['cd /Volumes/Acme Disk/work', 'file:///Volumes/Acme%20Disk/x'],
  computer: [
    'on Rileys-MacBook-Pro today',
    'on rileys-macbook-pro.local today',
    "Riley's MacBook Pro was asleep",
    'Riley’s MacBook Pro was asleep',
    'Rileys\\-MacBook\\-Pro',
    'Rileys%20MacBook%20Pro',
    'ssh riley@Rileys-MacBook-Pro',
    'host Rileys-MacBook-Air.local',
    'HOSTNAME=Rileys-MacBook-Pro',
  ],
  claudeFolder: [
    '~/.claude/projects/-Users-riley-work-shop-api/x.jsonl',
    'the folder -Users-riley-work-shop-api',
    'projects/-private-var-folders-j--abc123-T-x',
    'projects/-Volumes-Acme-Disk-prowlet-config-x',
  ],
  home: [
    '-I/Users/riley/include',
    '-L/Users/riley/lib',
    'gcc -isystem/Users/riley/x',
    '/./Users/riley/x',
    '/System/Volumes/Data/Users/riley/x',
    'Users/riley/work/refund.ts',
    'the folder /USERS/RILEY/x',
    'src/Users/riley/index.ts',
    'coverage/Users/riley/x',
    'http://localhost:5173/@fs/Users/riley/x',
    '\u001b[31m/Users/riley/x',
    '%2FUsers%2Friley%2Fwork',
    'PATH=/Users/riley/bin:/usr/bin',
    'file:///Users/riley/x',
    '/Users/riley/.prowlet/state.db',
  ],
  user: [
    'uid=501(riley) gid=20(staff)',
    'USER=riley',
    'LOGNAME="riley"',
    'scp riley@Rileys-MacBook-Pro.local:x .',
  ],
  other: ['/Users/morgan/x', '-Users-morgan-work', 'Morgans-MacBook-Pro', 'Morgans-iMac.local'],
}

const KEPT = [
  'run /usr/local/bin/node',
  '/opt/homebrew/bin/node',
  'write /tmp/x first',
  'GET /api/users/42',
  'see src/Users/index.ts',
  'cat /etc/hosts',
  'the riley option',
  'thanks riley, this is fine',
  'mac, localhost, server, home and work',
  'USER=$USER HOSTNAME=localhost USER=root LOGNAME=${NAME}',
  'uid=0(root)',
  'edit .env.local and settings.local.json',
  'https://github.com/riley/shop_api/blob/main/src/refund.ts',
  '.go-Users-list and --Users',
  'the /var/folders directory',
  '/private/tmp/x',
  'api/Volumes/3',
  'db@svc.cluster.local',
  'uid=1001(jenkins)',
  'ENV USER=appuser',
  '/tmp/riley/cache and ~riley and "user":"riley" and chown riley /app',
  'USER=riley_old uid=501(rileyx) riley@example.com',
  'Users/riley_old/x',
  'src/users/riley/default.nix',
  "hdiutil detach /Volumes/Morgan's Disk",
  'cd /Volumes/Rileys Disk/work',
  'scp riley@buildbox.local:x .',
  'class="-Users-tab" src/var/folders/xx/index.ts',
  'on riley_mbp or Rileys-MacBook-Pro_1',
  'LOGNAME=git HOSTNAME=redis',
  'admin@example.local',
  'postgres://app@db.local/app',
  'hdiutil detach /Volumes/Installer',
  'class="col -Users-tab"',
  'images/tests-iMac-24.png',
  '/tmp/claude-test',
  'src/app/private/riley.ts',
  '"user":"morgan"',
]

describe('what this computer is never leaves it', () => {
  for (const [kind, texts] of Object.entries(LEAKS)) {
    it(`takes out ${kind} facts in every spelling`, () => {
      for (const text of texts) {
        if (kind === 'other') {
          const done = redactHomePaths(text)
          assert.ok(done.count > 0 && !/morgan/i.test(done.text), `${text} -> ${done.text}`)
        } else gone(text)
      }
    })
  }

  it('leaves what a pull request says about ordinary paths and words', () => {
    for (const text of KEPT) {
      assert.equal(withoutLocalFacts(text, FACTS).text, text)
      assert.equal(withoutLocalFacts(text, NO_FACTS).text, text)
    }
  })

  it('begins a value only where no letter or digit stands before it', () => {
    for (const text of ['xRileys-MacBook-Pro', 'zz-Users-riley-x', 'aUsers/riley/x']) {
      assert.equal(withoutLocalFacts(text, FACTS).text, text)
    }
  })

  it('does not look for a host name that is short or an ordinary word', () => {
    for (const hostName of ['mac', 'localhost', 'server', 'home', 'work', 'abc']) {
      const facts = factsOf({ hostName })
      assert.equal(withoutLocalFacts(`the ${hostName} thing`, facts).count, 0)
    }
  })

  it('gives a file of the checkout its own path, and counts nothing', () => {
    for (const root of ['/var', '/private/var']) {
      const text = `see ${root}/folders/j_/abc123/T/prowlet-workspaces/run-Ab12Cd/tree/src/refund.ts:12`
      assert.deepEqual(withoutLocalFacts(text, FACTS), {
        text: 'see src/refund.ts:12',
        count: 0,
        kinds: {},
      })
    }
  })

  it('says how many and of which kinds, never the value', () => {
    const done = withoutLocalFacts('USER=riley in /var/folders/j_/abc123/T', FACTS)
    assert.deepEqual(done.kinds, { 'temp-path': 1, 'user-name': 1 })
    assert.equal(done.count, 2)
  })

  it('takes linear time on the worst input of GitHub size', () => {
    const units = [
      '/',
      'a.',
      'a-',
      '-',
      '/Users/',
      'Users/riley',
      '-Users-',
      'Rileys-',
      'a-MacBook',
      'aaaas-Mac',
      'uid=1(',
      '@',
      'x@a',
      '/Volumes/a ',
      '/var/folders/',
      'prowlet-workspaces/',
      'riley',
      '/tmp/',
      '%2F',
      '-I/',
      '\\',
      'HOSTNAME=',
      'USER=a.',
    ]
    for (const unit of units) {
      const text = unit.repeat(Math.ceil(65536 / unit.length)).slice(0, 65536)
      const start = performance.now()
      withoutLocalFacts(text, FACTS)
      const ms = performance.now() - start
      assert.ok(ms < 500, `${JSON.stringify(unit)} took ${Math.round(ms)} ms`)
    }
  })
})

describe('the narrower spellings and longer names', () => {
  const out = (text: string, facts: LocalFacts = FACTS): string =>
    withoutLocalFacts(text, facts).text

  it('takes the first label of a longer computer name', () => {
    for (const hostName of ['Rileys-MacBook-Air.corp.acme.com', 'c02xk1abcdef.lan']) {
      const facts = factsOf({ hostName, user: 'riley' })
      const label = hostName.split('.')[0]!
      for (const text of [`on ${label} today`, `on ${label.toUpperCase()}.local today`]) {
        assert.equal(out(text, facts), 'on REDACTED-computer-name today', text)
      }
    }
  })

  it('gives every checkout path of one word its own path', () => {
    const root = '/private/var/folders/j_/abc123/T/prowlet-workspaces/run-Ab12Cd/tree'
    assert.equal(out(`${root}/a.ts|${root}/b.ts`), 'a.ts|b.ts')
    assert.equal(out(`src/a.ts:${root}/src/b.ts`), 'src/a.ts:src/b.ts')
    assert.equal(out(`file://${root}/a.ts;-I${root}/inc`), 'a.ts;-Iinc')
  })

  it('finds a folder with and without the /private macOS puts before it', () => {
    const facts = factsOf({ stateFolder: '/private/opt/scratch/kx93' })
    for (const text of ['/private/opt/scratch/kx93/x', '/opt/scratch/kx93/x']) {
      assert.equal(out(text, facts), 'REDACTED-state-path')
    }
  })

  it('looks for no folder of one part', () => {
    const facts = factsOf({ temp: '/scratch', stateFolder: '/prowl', home: '/root' })
    assert.equal(
      out('in /scratch/x, /prowl and api/root', facts),
      'in /scratch/x, /prowl and api/root',
    )
  })

  it('takes a name that is somebody\u2019s wherever it stands, and any other only as a host', () => {
    for (const hostName of ['Morgans-MacBook-Pro', 'C02XK1ABCDEF']) {
      const facts = factsOf({ hostName, user: 'riley' })
      assert.equal(out(`seen on ${hostName} today`, facts), 'seen on REDACTED-computer-name today')
      assert.equal(out(`seen_${hostName}_x ${hostName}\\_x`, facts).includes(hostName), true)
    }
    const others = [
      'server01',
      'kubernetes01',
      'web2node3',
      'macbook16m2',
      'dev-server',
      'web',
      'mac-mini-m2',
      'riley-mbp',
      'atlas',
      'web-01',
      'MacBook-Pro',
    ]
    for (const hostName of others) {
      const facts = factsOf({ hostName, user: 'riley' })
      const spaced = hostName.replace(/-/g, ' ')
      for (const text of [
        `the ${spaced} runs ${hostName}`,
        `webpack-${hostName}/x my-${hostName}.local`,
        `git@${hostName}.example.com HOSTNAME=${hostName}_1 HOSTNAME=${hostName}\\_1`,
      ]) {
        assert.equal(out(text, facts), text)
      }
      for (const text of [
        `ssh x@${hostName}`,
        `ping ${hostName}.local`,
        `HOSTNAME="${hostName}"`,
        `{"hostname": "${hostName}"}`,
        `\\"hostname\\":\\"${hostName}\\"`,
      ]) {
        assert.ok(!out(text, facts).includes(hostName), `${text} -> ${out(text, facts)}`)
      }
    }
  })

  it('spoils no ordinary sentence for an account or a computer with an everyday name', () => {
    for (const [user, hostName] of [
      ['mac', 'Mac.local'],
      ['mac', 'MacBook-Pro.local'],
      ['dev', 'dev-server'],
      ['admin', 'admin'],
      ['runner', 'runner'],
      ['web', 'web'],
      ['test', 'test'],
      ['will', 'will'],
      ['max', 'max'],
      ['sam', 'sample-host'],
      ['root', 'localhost'],
    ] as const) {
      for (const text of [
        'On a Mac the watcher fires twice; on a MacBook Pro this takes 4 s.',
        'The dev server binds to 0.0.0.0, and webpack-dev-server does too.',
        "if (user.role === 'admin') and admin@company.local in the seed data",
        'The runner retries for ever, the web build fails and the test hangs.',
        'It will throw: Math.max(...sample) of /Volumes/Macintosh HD/x',
        'ssh root@localhost, USER=root, uid=0(root), sample-host.example.com',
      ]) {
        assert.equal(out(text, factsOf({ user, hostName })), text, `${user} on ${hostName}`)
      }
    }
  })

  it('takes a volume of this computer, and no other', () => {
    assert.ok(out('/Volumes/Acme Disk/x').startsWith('REDACTED-'))
    for (const text of [
      '/Volumes/Installer/x',
      '/Volumes/riley-backup/x',
      'docker/volumes/acme disk/init.sql',
      "/Volumes/Morgan's Disk/x",
      'api/Volumes/3',
    ]) {
      assert.equal(out(text), text)
    }
  })

  it('takes a computer name in either Unicode form', () => {
    const name = 'jos\u00e9s-macbook-pro'
    for (const hostName of [name, name.normalize('NFD')]) {
      for (const text of [name, name.normalize('NFD')]) {
        assert.equal(out(text, factsOf({ hostName })), 'REDACTED-computer-name')
      }
    }
  })

  it('takes the home folder under a volume, a variable or a mount', () => {
    for (const text of [
      '/Volumes/Macintosh HD/Users/riley/x',
      '$ROOT/Users/riley/x',
      '/mnt/host/Users/riley/x',
      '/Users//riley/x',
      '\\Users\\riley\\x',
      'cwd=/Users/riley\\nPATH=1',
      'error:\\n/Users/riley/x',
      '%2FUsers%2Friley',
      '\\/Users\\/riley',
    ]) {
      assert.ok(!out(text).includes('riley'), out(text))
    }
  })

  it('replaces a fact in code where it stands, and drops the field only for a home shape', () => {
    useThisComputer(FACTS)
    assert.equal(
      scrubText("import x from 'src/Users/riley/x'", 'code')!.text,
      "import x from 'src/REDACTED-home-path'",
    )
    assert.equal(
      scrubText('run(); // on Rileys-MacBook-Pro', 'code')!.text,
      'run(); // on REDACTED-computer-name',
    )
    assert.equal(scrubText('open("/Users/riley/x")', 'code')!.text, 'REDACTED-home-file-contents')
    useThisComputer(NO_FACTS)
  })

  it('reads a long run of addresses in linear time', () => {
    const text = `${'a://a:b'.repeat(11000).slice(0, 65536)}@`
    const start = performance.now()
    redactSecrets(text)
    assert.ok(performance.now() - start < 50 * 4)
  })
})

describe('the cleaner takes this computer out of every field', () => {
  afterEach(() => useThisComputer(NO_FACTS))

  const diff = parseDiff(
    [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-x',
      '+y',
      '',
    ].join('\n'),
  )
  const finding = (over: Record<string, unknown>) => ({
    id: 'F1',
    severity: 'minor',
    category: 'tests',
    path: 'src/a.ts',
    line: 1,
    title: 'A title',
    body: 'A body',
    ...over,
  })
  const read = (over: Record<string, unknown>) => {
    const done = validateFindings(
      { findings: [finding(over)] },
      diff,
      { pass: 'reviewer', lens: 'tests' },
      new Set(['src/a.ts']),
    )
    assert.ok(done.ok, done.ok ? '' : done.rejection.detail)
    return done.value.findings[0]!
  }

  it('in prose, titles, code and diagrams', () => {
    useThisComputer(FACTS)
    const leak = "Riley's MacBook Pro wrote /var/folders/j_/abc123/T/x for uid=501(riley)"
    const got = read({
      title: leak,
      body: leak,
      evidence: leak,
      suggestion: leak,
      diagram: leak.replace('’', "'"),
      fix: leak,
    })
    assert.ok(!/riley|abc123|MacBook/i.test(JSON.stringify(got)), JSON.stringify(got))
    for (const kind of ['prose', 'line', 'code', 'diagram'] as const) {
      assert.ok(!/abc123/.test(scrubText(leak, kind)!.text))
    }
    assert.ok(redactHomePaths('on Rileys-MacBook-Pro').count === 1)
  })

  it('replaces a fact in the path of a file outside the diff where it stands', () => {
    useThisComputer(FACTS)
    for (const [path, kept] of [
      ['Users/riley/work/refund.ts', 'REDACTED-home-path'],
      ['Rileys-MacBook-Pro/refund.ts', 'REDACTED-computer-name/refund.ts'],
      ['the notes say riley should look at this', 'the notes say riley should look at this'],
    ]) {
      const got = read({ path, line: null })
      assert.equal(got.path, kept)
      assert.equal(got.outside?.exists, false)
    }
    // a rooted path was never a repository path: the answer is rejected, as ever
    for (const path of ['/Users/riley/work/refund.ts', '~/notes.md']) {
      const done = validateFindings({ findings: [finding({ path, line: null })] }, diff, {
        pass: 'reviewer',
        lens: 'tests',
      })
      assert.ok(!done.ok && !done.rejection.detail.includes('riley'))
    }
  })

  it('rejects nothing for a fact of this computer, also one that makes a text longer', () => {
    useThisComputer(factsOf({ hostName: 'web', user: 'max', home: '/Users/max' }))
    for (const body of [
      'The dump goes to /tmp/max_upload.bin and `/var/run/max_server.pid`.',
      'Set USER=max_user and HOSTNAME=web_1, min~max, Users/max_old/x.',
      '**max**@web and _max_@web.local',
    ]) {
      read({ body, title: body, evidence: body })
    }
    useThisComputer(factsOf({ hostName: 'Rileys-MacBook-Pro' }))
    read({ body: '@Rileys MacBook Pro/ and @Rileys MacBook Pro~ answer.' })
    // the value is taken to the end of its word, so nothing of the path is left behind it
    useThisComputer(factsOf({ home: '/Users/dev stone' }))
    assert.equal(read({ body: 'see /Users/dev stone& now' }).body, 'see REDACTED-home-path now')
    useThisComputer(factsOf({ hostName: 'web', user: 'max', home: '/Users/max' }))
    const long = `${'a'.repeat(LIMITS.title - 8)} x@web`
    assert.ok(read({ title: long }).title.includes('REDACTED-computer-name'))
  })

  it('replaces a computer named after its owner whole in a shared doctor report', () => {
    useThisComputer(FACTS)
    const said = shareable('Riley\u2019s MacBook Pro at /Users/riley/x', {
      account: null,
      repos: [],
    })
    assert.equal(said, 'COMPUTER at PATH')
  })

  it('rejects nothing where a marker meets a mention, a slash or emphasis', () => {
    useThisComputer(factsOf({ hostName: 'web' }))
    read({ body: 'read @web.local/ now' })
    useThisComputer(FACTS)
    for (const body of ['@Rileys MacBook Pro~/> here', 'on **Rileys**-MacBook-Pro now']) {
      read({ body })
    }
  })

  it('keeps a diagram and a fix that name this computer', () => {
    useThisComputer(FACTS)
    const got = read({ diagram: 'a -> Rileys-MacBook-Pro', fix: 'Do not read USER=riley.' })
    assert.equal(got.diagram, 'a -> REDACTED-computer-name')
    assert.equal(got.fix, 'Do not read USER=REDACTED-user-name.')
  })
})

describe("the Claude account's e-mail address", () => {
  const OWNER = 'riley.stone@example.com'
  const SPELLINGS = [
    OWNER,
    'Riley.Stone@Example.COM',
    'riley.stone&#64;example.com',
    'riley.stone&#x40;example&#46;com',
    'riley&#x2E;stone&commat;example&period;com',
    'riley.stone%40example.com',
    'riley%2Estone%40example%2ecom',
    'riley\\.stone\\@example\\.com',
    'mailto%3Ariley.stone@example.com',
    '\\u003criley.stone@example.com\\u003e',
    'riley.stone\\u0040example.com',
    'riley.stone\\x40example\\u002ecom',
    'riley.stone+ci%40example.com',
    'Riley.Stone+news.2026@example.com',
    'GoogleDrive-riley.stone@example.com',
  ]
  const WITH = factsOf({ accountEmail: OWNER })
  afterEach(() => useThisComputer(NO_FACTS))

  const clean = (text: string): void => {
    assert.ok(!/riley/i.test(text), text)
    assert.ok(!/example(\.|&#46;|&period;|%2e)com/i.test(text), text)
  }

  it('is taken out however it is written, and counted as its own kind', () => {
    for (const spelling of SPELLINGS) {
      const done = withoutLocalFacts(`ask ${spelling}, then merge.`, WITH)
      clean(done.text)
      assert.equal(done.kinds['account-email'], 1, spelling)
    }
  })

  it('knows an address with an apostrophe, however that is written', () => {
    const with_ = factsOf({ accountEmail: "o'brien@example.com" })
    for (const written of [
      "o'brien@example.com",
      'O’Brien@example.com',
      'o&#39;brien@example.com',
      'o\\u0027brien@example.com',
      'o%27brien%40example.com',
    ]) {
      const { text } = withoutLocalFacts(`to ${written}.`, with_)
      assert.equal(text, 'to REDACTED-account-email.', written)
    }
  })

  it('leaves 500 ordinary texts with other addresses exactly as they are', () => {
    const others = [
      'dev@example.com',
      'xriley.stone@example.com',
      'a.riley.stone@example.com',
      'riley.stone@example.com.au',
      'riley.stone@example.community',
      'riley.stone@other.org',
      'riley@example.com',
      'riley+stone@example.com',
      'x-riley.stone@example.com',
      'bot&#64;example.com',
      'git@github.com:example/shop.git',
    ]
    const frames = [
      (a: string) => `const to = '${a}'`,
      (a: string) => `send(${a}) // see ${a}.`,
      (a: string) => `{"email": "${a}"}`,
      (a: string) => `Ask <${a}> about it`,
      (a: string) => `SELECT * FROM users WHERE mail = "${a}";`,
    ]
    let n = 0
    for (let i = 0; i < 500; i++) {
      const text = `${i}: ${frames[i % frames.length]!(others[(i * 7 + (i >> 3)) % others.length]!)}`
      assert.equal(withoutLocalFacts(text, WITH).text, text)
      n++
    }
    assert.equal(n, 500)
  })

  it('changes nothing when there is no address: not signed in, an API key, an answer without one', () => {
    for (const none of [undefined, '', 'not an address', 42]) {
      useThisComputer(NO_FACTS)
      useAccountEmail(none)
      assert.deepEqual(thisComputer().emails, [])
    }
    assert.deepEqual(factsOf({ accountEmail: 'nobody' }).emails, [])
  })

  it('remembers the accounts switched away from, the newest four', () => {
    useThisComputer(NO_FACTS)
    for (const n of [1, 2, 3, 4, 5, 5]) useAccountEmail(`a${n}@example.com`)
    assert.deepEqual(
      thisComputer().emails,
      [2, 3, 4, 5].map((n) => `a${n}@example.com`),
    )
  })

  it('is in no field of a review, an answer, a written review, a notice, the webhook or a shared report', () => {
    useThisComputer(NO_FACTS)
    useAccountEmail(OWNER)
    const planted = `${OWNER} and riley.stone&#64;example.com`
    const diff = parseDiff(
      'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n',
    )
    const review = validateFindings(
      {
        findings: [
          {
            id: 'F1',
            path: 'a.ts',
            line: 1,
            severity: 'major',
            category: 'correctness',
            title: `Mail ${planted}`,
            body: `Written to ${planted}.`,
            evidence: `to = '${planted}' // %40 riley.stone%40example.com`,
            suggestion: `to = '${planted}'`,
            fix: `Stop mailing ${planted}.`,
            diagram: `job -> ${planted}`,
          },
        ],
        summary: `Mail ${planted}`,
      },
      diff,
      { pass: 'reviewer', lens: 'tests' },
    )
    assert.ok(review.ok, review.ok ? '' : review.rejection.detail)
    assert.equal(review.value.findings.length, 1)
    clean(JSON.stringify(review))
    assert.ok(JSON.stringify(review).includes('REDACTED-account-email'))

    clean(JSON.stringify(cleanAnswerText(`It goes to ${planted}.`)))
    clean(scrubText(`a reply for ${planted}`, 'prose')!.text)
    clean(lookAt(`body ${planted}\n\n\`\`\`\n${planted}\n\`\`\``).text)

    const event = {
      kind: 'needs_you' as const,
      repo: 'acme/shop',
      number: 4,
      title: `Fix ${planted}`,
      summary: `held for ${planted}`,
    }
    clean(JSON.stringify(webhookPayload(event)))
    clean(JSON.stringify(withoutLocal(event)))
    clean(shareable(`Claude: signed in as ${planted}`, { account: null, repos: [] }))
  })
})
