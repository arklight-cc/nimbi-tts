import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, MODELS_ENV, type Session } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSpeakers, registerTtsAdapter, SpeakerFiles, TtsModule, type Speaker, type TtsRequest } from '../src/index.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const part = (path: string, body: string) => ({ path, url: `https://example.test/${path}`, bytes: body.length, sha256: sha(body) });
const speaker = (id: string, ...files: [string, string][]): Speaker => ({ id, engine: id, adapter: 'test-voice', parts: files.map(([p, b]) => part(p, b)), options: () => ({ id }) });

let dir = '';
let bodies: Record<string, string> = {};
let asked: string[] = [];
const web = (async (url: string) => {
  asked.push(url);
  const body = bodies[url.replace('https://example.test/', '')];
  return body === undefined ? new Response('', { status: 404 }) : new Response(body);
}) as typeof fetch;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'speakers-'));
  bodies = { 'v/shared': 'both', 'v/a': 'aaaa', 'v/b': 'bb' };
  asked = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('downloading a voice', () => {
  it('fetches what is missing, says how far it is, and fetches what two voices share once', async () => {
    const files = new SpeakerFiles(dir, web);
    const a = speaker('a', ['v/shared', 'both'], ['v/a', 'aaaa']);
    const b = speaker('b', ['v/shared', 'both'], ['v/b', 'bb']);
    expect(files.missing(a)).toBe(8);
    const seen: number[] = [];
    const first = files.get(a, (p) => seen.push(p.got / p.total));
    const second = files.get(b);
    expect(files.progress(a)).toMatchObject({ got: 0 });
    await expect(files.get(a)).rejects.toThrow('already');
    await Promise.all([first, second]);
    expect(seen.at(-1)).toBe(1);
    expect(asked).toEqual(['v/shared', 'v/a', 'v/b'].map((p) => `https://example.test/${p}`));
    expect([files.installed(a), files.installed(b), files.missing(b), files.progress(a)]).toEqual([true, true, 0, null]);
    expect(readFileSync(join(dir, 'v/a'), 'utf8')).toBe('aaaa');
  });

  it('keeps nothing of a file that is not the one expected or not there; the next try works', async () => {
    const files = new SpeakerFiles(dir, web);
    const a = speaker('a', ['v/a', 'aaaa']);
    bodies['v/a'] = 'evil';
    await expect(files.get(a)).rejects.toThrow('SHA-256');
    delete bodies['v/a'];
    await expect(files.get(a)).rejects.toThrow('HTTP 404');
    expect(readdirSync(join(dir, 'v'))).toEqual([]);
    bodies['v/a'] = 'aaaa';
    await files.get(a);
    expect(files.installed(a)).toBe(true);
  });

  it('stops when nimbi stops', async () => {
    const files = new SpeakerFiles(dir, web);
    files.stop();
    await expect(files.get(speaker('a', ['v/a', 'aaaa']))).rejects.toThrow('stopping');
  });
});

describe('the speaker command', () => {
  const owner: Session = { permissions: new Set(['control']) };
  const said: string[] = [];
  let open: string[] = [];
  let broken = false;

  beforeEach(() => {
    said.length = 0;
    open = [];
    broken = false;
    vi.stubEnv(MODELS_ENV, dir);
    vi.stubGlobal('fetch', web);
    registerTtsAdapter('test-voice', (name) => ({
      name,
      listVoices: async () => [],
      prepare: async () => {
        if (broken) throw new Error('no memory');
        open.push(name);
      },
      close: () => void (open = open.filter((n) => n !== name)),
      synth: async (r: TtsRequest) => (said.push(`${name}:${r.text}`), { pcm48kStereo: Buffer.alloc(4), durationMs: 1 }),
    }));
    registerSpeakers(speaker('one', ['v/a', 'aaaa']), speaker('two', ['v/b', 'bb']));
  });

  const start = async (data = mkdtempSync(join(tmpdir(), 'data-'))) => {
    const k = new Kernel({ config: { tts: { active: 'cfg', providers: { cfg: { adapter: 'test-voice' } } } }, dataRoot: data }).add(new TtsModule());
    await k.start();
    const out: string[] = [];
    const run = async (line: string) => {
      out.length = 0;
      const code = await k.commands.exec(line, owner, { out: (l) => out.push(l), err: (l) => out.push(l) });
      return { code, out: [...out] };
    };
    const rows = async () => JSON.parse((await run('speaker --json')).out[0]!) as { id: string; installed: boolean; now: boolean; missing: number }[];
    return { k, data, run, rows, say: (text: string) => k.services.get('tts').synth({ text }) };
  };

  it('downloads and speaks with a voice at once, also after a restart, and goes back to the config', async () => {
    const a = await start();
    expect(await a.rows()).toMatchObject([{ id: 'one', installed: false, now: false, missing: 4 }, { id: 'two' }]);
    expect((await a.run('speaker use one')).out[0]).toContain('not downloaded');
    expect((await a.run('speaker get one')).out.at(-1)).toBe('one is ready');
    await a.say('1');
    expect((await a.run('speaker use one')).code).toBe(0);
    await a.say('2');
    expect(await a.rows()).toMatchObject([{ installed: true, now: true, missing: 0 }, { now: false }]);
    await a.k.stop();
    expect(open).toEqual([]);

    const b = await start(a.data);
    await b.say('3');
    expect((await b.run('speaker use default')).code).toBe(0);
    await b.say('4');
    expect(open).toEqual([]);
    await b.k.stop();
    expect(said).toEqual(['cfg:1', 'one:2', 'one:3', 'cfg:4']);
  });

  it('a voice that cannot load is not kept: the one before goes on', async () => {
    const a = await start();
    await a.run('speaker get one');
    await a.run('speaker get two');
    await a.run('speaker use one');
    broken = true;
    expect(await a.run('speaker use two')).toMatchObject({ code: 1, out: ['speaker: no memory'] });
    broken = false;
    await a.say('x');
    expect((await a.rows()).map((r) => r.now)).toEqual([true, false]);
    await a.k.stop();
    expect(said).toEqual(['one:x']);
  });

  it('a chosen voice whose files are gone: the config’s speaks', async () => {
    const a = await start();
    await a.run('speaker get one');
    await a.run('speaker use one');
    await a.k.stop();
    vi.stubEnv(MODELS_ENV, mkdtempSync(join(tmpdir(), 'empty-')));
    const b = await start(a.data);
    await b.say('x');
    await b.k.stop();
    expect(said).toEqual(['cfg:x']);
  });
});
