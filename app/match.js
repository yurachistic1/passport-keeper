// Works out which page of the document a new scan shows. Plain arithmetic on
// grey pixels: no network, no page access, so it can run in a worker.
//
// 1. Find small distinctive spots in both pictures and pair them up, which
//    shows how the old page has to be moved, turned and scaled to lie on top
//    of the scan. Then fine-tune that.
// 2. Compare the old pages with each other through the scan: wherever two of
//    them differ, which one does the scan agree with? Background they share
//    counts for nothing, and neither do new stamps, which neither page has.

const LEVELS = [1, 0.75, 0.56, 0.42, 0.32, 0.24];
const POINTS_PER_LEVEL = [300, 220, 160, 110, 80, 60];
const PATCH = 14;

// This many matching spots settle where a page lies; no need to try others.
const CERTAIN = 30;

// Matching spots huddled in one corner may just be two stamps of the same shape.
// Spread over a whole page this measure is about 0.29, over one stamp 0.1.
const SPREAD = 0.15;

// The outer edge of each old page is ignored: it often shows the scanner's
// background, which says nothing about which page it is.
const EDGE = 0.05;

// Two pages need to differ this much at a spot for the spot to count.
const CONTRAST = 0.25;

// Below any of these the answer is "not sure". Lead is the one that prevents
// wrong guesses: how many pixels' worth of ink favour the best page over the
// next one. In tests with imitation rescans, wrong answers stayed under 2,800
// (blank pages that differ only by their number) and right answers on real
// passport pages started around 12,000.
const LIMITS = { margin: 0.2, lead: 3000, explained: 0.2 };

// ---- Preparing a picture ---------------------------------------------------

// grey: one byte per pixel, longest side about 720.
export function prepare(grey, width, height) {
  const smooth = blur(Float32Array.from(grey), width, height, 1);
  const lighting = blur(smooth, width, height, Math.round(Math.max(width, height) * 0.03));
  const detail = new Float32Array(smooth.length);
  // Removes shading and evens out faint print against strong ink.
  for (let i = 0; i < detail.length; i++) detail[i] = Math.tanh((smooth[i] - lighting[i]) / 25);
  const full = { data: detail, w: width, h: height };
  const half = halve(full);
  return { w: width, h: height, sizes: [full, half, halve(half)], ...findPoints(smooth, width, height) };
}

// Two passes of a box blur, close enough to a soft Gaussian one.
function blur(source, w, h, radius) {
  let from = source;
  for (let pass = 0; pass < 2; pass++) from = boxBlur(from, w, h, radius);
  return from;
}

function boxBlur(source, w, h, r) {
  const across = new Float32Array(w * h);
  const down = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let x = -r; x < w; x++) {
      if (x + r < w) sum += source[row + x + r];
      if (x - r - 1 >= 0) sum -= source[row + x - r - 1];
      if (x >= 0) across[row + x] = sum / (Math.min(w - 1, x + r) - Math.max(0, x - r) + 1);
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -r; y < h; y++) {
      if (y + r < h) sum += across[(y + r) * w + x];
      if (y - r - 1 >= 0) sum -= across[(y - r - 1) * w + x];
      if (y >= 0) down[y * w + x] = sum / (Math.min(h - 1, y + r) - Math.max(0, y - r) + 1);
    }
  }
  return down;
}

function halve({ data, w, h }) {
  const [hw, hh] = [w >> 1, h >> 1];
  const out = new Float32Array(hw * hh);
  for (let y = 0; y < hh; y++) {
    for (let x = 0; x < hw; x++) {
      const i = 2 * y * w + 2 * x;
      out[y * hw + x] = (data[i] + data[i + 1] + data[i + w] + data[i + w + 1]) / 4;
    }
  }
  return { data: out, w: hw, h: hh };
}

function resize(data, w, h, scale) {
  const [nw, nh] = [Math.round(w * scale), Math.round(h * scale)];
  const out = new Float32Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) out[y * nw + x] = sample(data, w, h, (x + 0.5) / scale - 0.5, (y + 0.5) / scale - 0.5);
  }
  return { data: out, w: nw, h: nh };
}

