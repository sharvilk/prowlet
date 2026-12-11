import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { scrubbed } from '../findingFixtures.js'
import { hasHomePath, redactHomePaths, redactSecrets } from '../../src/core/redact.js'

// Fake secrets in the real shapes, built here so no real one is ever in the repository.
const rnd = (alphabet: string, length: number, seed: number): string => {
  let out = ''
  let x = seed
  for (let i = 0; i < length; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    out += alphabet.charAt(x % alphabet.length)
  }
  return out
}
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const UPPER_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const B64 = ALNUM + '/+'
const secrets = {
  github: 'gh' + 'p_' + rnd(ALNUM, 36, 1),
  githubOauth: 'gh' + 'o_' + rnd(ALNUM, 36, 2),
  githubServer: 'gh' + 's_' + rnd(ALNUM, 36, 3),
  githubPat: 'github_' + 'pat_' + rnd(ALNUM, 40, 4) + '_' + rnd(ALNUM, 20, 5),
  awsKey: 'AK' + 'IA' + rnd(UPPER_DIGITS, 16, 6),
  awsSession: 'AS' + 'IA' + rnd(UPPER_DIGITS, 16, 7),
  awsSecret: rnd(B64, 40, 8),
  slack: 'xo' + 'xb-' + rnd('0123456789', 12, 9) + '-' + rnd(ALNUM, 24, 10),
  anthropic: 'sk-' + 'ant-api03-' + rnd(ALNUM + '_-', 60, 11),
  openai: 'sk-' + rnd(ALNUM, 48, 12),
  openaiProject: 'sk-' + 'proj-' + rnd(ALNUM + '_-', 80, 13),
  jwt: 'eyJ' + rnd(ALNUM, 17, 14) + '.eyJ' + rnd(ALNUM, 30, 15) + '.' + rnd(ALNUM + '_-', 43, 16),
}

