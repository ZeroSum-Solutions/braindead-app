// IM-3, IM-9: image header sniffing and deterministic 8-bit non-interlaced PNG codec on node:zlib.
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { MEDIA_LIMITS, type MediaContentType } from "@zs/contracts";

interface ImageInfo { readonly contentType: MediaContentType; readonly width: number; readonly height: number }
export interface RgbaImage { readonly width: number; readonly height: number; readonly rgba: Uint8Array }
interface DecodedPng extends RgbaImage { readonly colorType: number }
class UnsupportedImage extends Error {
  constructor(message: string) { super(message); this.name = "UnsupportedImage"; }
}

const PNG_SIG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u32be = (b: Uint8Array, i: number) =>
  b[i]! * 2 ** 24 + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32le = (b: Uint8Array, i: number) =>
  b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! * 2 ** 24);
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
const isPng = (b: Uint8Array) => b.length >= PNG_SIG.length && PNG_SIG.every((v, i) => b[i] === v);
const isWebp = (b: Uint8Array) => b.length >= 30 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP";

function walkPngChunks(bytes: Uint8Array, onChunk: (type: string, body: Uint8Array) => void): boolean {
  if (!isPng(bytes)) return false;
  for (let i = 8; i + 12 <= bytes.length; ) {
    const length = u32be(bytes, i), type = ascii(bytes, i + 4, 4);
    if (i + 12 + length > bytes.length) return false;
    onChunk(type, bytes.subarray(i + 8, i + 8 + length));
    if (type === "IEND") return true;
    i += 12 + length;
  }
  return false;
}

