// Barcodes and QR codes on the page: found so that edits never erase or draw over them.
// Runs the same in the browser and in Node.

import type { Raster, Box } from './raster';
import { clampBox } from './raster';

const lumAt = (src: Raster, x: number, y: number) => { const i = (y * src.w + x) * 4; return 0.299 * src.data[i] + 0.587 * src.data[i + 1] + 0.114 * src.data[i + 2]; };

/** Dark-pixel test for a box: clearly darker than the light surface of the box (90th percentile). */
function darkTest(src: Raster, b: Box): (x: number, y: number) => boolean {
  const sample: number[] = [];
  const st = Math.max(1, Math.round(Math.sqrt(((b.x1 - b.x0) * (b.y1 - b.y0)) / 40000)));
  for (let y = b.y0; y < b.y1; y += st * 2) for (let x = b.x0; x < b.x1; x += st * 2) sample.push(lumAt(src, x, y));
  sample.sort((a, c) => a - c);
  const light = sample.length ? sample[Math.floor(sample.length * 0.9)] : 255;
  const lim = light - 90;
  return (x, y) => lumAt(src, x, y) < lim;
}

/**
 * Barcodes inside a box: ten or more straight bars side by side, all starting at the same height, with clean
 * gaps between them (letters have stems of different heights and ink between the stems). Works on a line box
 * as well as on a big area. Returns the barcode boxes.
 */
export function barcodeSpans(src: Raster, b0: Box): Box[] {
  const b = clampBox(b0, src);
  const W = b.x1 - b.x0, H = b.y1 - b.y0;
  if (H < 10 || W < 20) return [];
  const dark = darkTest(src, b);
  const MIN = 10; // shortest bar (px)
  type Bar = { x0: number; x1: number; top: number; bot: number };
  const bars: Bar[] = [];
  let open: Bar[] = [];
  for (let x = b.x0; x < b.x1; x++) {
    // solid vertical runs in this column
    const runs: [number, number][] = [];
    let st = -1;
    for (let y = b.y0; y <= b.y1; y++) {
      const d = y < b.y1 && dark(x, y);
      if (d && st < 0) st = y;
      else if (!d && st >= 0) { if (y - st >= MIN) runs.push([st, y - 1]); st = -1; }
    }
    const next: Bar[] = [];
    for (const [t, bo] of runs) {
      const o = open.find((q) => Math.abs(q.top - t) <= 2 && Math.abs(q.bot - bo) <= 2);
      if (o) { o.x1 = x + 1; next.push(o); } else { const nb = { x0: x, x1: x + 1, top: t, bot: bo }; bars.push(nb); next.push(nb); }
    }
    open = next;
  }
  // a bar is narrow and tall
  const thin = bars.filter((q) => (q.bot - q.top + 1) >= 3 * (q.x1 - q.x0)).sort((p, q) => p.x0 - q.x0);
  const clean = (x0: number, x1: number, t: number, bo: number) => { for (let x = x0; x < x1; x++) for (let y = t; y <= bo; y += 2) if (dark(x, y)) return false; return true; };
  const out: Box[] = [];
  const used = new Set<Bar>();
  for (const first of thin) {
    if (used.has(first)) continue;
    const h = first.bot - first.top + 1;
    const g: Bar[] = [first];
    let last = first;
    for (const q of thin) {
      if (q.x0 <= last.x0 || used.has(q) || g.includes(q)) continue;
      if (Math.abs(q.top - first.top) > 3) continue; // all bars start at the same height (guard bars may reach lower)
      const qb = q.bot - q.top + 1;
      if (qb < h * 0.75 || qb > h * 1.35) continue;
      const gapMax = g.length >= 10 ? h : Math.max(10, h * 0.3);
      if (q.x0 - last.x1 > gapMax) break;
      if (q.x0 <= last.x1) continue; // bars are separated by a light gap (columns of a photo or gradient lie side by side)
      if (!clean(last.x1, q.x0, first.top, Math.min(first.bot, q.bot))) continue;
      g.push(q); last = q;
    }
    // a real barcode has bars and gaps of different widths (a row of "I" or "l" is perfectly even)
    // (bar widths only: a word space makes the gaps uneven in plain text too)
    const ws = g.map((q) => q.x1 - q.x0).sort((p, q) => p - q);
    const lo = ws[Math.floor(ws.length * 0.1)], hi = ws[Math.floor(ws.length * 0.9)];
    const varied = hi >= lo * 1.8 && hi - lo >= 2;
    if (g.length >= 10 && varied) {
      g.forEach((q) => used.add(q));
      out.push({ x0: g[0].x0, x1: last.x1, y0: Math.min(...g.map((q) => q.top)), y1: Math.max(...g.map((q) => q.bot)) + 1 });
    }
  }
  return out;
}

/**
 * QR codes inside a box, found by their three finder squares (dark 1 : light 1 : dark 3 : light 1 : dark 1
 * across, checked both ways). Returns the code boxes (with a small margin).
 */
