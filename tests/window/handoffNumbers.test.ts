// The window's design mockups carry sample figures: exact costs, token counts, commit ids and pull request numbers.
// None of them may appear in this repository as a fixture or an expectation, so a test never passes only because it
// copies a picture. The values are kept here as SHA-256 hashes (the lower-case text of each), so this file cannot be
// read as the list it guards. What is looked for in every file of src/, tests/, scripts/, the markdown at the root, and .github/, .githooks/, bin/,
// NOTICE and the other root files:
//
//   a commit id of 7 to 40 hex digits (the first seven digits too), a dollar amount, a number written with thousands
//   separators, and a number of exactly five digits.
//
// Ordinary numbers (1, 10, round amounts, ports, a limit of 5,000) are not in the list and stay allowed. A new fixture
// that trips this guard takes another invented value; the guard is not widened.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { extraScanFiles } from './scanPaths.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const FOLDERS = ['src', 'tests', 'scripts']
const TEXT = new Set([
  '.ts',
  '.js',
  '.mjs',
  '.json',
  '.html',
  '.css',
  '.svg',
  '.md',
  '.txt',
  '.toml',
  '.yml',
])

const DENIED = new Set([
  '03d832948fa84f883e1a1140a4c8eb146bbfa39778b21c50718fbaf0892332e6',
  '0643335fff27e209477bba0a2216b8d8ab2b62f6958688eae5cf5cfc8ce91a29',
  '1d2370367b8a801e9042560dd2e5f509a8bde1c1b5ccef751df7d2dbacb97f1d',
  '20cd975638e4bede9e25c14c4931ffc8e5a477fa2fb981724fd1d017f136e464',
  '229e9c596219f64ac1baeb2303f41a8810a0830844c2ee931a1af38e2ad91ca8',
  '27f567aa5d626a0b6b363418e4de63c81cbe1ef1f0951026850ae318b41d0860',
  '2812e262d9a8f7c4bdb8bcf9b0f08674aa73eaf30cb0e99944d4d009a09aa06d',
  '2bef920a08adae5108bbebc7c72a9bb0afe9c901669d628b6c8d9c7430c47eb2',
  '3014fc1411e5872bb7748c523bb5f34d93817f0f46d591dfc7d3c288e0b5e343',
  '30d4af904ab0e2955a35a21111d2f84ff5e2dc0b4a1a7ce340f1197fdfa1dac5',
  '30d59c517c762bc3526f433cc16eb032ef46a937342ee6d1230e85ee210ae350',
  '314695edcb2f88eb52c972bd4194389ec6eefa926a0ea1619e700dc864526b44',
  '31bf6abb89567cba122d7f413fbe606a328035f03a5fc903b2ebbf6a21f05c70',
  '3377605cf2a59422c28680a5a33c5408d534f12cc54c898d0526f4e8d52c536a',
  '353a453590ddbebe89c88695bd7ae2edbb08f9817b5c9d8e6ce18024c6f79d26',
  '361b54cd61652d22b71155d094218cea3854b0309a07e472d551843f5f775383',
  '362569545f68e960c7d668de00316e69b5b11449be5c78c197c930736a708045',
  '3ca9c9535c0723101b6953ee250e348fe80e7f78aadda3dfa28e814fcda1e733',
  '3d921faf5212fe4932bee7ed7d73db8e1a178f3d6608205e5036d78601956e13',
  '3e9d3abaf5eed2eb6b181cc5f6687b671cae64a348c6d779a63937ed60598fcf',
  '4356a7de5d5a2530a155f104f925b58ca91439afba561cd91ceef389777e5cd3',
  '451da7cb747b870a47faf2d0fee440a045b5f06ba9da423eae3ac7b41d0918c7',
  '4588f84f799fdeb19c611e676b486fb791e72d874efb59b988e9f67972d7f565',
  '45c45814fb331da514aabdf461c631fff5af6e5549303669a2712a6b2cdd285e',
  '473710bfbf799ae46fc6766986094b478255b2cc5c677a143f95abcd6aab1dc4',
  '48681c8085399c04dd35f020d393aeca143a149cb5a314d382cfcc136bfaa7f5',
  '4c24ba5ead1352b124496a107a5f042fab015cb690a3034acc724850622aa405',
  '507804399f2bad3687670c249f26b2635aa751e4a1283942161f3f98015157fc',
  '5299ca5d728189d5f8d4ca0db1a35bb6fe9059280d0528c0c2c8a26c8e1bc8e7',
  '5591853d1564dd22e67438d40611603d4fe1dc8da2f10c1454f1fbeef480a1f0',
  '59bae39a6da11cf9d9b7440771ab247769f3a09d0fa4a0b638aa672bfb8edddf',
  '6037d821ce1cbafc78d1381e86f016d11a1b270b38511882ed86994ce55fd146',
  '616e6c753d5289e368fc110bc449bbd6d406abe3010734497a91659dc575c957',
  '6380b4584433849d54c967752bcb5dba333d39ba5d6b8c93dd18d29db0f38a86',
  '655030baa4ef2f74fe41ad1ff2db5db93946e0d688a4faa38ab3fd5a763f745b',
  '659c23bdd451e2ae5a4991ccde938131894e481a3c690508f546e738c4922ece',
  '6aeca932c5780ea594f53dc476e6424f256b133789c05a90d9739c7c77830445',
  '6ef475bb97b5b4d3a5080588b91e37354fe97d3300da1de8526a4cfaa54215aa',
  '70e27de48faa5ce63356579cdcc35e53b34589b8ec9c835d578e89cf89cf44e4',
  '73cf79f08b176a1697456577f16042646766a122d2841e37c6300e5188af5600',
  '75766c20b81b3b1bac40b93f0ed448420706d3c2dbd8c94dece7679c910564cd',
  '76ce44d8bb560bd1006ebf0889b690d7fb534291c4b76e6c82a2731f88ce6f00',
  '789b2ee027fc605620a623c85fd0708173fc5779b1a23455b2411e4996abb98d',
  '78f2ed92fe73103d8916ddc66eafcae27366f95bd1b0cbd5babcfad4c74f43d3',
  '797f719ee4eb114b469266846136ae09a7c071cba22f3553fd92ce5cf8632ce6',
  '7c4aadf546d64179bbc05c863c0517dac492556707508d9a97772195ef12c778',
  '81eb2e10a71631d58d18451bbb89b5b945fde89551e96874641898a90dcbb861',
  '85f7ff458ab61d3ba506b8b05b01d1f7252ff330dbfe2cc205dbffffc3557d54',
  '862e882a7d289e160caeb0e545f562e61f1b85562f090972c9e036c0d9d5639f',
  '8cf1849cae72f1c7f41eabc86415069fb64940b3245466b3fa1f45d5fdd06bf1',
  '8e78ea87cc96eee6a0c44109e74901de66b35742d0d944f44366c17c52152b59',
  '8f7fda1fe8b6f435f0c01768fa0b527aff111318aeab82e2fe67703726160f4b',
  '8ff5d54452a88fdcd5d0f6f185b91ff203fb308084a33c7a3bf4a91b1176c781',
  '928d7cd29898961ebe6e937a90415b77a3c5cc00b354adcda7578a1ffc56e507',
  '956e96320245b2a4925807602506e6af60c18127cde8e6325e1cc8cb644405fe',
  '9aa1f106d2de956fec01359d9f2b42fa06fccc85131d1a48ed1fa862bcfd6846',
  '9c0ba4a7718711ee29835e82f3db283ec09a3c008252a8c308b1ceeedd7c265a',
  'a5407b4e18534bb6e9056fb6c1b9f87f30f471ed1c582044ad22fc5bb8b96a3b',
  'a5fd36412e1aaa6f54de521ac788514770b7d4f6218307047ee5fc0ed8da02a0',
  'b1c65c0c75abadef70792492337f9de77625a8b558fc7fbc6eb899ae94cf59a3',
  'b38da8abf41cc901efbb3948df7647e1103c762fd5b9c4e82dc2971e1b59a830',
  'b49f98a98d1b0fb886a0b06e521d1fbbe5c849304619225c5c26a46644b01b6b',
  'b70e042b67c4e57a617a60b722cbc5c7478c14a731db18925db94202410c398a',
  'c100f100ee204250a58331d506960e294ad062ef6e168f08324abdef63c95583',
  'c305b96608f980df96efff9edd2d17022663444078ab33eb689c45f5a949105d',
  'c5774efbf5523cd3de7ad97df7809549070d0e553f8bea27cec272da1814194a',
  'ca7304b86cd66c3b8bedf919a6fee792f44a25c9dc40594eb2b3ec1f538f607d',
  'd343529d3904685f77928f23ad6cfb0eab37c7f020d7109b6b850a79a7231794',
  'd5290cbac3cd4ff5675d28d98bde146f93644c71bc37940aa243afcc40bc0b05',
  'd92c36dec05a72f40a1edb8145598ce783911d55d07d132d0ded44b32ebda0ea',
  'dabd0afe1a8f6401774a7a46a73adde0162a5bfccf59b0ca24a2bd4dd955d0c3',
  'e1dbc5b5d5182213f37b9361f8874068bfd35e84fa4a3ff7a52bea357251f815',
  'e28e99dd7315d96193f233bab786f2181528a432f83ccedbfe3aedddd18d0272',
  'e41b2930ca1d24c3db75923969cfc14916e38425c0a39dba6ff6196c6b7e4314',
  'ee23155c102a56de114c615bc0ec0a165a506e4496100fdf55292ac22916c961',
  'ee5f6187214ef3e410453f14160acee0316c2ee152cf003c0f043aaf6637cfa2',
  'eec1550fd1793c6bbb0361714df57939204870e96e7d5bff99844de0d4bac83e',
  'f44d0fa07775182889cb2efba5a126dcf266cc575d3b9cd8485fe018c2e78377',
  'f4a13aa1f44b1fe270e02895a0ae52bb83f726db86be6ae4d5fb070fdf7e5a58',
  'f66c695f76f7258e91d235007b535e1944d23ff29cf3df1b360183852f8cf9ae',
  'f71292d3eb7e240836b9e402349c2b237131707a7192fb63bcc02bbe2b1a4d23',
  'f8c8e155fd094918ccd004726e2829afc79aa4b348ed21e39b0a2af36e0832a0',
  'fdc0095679d7d46e66cfae4acdc07eed0717dd2f98e6b2578df6d36332fda254',
  'ff130d303b234ff7d18bcc64c82aaa0bf5ad16aa07e76253be1e4dea12b4cf04',
])