describe('redactSecrets', () => {
  const shapes: [string, string][] = [
    ['github-token', secrets.github],
    ['github-token', secrets.githubOauth],
    ['github-token', secrets.githubServer],
    ['github-token', secrets.githubPat],
    ['aws-access-key', secrets.awsKey],
    ['aws-access-key', secrets.awsSession],
    ['slack-token', secrets.slack],
    ['anthropic-key', secrets.anthropic],
    ['openai-key', secrets.openai],
    ['openai-key', secrets.openaiProject],
    ['jwt', secrets.jwt],
  ]
  for (const [kind, secret] of shapes) {
    it(`removes a ${kind} (${secret.slice(0, 4)}...) in prose and in code`, () => {
      for (const text of [`the key is ${secret} here`, `const k = "${secret}"`, `${secret}`]) {
        const r = redactSecrets(text)
        assert.ok(!r.text.includes(secret), r.text)
        assert.ok(r.text.includes(`REDACTED-`), r.text)
        assert.equal(r.count, 1)
      }
    })
  }

  it('removes an AWS secret next to its key id, with or without a name', () => {
    const named = redactSecrets(`aws_secret_access_key = ${secrets.awsSecret}`)
    assert.ok(!named.text.includes(secrets.awsSecret))
    const paired = redactSecrets(`${secrets.awsKey}\n${secrets.awsSecret}`)
    assert.ok(!paired.text.includes(secrets.awsSecret))
    assert.ok(paired.text.includes('REDACTED-aws-secret-key'))
    const csv = redactSecrets(`AWS_SECRET_ACCESS_KEY="${secrets.awsSecret}"`)
    assert.ok(!csv.text.includes(secrets.awsSecret))
  })

  it('removes a whole private key block, and an unterminated one to the end', () => {
    const body = rnd(B64, 64, 20) + '\n' + rnd(B64, 64, 21)
    const whole = redactSecrets(
      `before\n-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----\nafter`,
    )
    assert.equal(whole.text, 'before\nREDACTED-private-key\nafter')
    const open = redactSecrets(`x\n-----BEGIN OPENSSH PRIVATE KEY-----\n${body}`)
    assert.ok(!open.text.includes(body.slice(0, 20)))
    assert.equal(
      redactSecrets('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----').count,
      1,
    )
  })

  it('removes the value of password, secret and token assignments, keeping the name', () => {
    const cases: [string, string][] = [
      ['password=hunter2hunter2', 'password=REDACTED-secret'],
      ['DB_PASSWORD: "correct horse"', 'DB_PASSWORD: "REDACTED-secret"'],
      ['{"client_secret": "abc123xyz"}', '{"client_secret": "REDACTED-secret"}'],
      ["const apiKey = 'k_9f8e7d6c5b'", "const apiKey = 'REDACTED-secret'"],
      ['token = a1b2c3d4e5f6', 'token = REDACTED-secret'],
    ]
    for (const [text, expected] of cases) assert.equal(redactSecrets(text).text, expected)
  })

  it('removes the value of passcode and passphrase assignments, keeping the name', () => {
    const cases: [string, string][] = [
      ['passcode = "482913"', 'passcode = "REDACTED-secret"'],
      ['passcode: "ab"', 'passcode: "REDACTED-secret"'],
      ['WIFI_PASSCODE=hunter2hunter2', 'WIFI_PASSCODE=REDACTED-secret'],
      ['{"passphrase": "correct horse"}', '{"passphrase": "REDACTED-secret"}'],
      ["const passphrase = 'x9y8z7w6'", "const passphrase = 'REDACTED-secret'"],
    ]
    for (const [text, expected] of cases) assert.equal(redactSecrets(text).text, expected)
  })

  it('removes a short, unquoted or numeric passcode or passphrase, in any file shape', () => {
    const cases: [string, string][] = [
      ['passcode=482913', 'passcode=REDACTED-secret'],
      ['passcode: 4829', 'passcode: REDACTED-secret'],
      ['{"passcode": 482913, "user": "a"}', '{"passcode": REDACTED-secret, "user": "a"}'],
      ['PASSCODE=1234', 'PASSCODE=REDACTED-secret'],
      ['passphrase: "ab"', 'passphrase: "REDACTED-secret"'],
      ["passphrase = 'x'", "passphrase = 'REDACTED-secret'"],
      ['passcode: "my pass code"', 'passcode: "REDACTED-secret"'],
      ['{"passcode":4829}', '{"passcode":REDACTED-secret}'],
      ['passcode := "4829"', 'passcode := "REDACTED-secret"'],
      ["'passcode' => '4829'", "'passcode' => 'REDACTED-secret'"],
      ['passphrase=abc123', 'passphrase=REDACTED-secret'],
    ]
    for (const [text, expected] of cases) {
      const r = redactSecrets(text)
      assert.equal(r.text, expected)
      assert.equal(redactSecrets(r.text).count, 0)
    }
  })

  it('masks the value of a plain env or YAML entry for these names, with or without a digit', () => {
    const cases: [string, string][] = [
      ['BACKUP_PASSPHRASE=correct-horse-battery-staple', 'BACKUP_PASSPHRASE=REDACTED-secret'],
      ['export WIFI_PASSCODE=opensesame', 'export WIFI_PASSCODE=REDACTED-secret'],
      ['passphrase: hunter-horse', 'passphrase: REDACTED-secret'],
      ['  signing_passphrase: hunter-horse  ', '  signing_passphrase: REDACTED-secret'],
      ['a: 1\npasscode: swordfish\nb: 2', 'a: 1\npasscode: REDACTED-secret\nb: 2'],
    ]
    for (const [text, expected] of cases) {
      const r = redactSecrets(text)
      assert.equal(r.text, expected)
      assert.match(r.text, /REDACTED-secret/)
      assert.ok(!/hunter-horse|correct-horse|opensesame|swordfish/.test(r.text), r.text)
    }
  })

  it('masks a several-word value, a value with a comment, a list item and a block scalar', () => {
    const cases: [string, string][] = [
      ['backup_passphrase: correct horse battery staple', 'backup_passphrase: REDACTED-secret'],
      ['PASSPHRASE=correct horse battery staple', 'PASSPHRASE=REDACTED-secret'],
      ['passphrase: correct-horse  # rotated', 'passphrase: REDACTED-secret  # rotated'],
      ['PASSPHRASE=correct-horse # rotated', 'PASSPHRASE=REDACTED-secret # rotated'],
      [
        '  - BACKUP_PASSPHRASE=correct-horse-battery-staple',
        '  - BACKUP_PASSPHRASE=REDACTED-secret',
      ],
      ['- passphrase: correct-horse', '- passphrase: REDACTED-secret'],
      ['passphrase: horse:battery', 'passphrase: REDACTED-secret'],
      [
        'a: 1\npassphrase: |\n  correct horse\n  battery staple\nb: 2',
        'a: 1\npassphrase: |\n  REDACTED-secret\n  REDACTED-secret\nb: 2',
      ],
      [
        'x:\n  passcode: >-\n    opensesame\n\n    again\n  next: 1',
        'x:\n  passcode: >-\n    REDACTED-secret\n\n    REDACTED-secret\n  next: 1',
      ],
      ['passphrase: |\r\n  correct horse\r\nb: 2', 'passphrase: |\r\n  REDACTED-secret\r\nb: 2'],
    ]
    for (const [text, expected] of cases) {
      const r = redactSecrets(text)
      assert.equal(r.text, expected, text)
      assert.equal(redactSecrets(r.text).count, 0, text)
    }
    assert.equal(redactSecrets('passphrase: |\nnext: 1').count, 0)
  })

  it('leaves config and code that holds the name but not a secret', () => {
    for (const text of [
      'self.passphrase = passphrase',
      'passcode: PasscodeHash',
      'passphrase: SecretStr',
      'passcode_enabled: off',
      'require_passphrase: yes',
      'passcode_type: numeric',
      'passcode: ~',
      'passcode: no',
      'passphrase: os.environ',
      'passphrase: string | null',
      'passcode: number[]',
      'passcode: required',
    ]) {
      const r = redactSecrets(text)
      assert.equal(r.text, text)
      assert.equal(r.count, 0, text)
    }
  })

  it('a bare passcode value stops at a closing bracket or a backtick', () => {
    assert.equal(redactSecrets('["passcode":4829]').text, '["passcode":REDACTED-secret]')
    assert.equal(
      redactSecrets('set `passcode=4829` first').text,
      'set `passcode=REDACTED-secret` first',
    )
  })

  it('leaves code that only looks like an env or YAML entry for these names', () => {
    for (const text of [
      'passcode: string',
      'passphrase: Passphrase;',
      'passcode = undefined',
      'passcode: null',
      'const passcode = readPasscode()',
      'passphrase: boolean',
      'if (passcode === other) return',
      'PASSCODE_LENGTH = 6',
      'const PASSCODE_LENGTH = 6;',
      'passcodeTtlSeconds: 300',
      'MAX_PASSCODE_ATTEMPTS=5',
      'passcode: "${PASSCODE}"',
      'passphrase: "$PASSPHRASE"',
      'the passcode: four digits are shown',
    ]) {
      const r = redactSecrets(text)
      assert.equal(r.text, text)
      assert.equal(r.count, 0)
    }
  })

  it('leaves a sentence or a declaration that only uses the word passcode or passphrase alone', () => {
    for (const text of [
      'the passcode is required to open the door',
      'ask for your passphrase before signing',
      'passcode: string',
      'if (passcode === undefined) throw new Error("no passcode")',
      'passphrase_hint is shown on the form',
      'const passcode = readPasscode()',
    ]) {
      const r = redactSecrets(text)
      assert.equal(r.text, text)
      assert.equal(r.count, 0)
    }
  })

  it('removes the value of a password written with := or =>', () => {
    for (const [text, expected] of [
      ['password := "hunter2hunter2"', 'password := "REDACTED-secret"'],
      ["'password' => 'hunter2hunter2'", "'password' => 'REDACTED-secret'"],
    ] as [string, string][]) {
      assert.equal(redactSecrets(text).text, expected)
    }
    for (const text of [
      'const f = password => check(password)',
      'tokens.map(token => token.slice(0, 8))',
      'secrets.map(secret => secret[0])',
      'apiKeys.forEach(apiKey => console.log(apiKey.substring(0, 4)))',
      'logins.map(passcode => passcode.slice(0, 2))',
    ]) {
      assert.equal(redactSecrets(text).text, text)
    }
  })

  it('removes a bearer token and a password inside a URL', () => {
    const bearer = redactSecrets('Authorization: Bearer ' + rnd(ALNUM, 40, 30))
    assert.match(bearer.text, /REDACTED-bearer-token/)
    const url = redactSecrets('git clone https://deploy:s3cr3tvalue@host.example/r.git')
    assert.equal(url.text, 'git clone https://REDACTED-url-credentials@host.example/r.git')
  })

  it('leaves ordinary code and prose alone', () => {
    for (const text of [
      'const token: string = readToken()',
      'if (password === undefined) throw new Error("no password")',
      'the risk-assessment-framework-for-the-whole-team is documented',
      'task-queue-manager-implementation-details-here-long-name',
      'sha 3f786850e387550fdab836ed7e6dc881de23001b',
      'const user = getUser(token)',
      'password: string',
      'let secretCount = 42',
    ]) {
      const r = redactSecrets(text)
      assert.equal(r.text, text)
      assert.equal(r.count, 0)
    }
  })

  it('is stable: a second pass finds nothing in the output of the first', () => {
    const text = `a ${secrets.github} b password=abc12345678 c ${secrets.jwt} d`
    const redact = (t: string) => redactSecrets(redactHomePaths(t).text)
    const once = redact(text)
    assert.ok(once.count >= 3)
    const twice = redact(once.text)
    assert.equal(twice.text, once.text)
    assert.equal(twice.count, 0)
  })

  it('treats two tokens written back to back as two hits, with nothing of either left', () => {
    const second = 'gh' + 'p_' + rnd(ALNUM, 36, 99)
    const r = redactSecrets(`${secrets.github}${second}`)
    assert.equal(r.count, 2)
    assert.equal(r.text, 'REDACTED-githubREDACTED-github'.replace(/github/g, 'github-token'))
  })

  it('settles a run of secrets whose markers sit next to each other', () => {
    const chain = `aws_key=${secrets.awsSecret} aws_key=${secrets.awsSecret};aws_key=${secrets.awsSecret}`
    const once = redactSecrets(chain)
    assert.equal(once.count, 3)
    assert.ok(!once.text.includes(secrets.awsSecret.slice(0, 20)))
    assert.deepEqual(redactSecrets(once.text), { text: once.text, count: 0, kinds: {} })
  })

  it('counts every hit by kind, never by value', () => {
    const r = redactSecrets(`${secrets.github} ${secrets.awsKey} password: "hunter2hunter2"`)
    assert.deepEqual(r.kinds, { 'github-token': 1, 'aws-access-key': 1, secret: 1 })
    assert.equal(
      Object.values(r.kinds).reduce((a, b) => a + b, 0),
      r.count,
    )
    assert.equal(redactHomePaths('see /Users/jo/app and ~/x/y').count, 2)
    assert.deepEqual(redactHomePaths('see /Users/jo/app and ~/x/y').kinds, { 'home-path': 2 })
    assert.deepEqual(redactSecrets('nothing here').kinds, {})
  })

  it('leaves a quoted value that is plainly not a secret, and still redacts the real ones', () => {
    for (const text of [
      "FAKE_API_TOKEN = 'fake-token-for-tests'",
      'api_key: "your-key-here"',
      'password: "changeme"',
      'api_key: "placeholder"',
      'auth: "${AUTH_TOKEN}"',
      'password: "{{ vault.password }}"',
      'api_key: "<your api key>"',
      'password: "$DB_PASSWORD"',
      'password: "%DB_PASSWORD%"',
      '"credential_expires_at": "2026-12-09T10:00:00Z"',
      'token_expires: "2026-12-09"',
      'secret_version: "20251209"',
      'auth_timeout: "30.5"',
      'api_token: "fake-token-for-tests"',
      'api_key: "<your-api-key>"',
      'token: "${API_TOKEN}"',
      'timeout_secret_ms: "3000"',
    ]) {
      assert.equal(redactSecrets(text).count, 0, text)
    }
    for (const text of [
      'password: "hunter2hunter2"',
      `STRIPE_TEST_API_KEY = '${'sk_' + 'test_'}${rnd(ALNUM, 24, 17)}'`,
      "API_TOKEN = 'test-9f8e7d6c5b4a'",
      'secret: "Example-Value-1234"',
      'token = "dummy_value_12345"',
      'mock_secret: "mock-9f8e7d6c5b4a3"',
      'sample_api_key: "sample-9f8e7d6c5b4a3"',
    ]) {
      assert.equal(redactSecrets(text).count, 1, text)
    }
  })

  it('a value is left unmasked only when it is plainly a placeholder', () => {
    for (const text of [
      'secret: "{password: hunter2xx, host: example.com}"',
      'password: "fake-Pa55w0rd-9xK"',
      'password: "myexample#2024Zq"',
      'redis_password: "redis://:Pa55w0rd@example.com:6379"',
      'password: "<hunter2>"',
      'password: "123456"',
      'auth_pin: "482193"',
      'api_key: "4815162342"',
      'token: "12345678"',
      'password_hint: "123456"',
      'secret_key: "20481516"',
      'api_token: "fake token here"',
      'token: "fake-REDACTED-secret"',
    ]) {
      const r = redactSecrets(text)
      assert.ok(r.count >= 1, text)
      assert.ok(r.text.includes('REDACTED-'), r.text)
    }
    assert.ok(
      !redactSecrets('secret: "{password: hunter2xx, host: example.com}"').text.includes('hunter2'),
    )
    assert.ok(!redactSecrets('password: "fake-Pa55w0rd-9xK"').text.includes('Pa55w0rd'))
  })

  it('a template variable name is left and a number is left only under a name that says it is a quantity', () => {
    for (const text of [
      'password: "{{ vault_password }}"',
      'token: "{{api.token}}"',
      'api_key: "<your-token>"',
      'retry_token_count: "5"',
      'token_ttl: "3600"',
      'authTimeoutMs: "30000"',
      'config.auth.port: "8443"',
    ]) {
      assert.equal(redactSecrets(text).count, 0, text)
    }
  })

  it('a template reference is an upper-case environment name only', () => {
    assert.equal(redactSecrets('password: "$unshine2024"').count, 1)
    assert.equal(redactSecrets('password: "%Passw0rd%"').count, 1)
    assert.equal(redactSecrets('token: "${api_token}"').count, 1)
    assert.equal(redactSecrets('token: "${API_TOKEN}"').count, 0)
    assert.equal(redactSecrets('token: "$API_TOKEN"').count, 0)
  })

  it('a quoted value that a rule partly masked is not skipped whole', () => {
    const conn = `connection_secret: "Server=prod;Password=Pa55w0rd!;ApiKey=${secrets.openai}"`
    const r = redactSecrets(conn)
    assert.ok(!r.text.includes('Pa55w0rd'), r.text)
    assert.ok(!r.text.includes(secrets.openai), r.text)
    const tail = redactSecrets(`token: "${secrets.github}:tail"`)
    assert.equal(tail.text, 'token: "REDACTED-secret"')
    const named = redactSecrets('db_password_url: "Server=db.example-corp.net;Password=Pa55w0rd!"')
    assert.ok(!named.text.includes('Pa55w0rd'), named.text)
  })

  it('the specific token rules redact whatever words the value holds', () => {
    for (const text of [
      `fake_token = '${secrets.github}'`,
      `example: ${secrets.github}`,
      `dummy ${secrets.awsKey}`,
    ]) {
      assert.ok(redactSecrets(text).count >= 1, text)
    }
  })

  it('counts every hit', () => {
    assert.equal(redactSecrets(`${secrets.github} ${secrets.awsKey} ${secrets.slack}`).count, 3)
  })
})

