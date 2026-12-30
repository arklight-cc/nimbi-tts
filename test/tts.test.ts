import { describe, expect, it } from 'vitest';
import { parseSection } from '@arklight/nimbi-kernel';
import { FallbackTts, JitterTts, PacedTts, pacedSpeed, parseWav, pcmMs, registerTtsAdapter, to48kStereo, trimQuiet, ttsConfigSchema, TtsError, TtsRegistry, type TtsProvider, type TtsRequest } from '../src/index.ts';

/** A WAV at the given rate and channel count whose values just count up. */
function makeWav(rate: number, channels: number, frames: number, extraChunk = false): Buffer {
  const data = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) data.writeInt16LE(((i * 10) % 20000) + c * 1000, (i * channels + c) * 2);
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0); fmt.writeUInt32LE(16, 4); fmt.writeUInt16LE(1, 8); fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(rate, 12); fmt.writeUInt32LE(rate * channels * 2, 16); fmt.writeUInt16LE(channels * 2, 20); fmt.writeUInt16LE(16, 22);
  const junk = extraChunk ? Buffer.concat([Buffer.from('LIST'), Buffer.from([3, 0, 0, 0]), Buffer.from([1, 2, 3, 0])]) : Buffer.alloc(0);
  const dh = Buffer.alloc(8); dh.write('data', 0); dh.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from('WAVE'), fmt, junk, dh, data]);
  const riff = Buffer.alloc(8); riff.write('RIFF', 0); riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

const parse = (raw: unknown) => parseSection(ttsConfigSchema, raw, 'tts');
const registry = (providers: Record<string, unknown>, active = '') => new TtsRegistry(parse({ active, providers }));

describe('audio format', () => {
  it('turns 24 kHz mono into 48 kHz stereo (same length, same sound on both sides)', () => {
    const out = to48kStereo(parseWav(makeWav(24000, 1, 2400)));
    expect(pcmMs(out)).toBe(100);
    expect(out.readInt16LE(0)).toBe(0);
    expect(out.readInt16LE(4)).toBe(5); // interpolated between 0 and 10
    expect(out.readInt16LE(8)).toBe(10);
    expect(out.readInt16LE(8)).toBe(out.readInt16LE(10));
  });

  it('handles 44.1 kHz stereo and skips extra chunks', () => {
    const w = parseWav(makeWav(44100, 2, 4410, true));
    expect(w).toMatchObject({ rate: 44100, channels: 2 });
    const out = to48kStereo(w);
    expect(Math.round(pcmMs(out))).toBe(100);
    expect(out.readInt16LE(2) - out.readInt16LE(0)).toBe(1000); // left and right stay separate
  });

  it('volume never goes out of range', () => {
    const out = to48kStereo({ rate: 48000, channels: 1, samples: new Int16Array([30000, -30000]) }, 2);
    expect(out.readInt16LE(0)).toBe(32767);
    expect(out.readInt16LE(4)).toBe(-32768);
  });

  it('rejects non-WAV data with a clear message', () => {
    expect(() => parseWav(Buffer.from('not a wav file at all'))).toThrow(/not a WAV file/);
  });
});

const fakeEngine = () => {
  const calls: TtsRequest[] = [];
  let fail = false;
  const inner: TtsProvider = {
    name: 'fake',
    listVoices: async () => [],
    synth: async (req) => {
      calls.push(req);
      if (fail) throw new Error('down');
      return { pcm48kStereo: Buffer.alloc(1000, calls.length), durationMs: 5 };
    },
  };
  return { inner, calls, setFail: (v: boolean) => (fail = v) };
};

describe('delivery jitter', () => {
  const amount = { speed: 0.04, pitch: 0.01, intonation: 0.08, dynamics: 0.4 };

  it('varies within the set range around the requested performance', async () => {
    const f = fakeEngine();
    const seq = [0, 0.5, 1 - 1e-9, 0]; // random: min, middle, max, min
    let i = 0;
    const j = new JitterTts(f.inner, amount, () => seq[i++ % seq.length]!);
    await j.synth({ text: 'a', move: 'tease', voice: '7', style: { speed: 1.15, pitch: 0.02, intonation: 1.2, prePauseMs: 300 } });
    const st = f.calls[0]!.style!;
    expect(st.speed).toBeCloseTo(1.15 - 0.04);
    expect(st.pitch).toBeCloseTo(0.02);
    expect(st.intonation).toBeCloseTo(1.2 + 0.08);
    expect(st.dynamics).toBeCloseTo(1 - 0.4);
    expect(st.prePauseMs).toBe(300); // pauses and volume do not vary
    expect(f.calls[0]).toMatchObject({ text: 'a', move: 'tease', voice: '7' });
  });

  it('the same sentence sounds different every time', async () => {
    const f = fakeEngine();
    const j = new JitterTts(f.inner, amount);
    for (let k = 0; k < 20; k++) await j.synth({ text: 'huh' });
    const speeds = new Set(f.calls.map((c) => c.style!.speed));
    expect(speeds.size).toBeGreaterThan(15);
    for (const c of f.calls) {
      expect(Math.abs(c.style!.speed! - 1)).toBeLessThanOrEqual(0.04 + 1e-9);
      expect(Math.abs(c.style!.pitch!)).toBeLessThanOrEqual(0.01 + 1e-9);
      expect(Math.abs(c.style!.intonation! - 1)).toBeLessThanOrEqual(0.08 + 1e-9);
    }
  });

  it('items set to 0 do not vary', async () => {
    const f = fakeEngine();
    await new JitterTts(f.inner, { speed: 0, pitch: 0, intonation: 0, dynamics: 0 }).synth({ text: 'a', style: { speed: 1.1 } });
    expect(f.calls[0]!.style).toMatchObject({ speed: 1.1, pitch: 0, intonation: 1, dynamics: 1 });
  });

  it('the configured conversation voice synthesizes the same sentence with different values each time', async () => {
    const f = fakeEngine();
    registerTtsAdapter('fake', () => f.inner);
    const voice = new TtsRegistry(parse({ active: 'x', providers: { x: { adapter: 'fake' } } })).voice();
    for (let k = 0; k < 5; k++) await voice.synth({ text: 'huh' });
    const sent = f.calls.map((c) => c.style!.speed);
    expect(sent).toHaveLength(5); // synthesized every time (no reuse)
    expect(new Set(sent).size).toBeGreaterThan(3);
  });
});

