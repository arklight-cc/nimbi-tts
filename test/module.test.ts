import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type Session } from '@arklight/nimbi-kernel';
import { describe, expect, it } from 'vitest';
import { registerTtsAdapter, TtsModule, type TtsRequest } from '../src/index.ts';

const kernel = (config: Record<string, unknown>) => new Kernel({ config, dataRoot: mkdtempSync(join(tmpdir(), 'mod-')) });
const warned = (k: Kernel, text: string) => k.logs.recent().some((r) => r.level === 'warn' && r.msg.includes(text));

describe('the tts module', () => {
  it('provides the configured engine as `tts` (nothing is contacted until it speaks)', async () => {
    registerTtsAdapter('quiet', (name) => ({ name, listVoices: () => Promise.reject(new Error('asked')), synth: () => Promise.reject(new Error('asked')) }));
    const k = kernel({ tts: { active: 'q', providers: { q: { adapter: 'quiet' } } } }).add(new TtsModule());
    await k.start();
    expect(k.services.get('tts').name).toBe('q');
    await k.stop();
  });

  it("an engine whose package is not listed: provides nothing and names the package", async () => {
    const k = kernel({ tts: { active: 'i', providers: { i: { adapter: 'elsewhere' } } } }).add(new TtsModule());
    await k.start();
    expect(k.services.has('tts')).toBe(false);
    expect(warned(k, 'nimbi-tts-elsewhere')).toBe(true);
    await k.stop();
  });

  it('without an engine: provides nothing and says why', async () => {
    const k = kernel({}).add(new TtsModule());
    await k.start();
    expect(k.services.has('tts')).toBe(false);
    expect(warned(k, 'tts.active is not set')).toBe(true);
    await k.stop();
  });

  it('voice switches the voice for everything; jitter switches the amount', async () => {
    const reqs: TtsRequest[] = [];
    registerTtsAdapter('fake', (name) => ({
      name,
      listVoices: async () => [
        { id: '1', name: 'あかり ノーマル' },
        { id: '2', name: 'あかり ささやき' },
        { id: '3', name: 'みどり ノーマル' },
      ],
      synth: async (r) => (reqs.push(r), { pcm48kStereo: Buffer.alloc(4), durationMs: 1 }),
    }));
    const k = kernel({ tts: { active: 'f', providers: { f: { adapter: 'fake' } }, speedByLength: false, speed: 1 } }).add(new TtsModule());
    await k.start();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    const owner: Session = { permissions: new Set(['control']) };
    const tts = k.services.get('tts');
    expect(await k.commands.exec('voice ささやき', owner, io)).toBe(0);
    await tts.synth({ text: 'a', move: 'tease' });
    expect(reqs.at(-1)!.voice).toBe('2');
    expect(await k.commands.exec('voice あかり', owner, io)).toBe(1);
    expect(await k.commands.exec('voice default', owner, io)).toBe(0);
    await tts.synth({ text: 'a' });
    expect(reqs.at(-1)!.voice).toBeUndefined();
    expect(await k.commands.exec('jitter off', owner, io)).toBe(0);
    await tts.synth({ text: 'a', style: { speed: 1.3 } });
    expect(reqs.at(-1)!.style).toMatchObject({ speed: 1.3, pitch: 0, intonation: 1 });
    expect(await k.commands.exec('jitter huge', owner, io)).toBe(1);
    expect(out).toEqual([
      'voice: あかり ささやき (voice default goes back)',
      'more than one fits:',
      '  1  あかり ノーマル',
      '  2  あかり ささやき',
      'back to the configured voice',
      'jitter: off (speed ±0, pitch ±0, intonation ±0, dynamics ±0)',
      'ERR jitter: wants one of off, small, medium, large or default, got "huge"',
    ]);
    await k.stop();
  });
});