describe('home folder paths', () => {
  it('replaces paths under /Users, /home, C:\\Users and dot-folders of home', () => {
    const cases = [
      'see /Users/someone/.ssh/id_ed25519 for it',
      'cat /home/dev/.aws/credentials now',
      'C:\\Users\\Someone\\.npmrc is read',
      'reads ~/.config/gh/hosts.yml',
      'cp ~/.ssh/config /tmp',
      'ls $HOME/.aws',
      'in /Users/someone',
    ]
    for (const text of cases) {
      const r = redactHomePaths(text)
      assert.match(r.text, /REDACTED-home-path/, text)
      assert.ok(
        !/someone|\.ssh|\.aws|\.config\/gh|\.npmrc/.test(r.text.replace('REDACTED-home-path', '')),
        r.text,
      )
      assert.equal(r.count, 1)
      assert.equal(hasHomePath(text), true)
    }
  })

  it('replaces every other form of a home path, in the text and in what hasHomePath sees', () => {
    const forms = [
      '~/Documents/a.txt',
      '~bob/x',
      '$HOME/notes',
      '${HOME}/x',
      '%USERPROFILE%\\Documents',
      '%HOMEPATH%',
      '/root/.bashrc',
      'file:///Users/bob/x',
      'file://localhost/home/bob/x',
      'file:///C:/Users/bob/x',
      'C:/Users/bob/x',
      '/Users/John Smith/x',
      '/users/bob',
      '/Home/Bob/x',
      'C:\\Users\\John Smith\\x',
      'cd ~/project',
    ]
    for (const form of forms) {
      for (const text of [form, `see ${form} now`, `"${form}"`]) {
        const r = redactHomePaths(text)
        assert.equal(r.count, 1, text)
        assert.ok(r.text.includes('REDACTED-home-path'), text)
        assert.doesNotMatch(r.text, /bob|Smith|John|Documents|notes|bashrc|project/, r.text)
        assert.equal(hasHomePath(text), true, text)
      }
    }
  })

  it('takes a name with spaces only up to the next slash and keeps the words after it', () => {
    assert.equal(
      redactHomePaths('open /Users/John Smith/x.txt please').text,
      'open REDACTED-home-path please',
    )
    assert.equal(redactHomePaths('see /Users/bob for it').text, 'see REDACTED-home-path for it')
  })

  it('replaces a home path with extra slashes before the name', () => {
    assert.equal(redactHomePaths('x /Users//someone/x').text, 'x REDACTED-home-path')
    assert.equal(redactHomePaths('x /home///someone/notes').text, 'x REDACTED-home-path')
    assert.equal(hasHomePath('x /Users//someone/x'), true)
  })

  it('replaces a home path with a doubled leading slash, and leaves a doubled slash after a word', () => {
    assert.equal(
      redactHomePaths('see //Users/someone/.ssh/id_rsa now').text,
      'see REDACTED-home-path now',
    )
    assert.equal(hasHomePath('x ///home/bob/y'), true)
    assert.equal(redactHomePaths('src//Users/list.ts').count, 0)
  })

  it('leaves repository paths, relative paths and a bare ~ alone', () => {
    for (const text of [
      'src/Users/list.ts',
      'open ./home/page.ts',
      'a ~ alone and ~5 and 5~/x',
      'the %PATH% and $HOMEWORK and $HOME alone',
      'a /root account and /rooted/x',
      'src/Users/x and lib/home/y and https://example.org/Users/x',
      'the /usr/bin folder',
      'a /Users page',
    ]) {
      assert.equal(redactHomePaths(text).count, 0, text)
      assert.equal(hasHomePath(text), false, text)
    }
  })
})

