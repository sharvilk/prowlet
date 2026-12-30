// What a JPEG or PNG file carries besides its picture: the camera, the place, the editor, the person or a note, none
// of which a needle search can see in a binary file. `leak-scan.mjs` runs this on every tracked file and refuses any
// such part. It names the kind of part and never reads out what the part holds.
//
//   bytes ─► JPEG or PNG? ─no─► null
//              │ yes
//              ▼ walk the segments (JPEG) or chunks (PNG) to the end of the picture
//            the kinds found that are not part of a picture; [] for a clean one
//
// Both are allow lists, so a kind of metadata nobody has named here is refused too. It does not look inside the
// compressed image data or an ICC colour profile, and it knows no other picture format: `leak-scan.mjs` refuses those.

import { Buffer } from 'node:buffer'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** The chunks that say how the picture looks. */
const PNG_PICTURE_CHUNKS = new Set([
  'IHDR',
  'PLTE',
  'IDAT',
  'IEND',
  'tRNS',
  'sRGB',
  'gAMA',
  'cHRM',
  'iCCP',
  'sBIT',
  'bKGD',
  'pHYs',
])
const PNG_METADATA = {
  tEXt: 'a text chunk',
  zTXt: 'a text chunk',
  iTXt: 'a text chunk',
  eXIf: 'Exif',
}

/** How to take such a part out. Saving the picture again on a Mac puts one in. */
export const PICTURE_ADVICE =
  'take it out of a JPEG with `jpegtran -copy none in.jpg > out.jpg`, out of a PNG with `optipng -strip all in.png` (Homebrew: jpeg-turbo, optipng); saving the picture again on a Mac adds metadata'

const startsWith = (bytes, text) => bytes.subarray(0, text.length).toString('latin1') === text

function pngKinds(bytes) {
  const kinds = []
  let at = PNG_SIGNATURE.length
  while (at + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(at)
    const type = bytes.toString('latin1', at + 4, at + 8)
    if (at + 12 + size > bytes.length) break
    if (!PNG_PICTURE_CHUNKS.has(type))
      kinds.push(PNG_METADATA[type] ?? 'a chunk that is not part of the picture')
    at += 12 + size
    if (type === 'IEND') {
      if (at !== bytes.length) kinds.push('data after the end of the picture')
      return kinds
    }
  }
  return [...kinds, 'a structure that cannot be read to its end']
}

/** An APPn segment: the three that say how to show the picture pass, every other one is metadata. */
function applicationKind(marker, data) {
  if (marker === 0xe0 && startsWith(data, 'JFIF\0'))
    // bytes 12 and 13 are the size of a small second picture, which may show what was cropped away
    return data[12] === 0 && data[13] === 0 ? null : 'a thumbnail'
  if (marker === 0xe2 && startsWith(data, 'ICC_PROFILE\0')) return null
  if (marker === 0xee && startsWith(data, 'Adobe')) return null
  if (marker === 0xe1 && startsWith(data, 'Exif\0')) return 'Exif'
  if (marker === 0xe1 && startsWith(data, 'http://ns.adobe.com/x')) return 'XMP'
  if (marker === 0xed) return 'IPTC'
  return `an APP${marker - 0xe0} segment`
}

function segmentKind(marker, data) {
  if (marker === 0xfe) return 'a comment'
  if (marker >= 0xe0 && marker <= 0xef) return applicationKind(marker, data)
  // the frame, table and scan segments the picture is made of
  if (marker >= 0xc0 && marker <= 0xdf && !(marker >= 0xd0 && marker <= 0xd9)) return null
  return 'an unknown segment'
}

const isRestart = (marker) => marker >= 0xd0 && marker <= 0xd7

/** Where the next marker after a scan's image data starts: an FF that is not stuffed (00) and not a restart. */
function endOfScan(bytes, from) {
  let at = from
  while (at + 1 < bytes.length) {
    if (bytes[at] === 0xff && bytes[at + 1] !== 0 && !isRestart(bytes[at + 1])) return at
    at += 1
  }
  return bytes.length
}

function jpegKinds(bytes) {
  const kinds = []
  let at = 2
  while (at + 1 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]
    if (marker === 0xff) {
      at += 1
      continue
    }
    if (marker === 0xd9) {
      if (at + 2 !== bytes.length) kinds.push('data after the end of the picture')
      return kinds
    }
    if (at + 4 > bytes.length) break
    const size = bytes.readUInt16BE(at + 2)
    if (size < 2 || at + 2 + size > bytes.length) break
    const kind = segmentKind(marker, bytes.subarray(at + 4, at + 2 + size))
    if (kind !== null) kinds.push(kind)
    at += 2 + size
    if (marker === 0xda) at = endOfScan(bytes, at)
  }
  return [...kinds, 'a structure that cannot be read to its end']
}

/**
 * The kinds of part in a JPEG or PNG that are not the picture, each once; [] for a clean one, null for any other file.
 *
 * @param {Buffer} bytes
 * @returns {string[] | null}
 */
export function pictureMetadata(bytes) {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return [...new Set(pngKinds(bytes))]
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return [...new Set(jpegKinds(bytes))]
  return null
}
