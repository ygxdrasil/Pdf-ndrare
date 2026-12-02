// Swap a picture on the page: clear the marked box, then draw the new picture into it.
// No AI involved. Runs the same in the browser and in Node.

import type { Raster, Box } from './raster';
import { cloneRaster, clampBox, padBox } from './raster';
import { inpaint } from './erase';
import { makeMask, dilate } from './raster';
import { codeBoxes } from './codes';
import type { FontLib } from './fonts';

export type PictureFit = 'cover' | 'contain';

export interface PictureResult {
  raster: Raster;
  /** where the new picture was drawn (picture pixels) */
  box: Box;
  /** the new picture was blown up a lot: it will look soft */
  soft: boolean;
}

/** Scale `img` (RGBA, may be transparent) into a w x h canvas: 'cover' fills it (cropping the edges), 'contain' fits it whole, centred. */
async function fitted(lib: FontLib, img: Raster, w: number, h: number, fit: PictureFit): Promise<{ raster: Raster; dx: number; dy: number; dw: number; dh: number }> {
  const sc = fit === 'cover' ? Math.max(w / img.w, h / img.h) : Math.min(w / img.w, h / img.h);
  const dw = Math.max(1, Math.round(img.w * sc)), dh = Math.max(1, Math.round(img.h * sc));
  const dx = Math.round((w - dw) / 2), dy = Math.round((h - dh) / 2);
  // shrink in halving steps so a big photo stays sharp in a small box
  let cur: any = lib.platform.createCanvas(img.w, img.h);
  const g0 = cur.getContext('2d');
  const id = g0.createImageData(img.w, img.h); id.data.set(img.data); g0.putImageData(id, 0, 0);
  let cw = img.w, ch = img.h;
  while (cw / 2 >= dw && ch / 2 >= dh && cw > 2 && ch > 2) {
    const nw = Math.max(1, Math.round(cw / 2)), nh = Math.max(1, Math.round(ch / 2));
    const next: any = lib.platform.createCanvas(nw, nh), g = next.getContext('2d');
    (g as any).imageSmoothingQuality = 'high';
    g.drawImage(cur, 0, 0, nw, nh);
    cur = next; cw = nw; ch = nh;
  }
  const out: any = lib.platform.createCanvas(w, h), go = out.getContext('2d');
  (go as any).imageSmoothingQuality = 'high';
  go.drawImage(cur, dx, dy, dw, dh);
  const d = go.getImageData(0, 0, w, h);
  return { raster: { w, h, data: new Uint8ClampedArray(d.data) }, dx, dy, dw, dh };
}

/**
 * Remove the old content inside a box but keep the surface it sits on. The surface colours are read just
 * OUTSIDE the box, side by side: a colour is surface when it lines at least two sides (the white page, a yellow
 * label the box sits on), not when only one side touches it (the edge of the old picture itself, when the marking
 * was drawn a little inside it). Every pixel inside unlike the surface is old content; old content that reaches a
 * little past the marking goes too (no sliver of the old picture stays). Filled with the nearest surface colour in
 * each direction, then smoothed.
 */
