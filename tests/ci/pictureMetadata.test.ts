// What a picture may carry (scripts/picture-metadata.mjs): the parts that make the picture pass, anything that could
// say who, where or with what is named by kind, and every picture the repository tracks is clean.

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const ROOT = join(import.meta.dirname, '..', '..', '..')

/** A JPEG segment: the marker, its length and its data. */
const segment = (marker: number, data: string | Buffer = ''): Buffer => {
  const body = Buffer.from(data)
  const head = Buffer.from([0xff, marker, 0, 0])
  head.writeUInt16BE(body.length + 2, 2)
  return Buffer.concat([head, body])
}
const SOI = Buffer.from([0xff, 0xd8])
const EOI = Buffer.from([0xff, 0xd9])
// image data holding a stuffed FF and a restart marker, neither of which ends the scan
const SCAN = Buffer.concat([segment(0xda, 'xx'), Buffer.from([1, 0xff, 0, 2, 0xff, 0xd3, 3])])
const JFIF = segment(0xe0, 'JFIF\0\x01\x02\0\0\x48\0\x48\0\0')
const jpeg = (...extra: Buffer[]): Buffer =>
  Buffer.concat([SOI, JFIF, ...extra, segment(0xdb, 'q'), segment(0xc0, 'f'), SCAN, EOI])

/** A PNG chunk; the checksum is not read. */
const chunk = (type: string, data = ''): Buffer => {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, Buffer.from(data, 'latin1'), Buffer.alloc(4)])
}
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const png = (...extra: Buffer[]): Buffer =>
  Buffer.concat([SIGNATURE, chunk('IHDR', 'h'), ...extra, chunk('IDAT', 'd'), chunk('IEND')])

describe('the metadata a picture carries', () => {
  let metadata: (bytes: Buffer) => string[] | null
  before(async () => {
    const script = pathToFileURL(join(ROOT, 'scripts', 'picture-metadata.mjs')).href
    ;({ pictureMetadata: metadata } = (await import(script)) as {
      pictureMetadata: typeof metadata
    })
  })

  it('passes a plain JPEG and PNG, with a colour profile and an Adobe marker', () => {
    assert.deepEqual(metadata(jpeg()), [])
    assert.deepEqual(metadata(jpeg(segment(0xe2, 'ICC_PROFILE\0x'), segment(0xee, 'Adobe'))), [])
    assert.deepEqual(metadata(png(chunk('iCCP', 'p'), chunk('pHYs', 'r'))), [])
  })

  it('names each kind of metadata in a JPEG, also between two scans, and never what it holds', () => {
    const cases: [Buffer, string][] = [
      [segment(0xe1, 'Exif\0\0zz'), 'Exif'],
      [segment(0xe1, 'http://ns.adobe.com/xap/1.0/\0zz'), 'XMP'],
      [segment(0xed, 'Photoshop 3.0\0zz'), 'IPTC'],
      [segment(0xfe, 'zz'), 'a comment'],
      [segment(0xe2, 'MPF\0zz'), 'an APP2 segment'],
      [segment(0xe0, 'JFXX\0zz'), 'an APP0 segment'],
      [segment(0xe0, 'JFIF\0\x01\x02\0\0\x48\0\x48\x01\x01zzz'), 'a thumbnail'],
      [segment(0xf7, 'zz'), 'an unknown segment'],
    ]
    for (const [part, kind] of cases) assert.deepEqual(metadata(jpeg(part)), [kind], kind)
    const between = Buffer.concat([SOI, SCAN, segment(0xfe, 'zz'), SCAN, EOI])
    assert.deepEqual(metadata(between), ['a comment'])
  })

  it('names each kind of metadata in a PNG', () => {
    for (const [type, kind] of [
      ['tEXt', 'a text chunk'],
      ['zTXt', 'a text chunk'],
      ['iTXt', 'a text chunk'],
      ['eXIf', 'Exif'],
      ['tIME', 'a chunk that is not part of the picture'],
    ] as const)
      assert.deepEqual(metadata(png(chunk(type, 'zz'))), [kind], type)
  })

  it('refuses bytes after the end and a picture it cannot read to its end', () => {
    for (const whole of [jpeg(), png()]) {
      assert.deepEqual(metadata(Buffer.concat([whole, Buffer.from('zz')])), [
        'data after the end of the picture',
      ])
      assert.deepEqual(metadata(whole.subarray(0, whole.length - 2)), [
        'a structure that cannot be read to its end',
      ])
    }
  })

  it('leaves any other file to the needle search', () => {
    assert.equal(metadata(Buffer.from('text')), null)
    assert.equal(metadata(Buffer.alloc(0)), null)
  })

  it('finds every picture of the repository clean', () => {
    for (const folder of [join('docs', 'images'), join('src', 'menubar-tiles')]) {
      const pictures = readdirSync(join(ROOT, folder)).filter((name) => /\.(jpg|png)$/.test(name))
      assert.ok(pictures.length > 0, folder)
      for (const name of pictures)
        assert.deepEqual(metadata(readFileSync(join(ROOT, folder, name))), [], name)
    }
  })
})