export function readImageInfo(bytes: Uint8Array): ImageInfo | null {
  if (isPng(bytes)) {
    return bytes.length >= 24 && ascii(bytes, 12, 4) === "IHDR"
      ? { contentType: "image/png", width: u32be(bytes, 16), height: u32be(bytes, 20) } : null;
  }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let i = 2; i + 4 <= bytes.length; ) {
      if (bytes[i] !== 0xff) return null;
      const m = bytes[i + 1]!;
      if (m === 0xff) { i += 1; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return i + 9 <= bytes.length
          ? { contentType: "image/jpeg", height: u16be(bytes, i + 5), width: u16be(bytes, i + 7) } : null;
      }
      const length = u16be(bytes, i + 2);
      if (length < 2) return null;
      i += 2 + length;
    }
    return null;
  }
  if (isWebp(bytes)) {
    const kind = ascii(bytes, 12, 4);
    if (kind === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a)
      return { contentType: "image/webp", width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
    if (kind === "VP8L" && bytes[20] === 0x2f) {
      const bits = u32le(bytes, 21);
      return { contentType: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (kind === "VP8X")
      return { contentType: "image/webp", width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
  }
  return null;
}

export const sizeAllowed = (w: number, h: number): boolean =>
  Number.isInteger(w) && Number.isInteger(h) && w >= 1 && h >= 1
  && w <= MEDIA_LIMITS.maxSide && h <= MEDIA_LIMITS.maxSide && w * h <= MEDIA_LIMITS.maxPixels;

export function pngIsComplete(bytes: Uint8Array): boolean {
  let sawData = false;
  return walkPngChunks(bytes, (type, body) => { if (type === "IDAT" && body.length > 0) sawData = true; })
    && sawData;
}

export const imageIsComplete = (bytes: Uint8Array, contentType: string): boolean =>
  contentType === "image/png" ? pngIsComplete(bytes)
    : contentType === "image/webp" && isWebp(bytes) && u32le(bytes, 4) + 8 === bytes.length;

const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 4: 2, 6: 4 };

export function decodePng(bytes: Uint8Array): DecodedPng {
  if (!isPng(bytes)) throw new UnsupportedImage("Not a PNG");
  let width = 0, height = 0, colorType = -1;
  let key: number[] | null = null;
  const data: Uint8Array[] = [];
  const complete = walkPngChunks(bytes, (type, body) => {
    if (type === "IHDR") {
      if (body.length !== 13) throw new UnsupportedImage("Bad PNG header");
      width = u32be(body, 0); height = u32be(body, 4); colorType = body[9]!;
      if (body[8] !== 8) throw new UnsupportedImage("Only 8-bit PNG is supported");
      if (!(colorType in CHANNELS)) throw new UnsupportedImage("Unsupported PNG colour type");
      if (body[10] || body[11] || body[12]) throw new UnsupportedImage("Interlaced PNG is not supported");
    } else if (type === "tRNS") {
      if (colorType === 0 && body.length >= 2) key = [body[1]!];
      else if (colorType === 2 && body.length >= 6) key = [body[1]!, body[3]!, body[5]!];
    } else if (type === "IDAT") data.push(body);
  });
  if (!complete || colorType < 0 || !sizeAllowed(width, height)) throw new UnsupportedImage("Unreadable PNG");
  const channels = CHANNELS[colorType]!, stride = width * channels, expected = height * (stride + 1);
  let raw: Uint8Array;
  try { raw = inflateSync(Buffer.concat(data), { maxOutputLength: expected }); }
  catch { throw new UnsupportedImage("Unreadable PNG data"); }
  if (raw.length !== expected) throw new UnsupportedImage("Unreadable PNG data");

  const scan = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!, src = y * (stride + 1) + 1, dst = y * stride;
    if (filter > 4) throw new UnsupportedImage("Bad PNG filter");
    for (let x = 0; x < stride; x += 1) {
      const l = x >= channels ? scan[dst + x - channels]! : 0;
      const u = y > 0 ? scan[dst - stride + x]! : 0;
      const ul = y > 0 && x >= channels ? scan[dst - stride + x - channels]! : 0;
      scan[dst + x] = (raw[src + x]! + [0, l, u, (l + u) >> 1, paeth(l, u, ul)][filter]!) & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p += 1) {
    const s = p * channels, d = p * 4;
    if (colorType === 0 || colorType === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = scan[s]!;
      rgba[d + 3] = colorType === 4 ? scan[s + 1]! : key && scan[s] === key[0] ? 0 : 255;
    } else {
      rgba[d] = scan[s]!; rgba[d + 1] = scan[s + 1]!; rgba[d + 2] = scan[s + 2]!;
      const hit = key && scan[s] === key[0] && scan[s + 1] === key[1] && scan[s + 2] === key[2];
      rgba[d + 3] = colorType === 6 ? scan[s + 3]! : hit ? 0 : 255;
    }
  }
  return { width, height, rgba, colorType };
}

export function resampleNearest(src: RgbaImage, width: number, height: number, opaque = false): RgbaImage {
  if (src.width === width && src.height === height && !opaque) return src;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const sy = Math.min(src.height - 1, Math.floor((y * src.height) / height));
    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(src.width - 1, Math.floor((x * src.width) / width));
      const from = (sy * src.width + sx) * 4, to = (y * width + x) * 4;
      rgba.set(src.rgba.subarray(from, from + 4), to);
      if (opaque) rgba[to + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function chunk(type: string, body: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "ascii");
  out.set(body, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

function encode(w: number, h: number, colorType: 0 | 6, channels: 1 | 4, pixels: Uint8Array): Uint8Array {
  if (!sizeAllowed(w, h) || pixels.length !== w * h * channels) throw new UnsupportedImage("Bad image size");
  const stride = w * channels, raw = Buffer.alloc(h * (stride + 1));
  for (let y = 0; y < h; y += 1) raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = colorType;
  const parts = [PNG_SIG, chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 6 })), chunk("IEND", new Uint8Array(0))];
  return new Uint8Array(Buffer.concat(parts));
}

export const encodeRgbaPng = (image: RgbaImage) => encode(image.width, image.height, 6, 4, image.rgba);
export const encodeGrayPng = (w: number, h: number, gray: Uint8Array) => encode(w, h, 0, 1, gray);