describe('secrets after a word character, and the extra shapes', () => {
  it('redacts a token that follows a word character or an underscore', () => {
    for (const text of [
      `token_${secrets.github}`,
      `k_${secrets.openai}`,
      `x_${secrets.awsKey}`,
      `a${secrets.github}`,
      `a${secrets.slack}`,
      `a${secrets.anthropic}`,
      `a${secrets.jwt}`,
      `(${secrets.awsKey})`,
    ]) {
      const r = redactSecrets(text)
      assert.match(r.text, /REDACTED-/, text)
      assert.doesNotMatch(r.text, /ghp_|AKIA|sk-|xoxb|eyJ/, r.text)
    }
  })

  it('redacts what hidden-character stripping glues to a letter', () => {
    const r = scrubbed(`a\u200b${secrets.github} and b\u200b${secrets.awsKey}`, 'prose')
    assert.doesNotMatch(r.text, /ghp_|AKIA/)
    assert.equal(r.signals.secrets, 2)
    assert.equal(r.signals.hiddenChars, 2)
  })

  it('leaves look-alike words that contain a token prefix', () => {
    for (const text of [
      'task-queue-manager-implementation-details-here-long-name',
      'the highs_are fine and AKIAS are rare',
      'an ASIA region and a ghost_in_the_shell',
    ]) {
      assert.equal(redactSecrets(text).count, 0, text)
    }
  })

  it('redacts a token split by a line break after its prefix, or with an encoded prefix', () => {
    const rest = secrets.github.slice(4)
    for (const text of [
      `gh` + `p_\n${rest}`,
      `gh` + `p_ \r\n  ${rest}`,
      `gh` + `p%5F${rest}`,
      `gh` + `p%5f${rest}`,
      `sk%2Dant%2D${secrets.anthropic.slice(7)}`,
      `AK` + `IA\n${secrets.awsKey.slice(4)}`,
      `https://x.example/?t=gh` + `p%5F${rest}&u=1`,
    ]) {
      const r = redactSecrets(text)
      assert.match(r.text, /REDACTED-/, text)
      assert.doesNotMatch(r.text, new RegExp(rest.slice(0, 12)), text)
    }
  })

  it('redacts a URL password that holds a slash or encoded characters, not a port and a path', () => {
    assert.equal(
      redactSecrets('https://deploy:ab/cd+ef@host.example/r.git').text,
      'https://REDACTED-url-credentials@host.example/r.git',
    )
    assert.equal(
      redactSecrets('https://deploy:p%40ss%2Fword@host.example/r.git').text,
      'https://REDACTED-url-credentials@host.example/r.git',
    )
    assert.equal(redactSecrets('https://u:123456@host.example/r').count, 1)
    for (const text of [
      'https://host.example:8080/path/tool@v2',
      'https://registry.example/@scope/pkg',
      'git+https://github.com/org/repo@v1.2.3',
    ]) {
      assert.equal(redactSecrets(text).count, 0, text)
    }
  })

  it('redacts a private key body whose BEGIN line is missing', () => {
    const body = rnd(B64, 64, 40) + '\n' + rnd(B64, 64, 41) + '\n' + rnd(B64, 20, 42)
    const r = redactSecrets(`before\n${body}\n-----END RSA PRIVATE KEY-----\nafter`)
    assert.equal(r.text, 'before\nREDACTED-private-key\nafter')
    assert.ok(!r.text.includes(body.slice(0, 20)))
    assert.equal(redactSecrets('-----END PRIVATE KEY-----').count, 0)
    assert.equal(redactSecrets('some words\n-----END PGP SIGNATURE-----').count, 0)
  })

  it('redacts a short quoted value for password, passwd and secret names only', () => {
    assert.equal(redactSecrets('password: "abcde"').text, 'password: "REDACTED-secret"')
    assert.equal(redactSecrets("{ 'db_passwd': 'x' }").text, "{ 'db_passwd': 'REDACTED-secret' }")
    assert.equal(redactSecrets('client_secret = "ab"').count, 1)
    for (const text of ['token: "abc"', 'passwordLabel: "Go"', 'auth = "no"', 'password: ""']) {
      assert.equal(redactSecrets(text).count, 0, text)
    }
  })

  it('does not match a bare 40-character string without an aws word (a known limit)', () => {
    assert.equal(redactSecrets(`value ${secrets.awsSecret}`).count, 0)
  })
})