describe('speaking pace', () => {
  it('multiplies the move speed, and short sentences go faster, long ones slower', () => {
    const pace = { scale: 1.15, byLength: true };
    expect(pacedSpeed('うん。', 1, pace)).toBeCloseTo(1.25); // 2 chars: +0.1
    expect(pacedSpeed('ちょっと聞いてよ、ねえ。', 1, pace)).toBeCloseTo(1.2); // 10 chars: +0.05
    expect(pacedSpeed('それでね、そのカメが、ここを通りたければなぞなぞに答えろって言うわけなんだよね。', 1.1, pace)).toBeCloseTo(1.1 * 1.15 - 0.05);
    expect(pacedSpeed('うん。', 0.9, { scale: 1, byLength: false })).toBe(0.9);
  });

  it('is applied before the jitter, keeping the other style items', async () => {
    const f = fakeEngine();
    await new PacedTts(f.inner, { scale: 2, byLength: false }).synth({ text: 'a', style: { speed: 0.9, pitch: 0.02 } });
    expect(f.calls[0]!.style).toEqual({ speed: 1.8, pitch: 0.02 });
  });
});

describe('adding engines', () => {
  it('a registered kind can be chosen with adapter in the config', async () => {
    registerTtsAdapter('beep', (name) => ({
      name,
      synth: async () => ({ pcm48kStereo: Buffer.alloc(3840), durationMs: 20 }),
      listVoices: async () => [{ id: '1', name: 'beep' }],
    }));
    const p = registry({ mine: { adapter: 'beep' } }, 'mine').active();
    expect((await p.synth({ text: 'x' })).durationMs).toBe(20);
  });

  it('unknown kinds and missing endpoints are config errors', () => {
    expect(() => registry({ x: { adapter: 'nope' } }).provider('x')).toThrow(/not supported/);
    expect(() => parse({ active: 'ghost', providers: {} })).toThrow(/tts\.providers\.ghost/);
    expect(() => registry({}).active()).toThrow(/tts\.active is not set/);
  });
});

describe('the engine that steps in', () => {
  const engine = (name: string, said: string[], fail?: () => Error | null): TtsProvider => ({
    name,
    listVoices: async () => [],
    synth: async (r: TtsRequest) => {
      const e = fail?.();
      if (e) throw e;
      said.push(`${name}:${r.text}:${r.voice ?? ''}`);
      return { pcm48kStereo: Buffer.alloc(4), durationMs: 1 };
    },
  });

  it('speaks when the first cannot, for a minute; a cancelled sentence stays cancelled', async () => {
    const said: string[] = [];
    const warned: string[] = [];
    let now = 0;
    let why: Error | null = new TtsError('unavailable', 'gone', 'a');
    const t = new FallbackTts(engine('a', said, () => why), engine('b', said), (m) => warned.push(m), () => now);
    await t.synth({ text: '1', voice: 'x' });
    why = null;
    now = 59_000;
    await t.synth({ text: '2' });
    now = 61_000;
    await t.synth({ text: '3', voice: 'x' });
    expect(said).toEqual(['b:1:', 'b:2:', 'a:3:x']);
    expect(warned).toHaveLength(1);
    why = new DOMException('stop', 'AbortError');
    await expect(t.synth({ text: '4' })).rejects.toBe(why);
  });
});

describe('the quiet around a sentence', () => {
  it('is cut down to a short margin; a clip with nothing in it is left', () => {
    const x = new Float64Array(48_000);
    x.fill(0.1, 12_000, 24_000);
    const y = trimQuiet(x);
    expect(y.length).toBe(12_000 + 2 * 2400);
    expect(y[2400]).toBe(0.1);
    expect(trimQuiet(new Float64Array(480)).length).toBe(480);
  });
});
