import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSection, type CharacterVoiceService } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FallbackTts, removeHum, trimQuiet, TtsError, TtsRegistry, ttsConfigSchema, type TtsProvider, type TtsRequest } from '../src/index.ts';

const real = vi.hoisted(() => ({ spawn: null as unknown as typeof spawn }));
vi.mock('node:child_process', async (load) => {
  const m = await load<typeof import('node:child_process')>();
  real.spawn = m.spawn;
  return { ...m, spawn: vi.fn() };
});

const worker = join(import.meta.dirname, 'fixtures', 'worker.mjs');
let sent: Record<string, unknown>[] = [];
let dir = '';
let open: TtsRegistry[] = [];

beforeEach(() => {
  sent = [];
  dir = mkdtempSync(join(tmpdir(), 'voices-'));
  for (const v of ['calm', 'bright']) writeFileSync(join(dir, `${v}.wav`), 'x');
  vi.mocked(spawn).mockReset().mockImplementation(((_p: string, args: string[]) => {
    sent.push({ args });
    const child = real.spawn(process.execPath, [worker], { stdio: 'pipe' });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((s: string) => (sent.push(JSON.parse(s)), write(s))) as typeof child.stdin.write;
    return child;
  }) as never);
});
afterEach(() => {
  for (const r of open) r.close();
  open = [];
});

function registry(voice: Record<string, unknown>, extra: Record<string, unknown> = {}, tts: Record<string, unknown> = {}): TtsRegistry {
  const cfg = parseSection(ttsConfigSchema, { active: 'i', providers: { i: { adapter: 'irodori', options: { program: process.execPath, model: worker }, ...extra } }, ...tts }, 'tts');
  const character: CharacterVoiceService = { engines: { irodori: voice }, recordingsDir: dir };
  const r = new TtsRegistry(cfg, character);
  open.push(r);
  return r;
}
const spoken = () => sent.filter((m) => m.type === 'synthesize');

describe('Irodori', () => {
  it("speaks with the persona's recording and manner, per move; the worker and the recording are loaded once", async () => {
    const t = registry({ voice: 'calm', instructions: 'softly', tag: 'light', moves: { tease: { tag: 'playful' } } }).active();
    const clip = await t.synth({ text: 'a[laughs]b', style: { prePauseMs: 100, speed: 1.1 } });
    expect(clip.durationMs).toBe(200);
    await t.synth({ text: 'c', move: 'tease' });
    await t.synth({ text: 'd', move: 'ask' });
    expect(spoken()).toMatchObject([
      { text: '[light]a laughs b', voice: 'calm', instructions: 'softly', speed: 1.1 },
      { text: '[playful]c', instructions: 'softly' },
      { text: '[light]d' },
    ]);
    expect(spoken()[0]).not.toHaveProperty('seed');
    expect(sent.filter((m) => m.type === 'add_voice')).toHaveLength(1);
    expect(sent.filter((m) => m.args)).toMatchObject([{ args: ['worker', worker, '--codec-decoder', 'w384-48k', '--device', 'auto'] }]);
  });

  it('lists the recordings; one asked for, or set on this PC, goes before the persona’s', async () => {
    const t = registry({ voice: 'calm', seed: 7 }).active();
    expect(await t.listVoices()).toEqual([{ id: 'bright', name: 'bright' }, { id: 'calm', name: 'calm' }]);
    await t.synth({ text: 'a', voice: 'bright' });
    expect(spoken()[0]).toMatchObject({ voice: 'bright', seed: 7 });
    await registry({ voice: 'calm' }, { voice: 'bright' }).active().synth({ text: 'a' });
    expect(spoken()[1]).toMatchObject({ voice: 'bright' });
  });

  it('says what is missing', async () => {
    await expect(registry({}).active().synth({ text: 'a' })).rejects.toMatchObject({ kind: 'config' });
    await expect(registry({ voice: '../calm' }).active().synth({ text: 'a' })).rejects.toThrow('no recording');
    await expect(registry({ voice: 'calm' }, { options: { program: join(dir, 'none.exe'), model: worker } }).active().synth({ text: 'a' })).rejects.toMatchObject({ kind: 'config' });
    expect(() => registry({ vioce: 'calm' }).active()).toThrow('voice.irodori');
  });

  it('starts again after it died; what it was saying fails', async () => {
    const t = registry({ voice: 'calm' }).active();
    await expect(t.synth({ text: 'die' })).rejects.toMatchObject({ kind: 'unavailable' });
    expect((await t.synth({ text: 'a' })).durationMs).toBe(100);
  });

  it('a cancelled or unanswered sentence ends, and the next is spoken', async () => {
    const t = registry({ voice: 'calm' }, { timeoutMs: 1500 }).active();
    await t.synth({ text: 'a' });
    const stop = new AbortController();
    const p = t.synth({ text: 'slow', signal: stop.signal });
    setTimeout(() => stop.abort(), 30);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    await expect(t.synth({ text: 'slow' })).rejects.toThrow('within 1500 ms');
    await expect(t.synth({ text: 'refuse' })).rejects.toMatchObject({ kind: 'bad_response' });
    expect((await t.synth({ text: 'b' })).durationMs).toBe(100);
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

  it('each engine keeps its own speed', async () => {
    const r = registry({ voice: 'calm' }, { speed: 1 }, { speed: 1.4, speedByLength: false, jitter: { speed: 0 } });
    await r.voice().synth({ text: 'a' });
    expect(spoken()[0]).toMatchObject({ speed: 1 });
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

describe('the decoder’s fixed tones', () => {
  it('are taken out of the quiet and the speech stays', async () => {
    const n = 48_000;
    const tone = (hz: number, i: number) => Math.sin((2 * Math.PI * hz * i) / 48_000);
    const x = Float64Array.from({ length: n }, (_, i) => (i < n / 2 ? 0.3 * tone(440, i) : 0) + 0.003 * tone(3000, i) + 0.0001 * (((i * 7919) % 100) / 50 - 1));
    const y = await removeHum(x);
    const level = (s: Float64Array, hz: number, from: number, to: number) => {
      let c = 0;
      let d = 0;
      for (let i = from; i < to; i++) {
        c += s[i]! * Math.cos((2 * Math.PI * hz * i) / 48_000);
        d += s[i]! * Math.sin((2 * Math.PI * hz * i) / 48_000);
      }
      return (2 * Math.hypot(c, d)) / (to - from);
    };
    expect(y.length).toBe(n);
    expect(level(y, 3000, 30_000, 46_000)).toBeLessThan(0.0003);
    expect(level(y, 440, 4000, 20_000)).toBeCloseTo(0.3, 2);
  });
});