function sample(data, w, h, x, y) {
  x = Math.min(w - 1.001, Math.max(0, x));
  y = Math.min(h - 1.001, Math.max(0, y));
  const x0 = x | 0;
  const y0 = y | 0;
  const [fx, fy] = [x - x0, y - y0];
  const i = y0 * w + x0;
  return (data[i] * (1 - fx) + data[i + 1] * fx) * (1 - fy) + (data[i + w] * (1 - fx) + data[i + w + 1] * fx) * fy;
}

// ---- Distinctive spots (corners with a turn-proof fingerprint) --------------

// The same sequence every time, so results are repeatable.
function sequence(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

// 256 pairs of nearby positions; which of each pair is brighter is the fingerprint.
const PAIRS = (() => {
  const random = sequence(7);
  const spot = () => {
    for (;;) {
      const r = 5.5 * Math.sqrt(-2 * Math.log(random() + 1e-9));
      const a = 2 * Math.PI * random();
      if (r < PATCH - 1) return [r * Math.cos(a), r * Math.sin(a)];
    }
  };
  return Float32Array.from(Array.from({ length: 256 }, () => [...spot(), ...spot()]).flat());
})();

function findPoints(smooth, w, h) {
  const xs = [];
  const ys = [];
  const prints = [];
  LEVELS.forEach((scale, level) => {
    const shrunk = scale === 1 ? { data: smooth, w, h } : resize(blur(smooth, w, h, Math.round(0.6 / scale)), w, h, scale);
    if (Math.min(shrunk.w, shrunk.h) < 4 * PATCH) return;
    const soft = blur(shrunk.data, shrunk.w, shrunk.h, 1);
    for (const [x, y] of corners(soft, shrunk.w, shrunk.h, POINTS_PER_LEVEL[level])) {
      xs.push((x + 0.5) / scale - 0.5);
      ys.push((y + 0.5) / scale - 0.5);
      prints.push(...fingerprint(soft, shrunk.w, x, y));
    }
  });
  return { xs: Float32Array.from(xs), ys: Float32Array.from(ys), prints: Uint32Array.from(prints) };
}

function corners(data, w, h, wanted) {
  const xx = new Float32Array(w * h);
  const yy = new Float32Array(w * h);
  const xy = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = data[i + 1] - data[i - 1];
      const gy = data[i + w] - data[i - w];
      xx[i] = gx * gx;
      yy[i] = gy * gy;
      xy[i] = gx * gy;
    }
  }
  const [a, b, c] = [xx, yy, xy].map((m) => blur(m, w, h, 2));
  const strength = new Float32Array(w * h);
  for (let i = 0; i < strength.length; i++) {
    strength[i] = (a[i] + b[i]) / 2 - Math.sqrt(((a[i] - b[i]) / 2) ** 2 + c[i] * c[i]);
  }
  // The best few from each part of the page, so one busy stamp can't take all.
  const cells = 6;
  const found = Array.from({ length: cells * cells }, () => []);
  for (let y = PATCH + 1; y < h - PATCH - 1; y++) {
    for (let x = PATCH + 1; x < w - PATCH - 1; x++) {
      const i = y * w + x;
      const s = strength[i];
      if (s < 0.5 || !isPeak(strength, w, i, s)) continue;
      found[((y * cells / h) | 0) * cells + ((x * cells / w) | 0)].push([x, y, s]);
    }
  }
  const each = Math.ceil((wanted * 2) / found.length);
  return found.flatMap((cell) => cell.sort((p, q) => q[2] - p[2]).slice(0, each)).sort((p, q) => q[2] - p[2]).slice(0, wanted);
}

function isPeak(strength, w, i, s) {
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) if (strength[i + dy * w + dx] > s) return false;
  }
  return true;
}

