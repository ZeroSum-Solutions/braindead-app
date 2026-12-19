// IM-9: deterministic product pixel lock from source, matte, and optional background.
import type { ImagePreset } from "@zs/contracts";
import { decodePng, type RgbaImage } from "./png.js";

const MATTE_MIN_COVERAGE = 0.02;
const MATTE_MAX_COVERAGE = 0.98;
export const MATTE_PRESETS: ReadonlySet<ImagePreset> = new Set(["background_remove", "studio_background_swap"]);

export function checkMatte(
  matteBytes: Uint8Array, source: RgbaImage,
): { readonly ok: true; readonly alpha: Uint8Array } | { readonly ok: false } {
  let decoded;
  try { decoded = decodePng(matteBytes); } catch { return { ok: false }; }
  if (decoded.colorType !== 0 || decoded.width !== source.width || decoded.height !== source.height)
    return { ok: false };
  const pixels = source.width * source.height;
  const alpha = new Uint8Array(pixels);
  let covered = 0;
  for (let p = 0; p < pixels; p += 1) {
    alpha[p] = decoded.rgba[p * 4]!;
    if (alpha[p]! > 0) covered += 1;
  }
  const coverage = covered / pixels;
  return coverage >= MATTE_MIN_COVERAGE && coverage <= MATTE_MAX_COVERAGE ? { ok: true, alpha } : { ok: false };
}

export function effectiveAlpha(source: RgbaImage, matte: Uint8Array): Uint8Array {
  const out = new Uint8Array(matte.length);
  for (let p = 0; p < matte.length; p += 1)
    out[p] = Math.floor((matte[p]! * source.rgba[p * 4 + 3]! + 127) / 255);
  return out;
}

export function composite(source: RgbaImage, matte: Uint8Array, background: RgbaImage | null): RgbaImage {
  const alpha = effectiveAlpha(source, matte);
  const out = new Uint8Array(source.rgba.length);
  for (let p = 0; p < alpha.length; p += 1) {
    const a = alpha[p]!, o = p * 4;
    if (background === null) {
      if (a === 0) continue;
      out.set(source.rgba.subarray(o, o + 3), o);
      out[o + 3] = a;
    } else {
      for (let c = 0; c < 3; c += 1)
        out[o + c] = Math.floor((source.rgba[o + c]! * a + background.rgba[o + c]! * (255 - a) + 127) / 255);
      out[o + 3] = 255;
    }
  }
  return { width: source.width, height: source.height, rgba: out };
}

export function checkProductPixels(
  expected: RgbaImage, alpha: Uint8Array, output: RgbaImage,
): { readonly ok: true } | { readonly ok: false; readonly reason: "size_changed" | "product_pixels_changed" } {
  if (output.width !== expected.width || output.height !== expected.height)
    return { ok: false, reason: "size_changed" };
  for (let p = 0; p < alpha.length; p += 1) {
    if (alpha[p] === 0) continue;
    const o = p * 4;
    for (let c = 0; c < 4; c += 1)
      if (output.rgba[o + c] !== expected.rgba[o + c]) return { ok: false, reason: "product_pixels_changed" };
  }
  return { ok: true };
}
