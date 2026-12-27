/**
 * Irodori's audio decoder leaves faint fixed tones at every multiple of 3 kHz (heard as ringing). Each is held down,
 * frame by frame, to the level of the sound around it. Nothing here resonates, so nothing rings after a sudden stop.
 */
const N = 1024;
const HOP = 256;
const BITS = 10;
const RATE = 48_000;
const STEP = 3000;
/** The decoder has only noise above this. */
const TOP = 20_500;
/** Longest stretch of work before other work (the 20 ms audio frames) gets its turn. */
const SLICE_MS = 5;

const rev = Uint16Array.from({ length: N }, (_, i) => {
  let r = 0;
  for (let b = 0; b < BITS; b++) r |= ((i >> b) & 1) << (BITS - 1 - b);
  return r;
});
const cos = Float64Array.from({ length: N / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / N));
const sin = Float64Array.from({ length: N / 2 }, (_, i) => Math.sin((2 * Math.PI * i) / N));
const win = Float64Array.from({ length: N }, (_, i) => Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)));

function fft(a: Float64Array, b: Float64Array, inverse: boolean): void {
  for (let i = 0; i < N; i++) {
    const j = rev[i]!;
    if (j <= i) continue;
    const x = a[i]!;
    const y = b[i]!;
    a[i] = a[j]!;
    b[i] = b[j]!;
    a[j] = x;
    b[j] = y;
  }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1;
    const step = N / size;
    for (let i = 0; i < N; i += size) {
      for (let j = 0; j < half; j++) {
        const c = cos[j * step]!;
        const d = inverse ? sin[j * step]! : -sin[j * step]!;
        const u = i + j;
        const v = u + half;
        const x = a[v]! * c - b[v]! * d;
        const y = a[v]! * d + b[v]! * c;
        a[v] = a[u]! - x;
        b[v] = b[u]! - y;
        a[u]! += x;
        b[u]! += y;
      }
    }
  }
}

/** Holds the tones down in one frame's spectrum. loud: speech is going on, so only what sticks out is cut. */
function hold(a: Float64Array, b: Float64Array, loud: boolean): void {
  const power = (k: number) => a[k]! * a[k]! + b[k]! * b[k]!;
  const scale = (k: number, g: number) => {
    for (const i of k > 0 && k < N / 2 ? [k, N - k] : [k]) {
      a[i]! *= g;
      b[i]! *= g;
    }
  };
  for (let hz = STEP; hz <= 21_000; hz += STEP) {
    const c = Math.round((hz * N) / RATE);
    let mean = 0;
    let top = 0;
    for (let d = 4; d <= 11; d++) {
      for (const k of [c - d, c + d]) {
        const v = power(k);
        mean += v / 16;
        top = Math.max(top, v);
      }
    }
    const cap = loud ? top : mean * 1.2;
    for (let k = c - 3; k <= c + 3; k++) {
      const v = power(k);
      if (v > cap) scale(k, Math.sqrt(cap / v));
    }
  }
  for (let k = Math.round((TOP * N) / RATE); k <= N / 2; k++) scale(k, 0);
}

/** 48 kHz mono, -1 to 1, in and out (the same length). */
export async function removeHum(samples: Float64Array): Promise<Float64Array> {
  const n = samples.length;
  const x = new Float64Array(n + 2 * N);
  x.set(samples, N);
  const out = new Float64Array(n + 2 * N);
  let energy = 0;
  for (const v of samples) energy += v * v;
  const usual = ((energy / Math.max(1, n)) * N) / 2;
  let since = performance.now();
  for (let p = 0; p + N <= x.length; p += HOP) {
    if (performance.now() - since > SLICE_MS) {
      await new Promise((r) => setImmediate(r));
      since = performance.now();
    }
    const a = new Float64Array(N);
    const b = new Float64Array(N);
    let e = 0;
    for (let i = 0; i < N; i++) {
      a[i] = x[p + i]! * win[i]!;
      e += a[i]! ** 2;
    }
    if (!e) continue;
    fft(a, b, false);
    hold(a, b, e > usual * 0.1);
    fft(a, b, true);
    for (let i = 0; i < N; i++) out[p + i]! += (a[i]! / N) * (win[i]! / 2);
  }
  return out.subarray(N, N + n);
}