const hash = (text: string): string => createHash('sha256').update(text.toLowerCase()).digest('hex')

/** The sample-looking values in a text: each candidate that the list holds. */
export function sampleValues(text: string, denied: ReadonlySet<string> = DENIED): string[] {
  const found: string[] = []
  const candidates = [
    ...(text.match(/\$\d[\d,]*(?:\.\d+)?/g) ?? []),
    ...(text.match(/(?<![\w.,])\d{1,3}(?:,\d{3})+(?![\w]|,\d)/g) ?? []),
    ...(text.match(/(?<![\w.,/-])\d{5}(?![\w])/g) ?? []),
  ]
  for (const hex of text.match(/(?<![\w-])[0-9a-f]{7,40}(?![\w-])/gi) ?? []) {
    candidates.push(hex, hex.slice(0, 7))
  }
  for (const candidate of candidates) if (denied.has(hash(candidate))) found.push(candidate)
  return found
}

function files(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...files(path))
    else if (TEXT.has(entry.name.slice(entry.name.lastIndexOf('.')))) out.push(path)
  }
  return out
}

describe('the design handoff sample figures stay out of the repository', () => {
  it('finds none in source, tests, scripts, the markdown at the root, CI, bin or the root config files', () => {
    const all = [
      ...FOLDERS.flatMap((folder) => files(join(ROOT, folder))),
      ...readdirSync(ROOT)
        .filter((name) => name.endsWith('.md'))
        .map((name) => join(ROOT, name)),
      ...extraScanFiles(ROOT),
    ]
    assert.ok(all.length > 100, 'the scan found too few files to mean anything')
    const names = extraScanFiles(ROOT).map((file) => file.slice(ROOT.length + 1))
    for (const must of ['NOTICE', 'package.json', 'bin/prowlet.mjs', '.nvmrc'])
      assert.ok(names.includes(must), `${must} is scanned`)
    assert.ok(
      names.some((name) => name.startsWith('.github/')),
      'CI files are scanned',
    )
    const hits = all.flatMap((file) =>
      sampleValues(readFileSync(file, 'utf8')).map(() => file.slice(ROOT.length + 1)),
    )
    assert.deepEqual([...new Set(hits)], [], 'a design sample figure is in these files')
  })

  it('catches each kind of value (shown with invented ones), and lets ordinary numbers through', () => {
    const invented = new Set(['$7.77', '13,579', '24680', 'a1b2c3d', '9f8e7d6c5b4a'].map(hash))
    const found = sampleValues(
      'cost $7.77 tokens 13,579 pull 24680 head a1b2c3d4e5f6 and 9f8e7d6c5b4a',
      invented,
    )
    assert.deepEqual(found.sort(), ['$7.77', '13,579', '24680', 'a1b2c3d', '9f8e7d6c5b4a'].sort())
    assert.deepEqual(
      sampleValues('1 10 5,000 $4.00 $1.50 port 47615 abc1234 12,345 $0.07 12345', invented),
      [],
    )
    assert.ok(DENIED.size > 50, 'the real list is loaded')
  })
})