function fingerprint(data, w, x, y) {
  let [mx, my] = [0, 0];
  const centre = y * w + x;
  for (let dy = -PATCH; dy <= PATCH; dy++) {
    for (let dx = -PATCH; dx <= PATCH; dx++) {
      if (dx * dx + dy * dy > PATCH * PATCH) continue;
      const value = data[centre + dy * w + dx];
      mx += dx * value;
      my += dy * value;
    }
  }
  const size = Math.hypot(mx, my) || 1;
  const [cos, sin] = [mx / size, my / size];
  const print = new Uint32Array(8);
  for (let k = 0; k < 256; k++) {
    const p = k * 4;
    const at = (px, py) => data[centre + Math.round(px * sin + py * cos) * w + Math.round(px * cos - py * sin)];
    if (at(PAIRS[p], PAIRS[p + 1]) < at(PAIRS[p + 2], PAIRS[p + 3])) print[k >> 5] |= 1 << (k & 31);
  }
  return print;
}

// ---- Laying an old page over the scan ---------------------------------------
//
// A placement is six numbers [a, b, c, d, e, f] that turn a position in the
// scan into one in the old page: (a·x + b·y + c, d·x + e·y + f).

function pairUp(scan, page) {
  const [n, m] = [scan.xs.length, page.xs.length];
  const bestForPage = new Int32Array(m).fill(-1);
  const pageDistance = new Int32Array(m).fill(999);
  const bestForScan = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let [best, second, at] = [999, 999, -1];
    for (let j = 0; j < m; j++) {
      let distance = 0;
      for (let k = 0; k < 8; k++) {
        let v = scan.prints[i * 8 + k] ^ page.prints[j * 8 + k];
        v -= (v >>> 1) & 0x55555555;
        v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
        distance += Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
      }
      if (distance < best) [second, best, at] = [best, distance, j];
      else if (distance < second) second = distance;
      if (distance < pageDistance[j]) {
        pageDistance[j] = distance;
        bestForPage[j] = i;
      }
    }
    if (best < 80 && best < second * 0.95) bestForScan[i] = at;
  }
  const pairs = [];
  bestForScan.forEach((j, i) => {
    if (j >= 0 && bestForPage[j] === i) pairs.push([scan.xs[i], scan.ys[i], page.xs[j], page.ys[j]]);
  });
  return pairs;
}

// Finds the one movement most pairs agree on.
function agree(pairs, page) {
  const random = sequence(11);
  let best = { count: 0, placement: null };
  if (pairs.length < 6) return best;
  const near = (m, limit) => pairs.filter(([x, y, u, v]) => Math.hypot(m[0] * x + m[1] * y + m[2] - u, m[3] * x + m[4] * y + m[5] - v) < limit);
  for (let round = 0; round < 800; round++) {
    const p = pairs[(random() * pairs.length) | 0];
    const q = pairs[(random() * pairs.length) | 0];
    const [dx, dy, du, dv] = [q[0] - p[0], q[1] - p[1], q[2] - p[2], q[3] - p[3]];
    const length = dx * dx + dy * dy;
    if (length < 900) continue;
    const a = (dx * du + dy * dv) / length;
    const s = (dx * dv - dy * du) / length;
    const zoom = Math.hypot(a, s);
    if (zoom < 0.25 || zoom > 4) continue;
    const m = [a, -s, p[2] - a * p[0] + s * p[1], s, a, p[3] - s * p[0] - a * p[1]];
    const count = near(m, 9 * zoom).length;
    if (count > best.count) best = { count, placement: m, zoom };
  }
  if (best.count < 8) return { count: best.count, placement: null };
  for (const limit of [9, 6]) {
    const fitted = fitAffine(near(best.placement, limit * best.zoom));
    if (fitted) best.placement = fitted;
  }
  const agreed = near(best.placement, 6 * best.zoom);
  best.count = agreed.length;
  if (spread(agreed) < SPREAD * Math.hypot(page.w, page.h)) best.placement = null;
  return best;
}

function spread(pairs) {
  let [x, y, xx, yy] = [0, 0, 0, 0];
  for (const [, , u, v] of pairs) {
    x += u;
    y += v;
    xx += u * u;
    yy += v * v;
  }
  const n = pairs.length || 1;
  return Math.sqrt((xx + yy) / n - (x / n) ** 2 - (y / n) ** 2);
}