export function qrBoxes(src: Raster, b0: Box): Box[] {
  const b = clampBox(b0, src);
  const W = b.x1 - b.x0, H = b.y1 - b.y0;
  if (W < 21 || H < 21) return [];
  const dark = darkTest(src, b);
  const ok = (r: number[]) => {
    const t = r[0] + r[1] + r[2] + r[3] + r[4]; if (t < 7 * 1.5) return 0;
    const m = t / 7, tol = m * 0.6;
    return Math.abs(r[0] - m) < tol && Math.abs(r[1] - m) < tol && Math.abs(r[2] - 3 * m) < tol * 2 && Math.abs(r[3] - m) < tol && Math.abs(r[4] - m) < tol ? m : 0;
  };
  // runs along a column through (x, y): returns the center y and module, or 0
  const crossV = (x: number, y: number): [number, number] | null => {
    if (!dark(x, y)) return null;
    let u = y; while (u > b.y0 && dark(x, u - 1)) u--; // center run
    let d = y; while (d < b.y1 - 1 && dark(x, d + 1)) d++;
    const c = d - u + 1;
    let a1 = 0, p = u - 1; while (p >= b.y0 && !dark(x, p)) { a1++; p--; }
    let a0 = 0; while (p >= b.y0 && dark(x, p)) { a0++; p--; }
    let b1 = 0; p = d + 1; while (p < b.y1 && !dark(x, p)) { b1++; p++; }
    let b2 = 0; while (p < b.y1 && dark(x, p)) { b2++; p++; }
    const m = ok([a0, a1, c, b1, b2]);
    return m ? [(u + d) / 2, m] : null;
  };
  const cands: { x: number; y: number; m: number }[] = [];
  for (let y = b.y0; y < b.y1; y++) {
    const runs: number[] = []; const starts: number[] = [];
    let prev = dark(b.x0, y), len = 0, st = b.x0;
    for (let x = b.x0; x < b.x1; x++) { const d = dark(x, y); if (d === prev) len++; else { runs.push(prev ? len : -len); starts.push(st); prev = d; len = 1; st = x; } }
    runs.push(prev ? len : -len); starts.push(st);
    for (let k = 0; k + 4 < runs.length; k++) {
      if (runs[k] <= 0) continue;
      const r = [runs[k], -runs[k + 1], runs[k + 2], -runs[k + 3], runs[k + 4]];
      if (r.some((v) => v <= 0)) continue;
      const m = ok(r);
      if (!m) continue;
      const cx = Math.round(starts[k + 2] + runs[k + 2] / 2);
      const v = crossV(cx, y);
      if (v && Math.abs(v[1] - m) < m * 0.5) cands.push({ x: cx, y: v[0], m: (m + v[1]) / 2 });
    }
  }
  // cluster the candidates into finder centres
  const fs: { x: number; y: number; m: number; n: number }[] = [];
  for (const c of cands) {
    const f = fs.find((q) => Math.hypot(q.x - c.x, q.y - c.y) < 3 * Math.max(q.m, c.m));
    if (f) { f.x = (f.x * f.n + c.x) / (f.n + 1); f.y = (f.y * f.n + c.y) / (f.n + 1); f.m = (f.m * f.n + c.m) / (f.n + 1); f.n++; }
    else fs.push({ ...c, n: 1 });
  }
  const strong = fs.filter((f) => f.n >= 2);
  // three finders of the same size forming an L (two sides of about equal length, at a right angle) = one QR code
  const out: Box[] = [];
  const used = new Set<number>();
  for (let i = 0; i < strong.length; i++) for (let j = 0; j < strong.length; j++) for (let k = 0; k < strong.length; k++) {
    if (i === j || j === k || i === k || used.has(i) || used.has(j) || used.has(k)) continue;
    const A = strong[i], B = strong[j], C = strong[k]; // A = corner
    const m = (A.m + B.m + C.m) / 3;
    if ([A, B, C].some((f) => Math.abs(f.m - m) > m * 0.4)) continue;
    const ab = [B.x - A.x, B.y - A.y], ac = [C.x - A.x, C.y - A.y];
    const lab = Math.hypot(ab[0], ab[1]), lac = Math.hypot(ac[0], ac[1]);
    if (lab < 14 * m * 0.8 || Math.abs(lab - lac) > 0.2 * Math.max(lab, lac)) continue;
    if (Math.abs((ab[0] * ac[0] + ab[1] * ac[1]) / (lab * lac)) > 0.2) continue;
    const D = { x: B.x + C.x - A.x, y: B.y + C.y - A.y };
    const xs = [A.x, B.x, C.x, D.x], ys = [A.y, B.y, C.y, D.y];
    const pad = 4.5 * m;
    out.push(clampBox({ x0: Math.min(...xs) - pad, y0: Math.min(...ys) - pad, x1: Math.max(...xs) + pad, y1: Math.max(...ys) + pad }, src));
    used.add(i); used.add(j); used.add(k);
  }
  return out;
}

/** All codes (barcodes and QR codes) in a box. */
export function codeBoxes(src: Raster, b: Box): Box[] {
  return [...barcodeSpans(src, b), ...qrBoxes(src, b)];
}