function eraseContent(out: Raster, page: Raster, b: Box, outsideOnly = false) {
  const W = b.x1 - b.x0, H = b.y1 - b.y0;
  type Acc = { n: number; s: [number, number, number]; sides: Set<number> };
  const counts = new Map<number, Acc>();
  const perSide = [0, 0, 0, 0];
  const add = (x: number, y: number, side: number) => {
    if (x < 0 || y < 0 || x >= page.w || y >= page.h) return;
    const i = (y * page.w + x) * 4, r = page.data[i], g = page.data[i + 1], bl = page.data[i + 2];
    const k = ((r >> 4) << 8) | ((g >> 4) << 4) | (bl >> 4);
    let e = counts.get(k); if (!e) { e = { n: 0, s: [0, 0, 0], sides: new Set() }; counts.set(k, e); }
    e.n++; e.s[0] += r; e.s[1] += g; e.s[2] += bl; perSide[side]++;
    (e as any)['c' + side] = ((e as any)['c' + side] ?? 0) + 1;
  };
  for (let d = 3; d <= 6; d++) {
    for (let x = b.x0; x < b.x1; x++) { add(x, b.y0 - d, 0); add(x, b.y1 - 1 + d, 1); }
    for (let y = b.y0; y < b.y1; y++) { add(b.x0 - d, y, 2); add(b.x1 - 1 + d, y, 3); }
  }
  const surface: number[][] = [];
  for (const e of counts.values()) {
    let sides = 0;
    for (let k = 0; k < 4; k++) if (perSide[k] && ((e as any)['c' + k] ?? 0) >= perSide[k] * 0.2) sides++;
    // (at the page edge only some sides exist: then one side is enough)
    const present = perSide.filter((n) => n > 0).length;
    if (sides >= Math.min(2, present)) surface.push([e.s[0] / e.n, e.s[1] / e.n, e.s[2] / e.n]);
  }
  if (!surface.length) surface.push([255, 255, 255]);
  const isSurf = (x: number, y: number) => { const i = (y * page.w + x) * 4; return surface.some((c) => Math.abs(page.data[i] - c[0]) + Math.abs(page.data[i + 1] - c[1]) + Math.abs(page.data[i + 2] - c[2]) < 60); };
  // the old content inside, and what of it reaches a little past the marking
  const m = Math.max(6, Math.round(0.04 * Math.max(W, H)));
  const E = clampBox(padBox(b, m), page);
  const EW = E.x1 - E.x0, EH = E.y1 - E.y0;
  const mask = makeMask(E);
  const stack: number[] = [];
  for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) if (!isSurf(x, y)) { const k = (y - E.y0) * EW + (x - E.x0); mask.m[k] = 1; stack.push(k); }
  if (!stack.length) return;
  while (stack.length) {
    const k = stack.pop()!, x = E.x0 + (k % EW), y = E.y0 + ((k / EW) | 0);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const xx = x + dx, yy = y + dy;
      if (xx < E.x0 || yy < E.y0 || xx >= E.x1 || yy >= E.y1) continue;
      const kk = (yy - E.y0) * EW + (xx - E.x0);
      if (mask.m[kk] || isSurf(xx, yy)) continue;
      mask.m[kk] = 1; stack.push(kk);
    }
  }
  // (a solid new picture covers the inside anyway: then only what reaches past the marking needs filling)
  if (outsideOnly) for (let y = b.y0; y < b.y1; y++) mask.m.fill(0, (y - E.y0) * EW + (b.x0 - E.x0), (y - E.y0) * EW + (b.x1 - E.x0));
  const m2 = dilate(mask, 2); // and the soft edge around it
  const inB = (x: number, y: number) => x >= b.x0 && y >= b.y0 && x < b.x1 && y < b.y1;
  const free = (x: number, y: number) => (x < E.x0 || y < E.y0 || x >= E.x1 || y >= E.y1 || !m2.m[(y - E.y0) * EW + (x - E.x0)]) && !(outsideOnly && inB(x, y)); // (the old picture under the new one is no surface)
  const guess = (gx: number, gy: number): [number, number, number] => {
    let s0 = 0, s1 = 0, s2 = 0, wt = 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      let x = gx, y = gy, d = 0;
      while (x >= 0 && y >= 0 && x < page.w && y < page.h && !free(x, y)) { x += dx; y += dy; d++; }
      if (x < 0 || y < 0 || x >= page.w || y >= page.h) continue;
      const i = (y * page.w + x) * 4, w = 1 / (d + 1);
      s0 += page.data[i] * w; s1 += page.data[i + 1] * w; s2 += page.data[i + 2] * w; wt += w;
    }
    return wt ? [s0 / wt, s1 / wt, s2 / wt] : [255, 255, 255];
  };
  inpaint(out, m2, guess, undefined, undefined, 0.03, outsideOnly ? 0 : 120); // (no smoothing toward the old picture the new one will cover)
}

/**
 * `page` is the page picture as it is now. `box` is the marked area (picture pixels), `img` the new picture
 * (with its own transparency). Returns a new raster; `page` is not changed.
 */
export async function replacePicture(lib: FontLib, page: Raster, box: Box, img: Raster, fit: PictureFit = 'cover'): Promise<PictureResult> {
  // a few pixels wider than the marking: a hand-drawn box rarely sits exactly on the old picture's edge
  const b = clampBox(padBox(box, 2), page);
  const w = b.x1 - b.x0, h = b.y1 - b.y0;
  if (w < 4 || h < 4) throw new Error('Markeringen är för liten. Dra en ruta runt hela bilden som ska bytas.');
  if (img.w < 2 || img.h < 2) throw new Error('Den nya bilden är för liten.');
  const out = cloneRaster(page);
  const f = await fitted(lib, img, w, h, fit);
  // clear the old picture first, unless the new one covers the whole box with solid pixels (then there is nothing left of the old one)
  let solid = true;
  for (let i = 3; i < f.raster.data.length; i += 4) if (f.raster.data[i] < 255) { solid = false; break; }
  eraseContent(out, page, b, solid);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const si = (y * w + x) * 4, a = f.raster.data[si + 3];
    if (!a) continue;
    const di = ((b.y0 + y) * out.w + (b.x0 + x)) * 4;
    if (a === 255) { out.data[di] = f.raster.data[si]; out.data[di + 1] = f.raster.data[si + 1]; out.data[di + 2] = f.raster.data[si + 2]; out.data[di + 3] = 255; continue; }
    const k = a / 255;
    for (let c = 0; c < 3; c++) out.data[di + c] = f.raster.data[si + c] * k + out.data[di + c] * (1 - k);
    out.data[di + 3] = 255;
  }
  // barcodes and QR codes that are not wholly inside the marking stay exactly as they were (a marking that only touches one must not cut it)
  const inside = (k: Box) => k.x0 >= box.x0 - 3 && k.y0 >= box.y0 - 3 && k.x1 <= box.x1 + 3 && k.y1 <= box.y1 + 3;
  const near = (k: Box) => k.x0 < b.x1 && b.x0 < k.x1 && k.y0 < b.y1 && b.y0 < k.y1;
  for (const k of codeBoxes(page, { x0: 0, y0: 0, x1: page.w, y1: page.h })) { // (the whole page: a code the marking cuts in half is still found)
    if (inside(k) || !near(padBox(k, 2))) continue;
    const q = clampBox(padBox(k, 2), page);
    for (let y = q.y0; y < q.y1; y++) { const a = (y * page.w + q.x0) * 4, z = (y * page.w + q.x1) * 4; out.data.set(page.data.subarray(a, z), a); }
  }
  const soft = f.dw > img.w * 2.5 || f.dh > img.h * 2.5; // blown up more than 2.5 times
  return { raster: out, box: b, soft };
}