function fitAffine(pairs) {
  if (pairs.length < 6) return null;
  const A = new Float64Array(9);
  const u = new Float64Array(3);
  const v = new Float64Array(3);
  for (const [x, y, pu, pv] of pairs) {
    const row = [x, y, 1];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) A[i * 3 + j] += row[i] * row[j];
      u[i] += row[i] * pu;
      v[i] += row[i] * pv;
    }
  }
  const first = solve(A.slice(), u, 3);
  const second = solve(A, v, 3);
  return first && second && [...first, ...second];
}

function solve(A, b, n) {
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(A[r * n + col]) > Math.abs(A[pivot * n + col])) pivot = r;
    if (Math.abs(A[pivot * n + col]) < 1e-9) return null;
    for (let c = 0; c < n; c++) [A[col * n + c], A[pivot * n + c]] = [A[pivot * n + c], A[col * n + c]];
    [b[col], b[pivot]] = [b[pivot], b[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = A[r * n + col] / A[col * n + col];
      for (let c = col; c < n; c++) A[r * n + c] -= factor * A[col * n + c];
      b[r] -= factor * b[col];
    }
  }
  return Array.from({ length: n }, (_, i) => b[i] / A[i * n + i]);
}

// Nudges a placement until the two pictures line up as well as they can. Spots
// that disagree strongly, such as new stamps, get little say.
function fineTune(scan, page, placement, level, rounds, step) {
  const S = scan.sizes[level];
  const P = page.sizes[level];
  const shrink = 1 / 2 ** level;
  let m = placement.slice();
  m[2] *= shrink;
  m[5] *= shrink;
  const centre = [S.w / 2, S.h / 2];
  for (let round = 0; round < rounds; round++) {
    const A = new Float64Array(36);
    const b = new Float64Array(6);
    for (let y = 1; y < S.h - 1; y += step) {
      for (let x = 1; x < S.w - 1; x += step) {
        const px = m[0] * x + m[1] * y + m[2];
        const py = m[3] * x + m[4] * y + m[5];
        if (px < 1 || py < 1 || px > P.w - 3 || py > P.h - 3) continue;
        const i = (py | 0) * P.w + (px | 0);
        const gx = (P.data[i + 1] - P.data[i - 1]) / 2;
        const gy = (P.data[i + P.w] - P.data[i - P.w]) / 2;
        if (gx * gx + gy * gy < 1e-4) continue;
        const miss = S.data[y * S.w + x] - sample(P.data, P.w, P.h, px, py);
        const trust = 1 / (1 + (miss / 0.3) ** 2) ** 2;
        const [rx, ry] = [(x - centre[0]) / 100, (y - centre[1]) / 100];
        const row = [gx * rx, gx * ry, gx, gy * rx, gy * ry, gy];
        for (let r = 0; r < 6; r++) {
          for (let c = r; c < 6; c++) A[r * 6 + c] += trust * row[r] * row[c];
          b[r] += trust * row[r] * miss;
        }
      }
    }
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < r; c++) A[r * 6 + c] = A[c * 6 + r];
      A[r * 7] += 0.05;
    }
    const d = solve(A, b, 6);
    if (!d) break;
    const [a, bb, c, e, f, g] = d;
    m = [
      m[0] + a / 100, m[1] + bb / 100, m[2] + c - (a * centre[0] + bb * centre[1]) / 100,
      m[3] + e / 100, m[4] + f / 100, m[5] + g - (e * centre[0] + f * centre[1]) / 100,
    ];
    if (Math.abs(c) + Math.abs(g) < 0.02) break;
  }
  m[2] /= shrink;
  m[5] /= shrink;
  return m;
}

// How well a page lies on the scan, from -1 to 1.
function likeness(scan, page, m, level = 2) {
  const S = scan.sizes[level];
  const P = page.sizes[level];
  const shrink = 1 / 2 ** level;
  let [sp, ss, pp, inside] = [0, 0, 0, 0];
  for (let y = 0; y < S.h; y++) {
    for (let x = 0; x < S.w; x++) {
      const px = m[0] * x + m[1] * y + m[2] * shrink;
      const py = m[3] * x + m[4] * y + m[5] * shrink;
      if (px < 0 || py < 0 || px > P.w - 1 || py > P.h - 1) continue;
      const s = S.data[y * S.w + x];
      const p = sample(P.data, P.w, P.h, px, py);
      sp += s * p;
      ss += s * s;
      pp += p * p;
      inside++;
    }
  }
  if (inside < S.data.length * 0.08) return -1;
  return sp / Math.sqrt(ss * pp + 1e-9);
}

// Redraws an old page as the scanner would have seen it. -128 means "outside".
const OUTSIDE = -128;

function overlay(scan, page, m) {
  const S = scan.sizes[0];
  const P = page.sizes[0];
  const { cols, rows, settled } = localShifts(S, P, m);
  const rowShift = new Float32Array(cols * 2);
  const [edgeX, edgeY] = [P.w * EDGE, P.h * EDGE];
  const out = new Int8Array(S.w * S.h).fill(OUTSIDE);
  for (let y = 0; y < S.h; y++) {
    const cy = Math.min(rows - 1, Math.max(0, (y * rows) / S.h - 0.5));
    const r0 = Math.min(rows - 2, cy | 0);
    for (let k = 0; k < cols * 2; k++) {
      rowShift[k] = settled[r0 * cols * 2 + k] * (1 - cy + r0) + settled[(r0 + 1) * cols * 2 + k] * (cy - r0);
    }
    for (let x = 0; x < S.w; x++) {
      const cx = Math.min(cols - 1, Math.max(0, (x * cols) / S.w - 0.5));
      const c0 = Math.min(cols - 2, cx | 0);
      const fx = cx - c0;
      const px = m[0] * x + m[1] * y + m[2] + rowShift[c0 * 2] * (1 - fx) + rowShift[c0 * 2 + 2] * fx;
      const py = m[3] * x + m[4] * y + m[5] + rowShift[c0 * 2 + 1] * (1 - fx) + rowShift[c0 * 2 + 3] * fx;
      if (px < edgeX || py < edgeY || px > P.w - edgeX || py > P.h - edgeY) continue;
      out[y * S.w + x] = Math.round(sample(P.data, P.w, P.h, px, py) * 127);
    }
  }
  return out;
}

// Passport pages don't lie flat, so each part of the page may shift a little.
function localShifts(S, P, m) {
  const [cols, rows, reach] = [6, 8, 6];
  const shifts = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) shifts.push(bestShift(S, P, m, (c * S.w) / cols, (r * S.h) / rows, S.w / cols, S.h / rows, reach));
  }
  // A part with nothing to go on, or at odds with its neighbours, follows them.
  const settled = shifts.map((_, i) => {
    const [c, r] = [i % cols, (i / cols) | 0];
    const around = shifts.filter((s, j) => s && Math.abs((j % cols) - c) <= 1 && Math.abs(((j / cols) | 0) - r) <= 1);
    if (!around.length) return [0, 0];
    const middle = (k) => around.map((s) => s[k]).sort((p, q) => p - q)[around.length >> 1];
    return [middle(0), middle(1)];
  });
  return { cols, rows, settled: Float32Array.from(settled.flat()) };
}

function bestShift(S, P, m, left, top, width, height, reach) {
  const spots = [];
  let energy = 0;
  for (let y = Math.ceil(top); y < top + height; y += 2) {
    for (let x = Math.ceil(left); x < left + width; x += 2) {
      const px = Math.round(m[0] * x + m[1] * y + m[2]);
      const py = Math.round(m[3] * x + m[4] * y + m[5]);
      if (px < reach || py < reach || px >= P.w - reach || py >= P.h - reach) continue;
      spots.push(py * P.w + px, S.data[y * S.w + x]);
      energy += Math.abs(P.data[py * P.w + px]);
    }
  }
  const count = spots.length / 2;
  if (count < 200 || energy / count < 0.03) return null;
  const cost = (dx, dy) => {
    const move = dy * P.w + dx;
    let miss = (dx * dx + dy * dy) * 0.0004 * count;
    for (let k = 0; k < spots.length; k += 2) miss += Math.min(0.6, Math.abs(P.data[spots[k] + move] - spots[k + 1]));
    return miss;
  };
  let best = { miss: Infinity, dx: 0, dy: 0 };
  const search = (cx, cy, far, step) => {
    for (let dy = cy - far; dy <= cy + far; dy += step) {
      for (let dx = cx - far; dx <= cx + far; dx += step) {
        const miss = cost(dx, dy);
        if (miss < best.miss) best = { miss, dx, dy };
      }
    }
  };
  search(0, 0, reach - 2, 2);
  search(best.dx, best.dy, 1, 1);
  return [best.dx, best.dy];
}

// ---- Deciding ---------------------------------------------------------------

// pages: prepared old pages. Returns { best, margin, explained, sure }.
export function findPage(scan, pages) {
  const guesses = pages.map((page) => agree(pairUp(scan, page), page));
  const strongest = guesses.reduce((a, b) => (b.placement && b.count > a.count ? b : a), { count: 0, placement: null });
  const strongestPage = pages[guesses.indexOf(strongest)];

  const overlays = pages.map((page, i) => {
    // Pages with nothing recognisable on them borrow a neighbour's placement,
    // since pages of one document are usually scanned alike.
    const own = guesses[i];
    const options = [own.placement];
    const settled = own.placement && own.count >= CERTAIN;
    if (!settled) options.push(fitPage(scan, page));
    if (!settled && strongest.placement) {
      const [sx, sy] = [page.w / strongestPage.w, page.h / strongestPage.h];
      options.push(strongest.placement.map((value, k) => value * (k < 3 ? sx : sy)));
    }
    const tuned = options.filter(Boolean).map((option) => {
      const m = fineTune(scan, page, option, 2, 12, 1);
      return { m, score: likeness(scan, page, m) };
    });
    let { m } = tuned.reduce((a, b) => (b.score > a.score ? b : a));
    m = fineTune(scan, page, m, 1, 6, 2);
    m = fineTune(scan, page, m, 0, 3, 3);
    return overlay(scan, page, m);
  });

  const S = Int8Array.from(scan.sizes[0].data, (v) => Math.round(v * 127));
  let best = 0;
  for (let i = 1; i < pages.length; i++) if (preference(S, overlays[i], overlays[best]).margin > 0) best = i;
  let closest = { margin: 1, lead: Infinity };
  let lead = Infinity;
  for (let i = 0; i < pages.length; i++) {
    if (i === best) continue;
    const against = preference(S, overlays[best], overlays[i]);
    lead = Math.min(lead, against.lead);
    if (against.margin < closest.margin) closest = against;
  }
  const explained = explains(S, overlays[best]);
  const { margin } = closest;
  return { best, margin, lead, explained, sure: margin >= LIMITS.margin && lead >= LIMITS.lead && explained >= LIMITS.explained };
}

function fitPage(scan, page) {
  const zoom = Math.max(page.w / scan.w, page.h / scan.h);
  return [zoom, 0, (page.w - scan.w * zoom) / 2, 0, zoom, (page.h - scan.h * zoom) / 2];
}

// Above 0 if the scan looks more like page a than page b, up to 1.
function preference(S, a, b) {
  const least = CONTRAST * 127;
  let [lead, evidence] = [0, 0];
  for (let i = 0; i < S.length; i++) {
    if (a[i] === OUTSIDE || b[i] === OUTSIDE) continue;
    const difference = Math.abs(a[i] - b[i]);
    if (difference < least) continue;
    lead += Math.abs(S[i] - b[i]) - Math.abs(S[i] - a[i]);
    evidence += difference;
  }
  return { margin: lead / (evidence + 2000), lead: lead / 127 };
}

// How much of the old page's own ink is still there in the scan.
function explains(S, page) {
  let [missing, ink] = [0, 0];
  for (let i = 0; i < S.length; i++) {
    if (page[i] === OUTSIDE || Math.abs(page[i]) < 45) continue;
    missing += Math.abs(S[i] - page[i]);
    ink += Math.abs(page[i]);
  }
  return ink ? 1 - missing / ink : 0;
}
