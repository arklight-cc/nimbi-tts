import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseSection, z, type CharacterVoiceService } from '@arklight/nimbi-kernel';
import { monoTo48kStereo, pcmMs, silence48kStereo, trimQuiet } from './audio.ts';
import type { TtsProviderConfig } from './config.ts';
import { removeHum } from './hum.ts';
import { DEFAULT_STYLE, TtsError, type TtsClip, type TtsProvider, type TtsRequest, type TtsVoice } from './types.ts';

/** tts.providers.<name>.options for adapter "irodori": what runs on this PC. */
export const irodoriOptionsSchema = z
  .object({
    /** speech.cpp's `speech` program. */
    program: z.string().min(1),
    /** The model file (.gguf), an Irodori-TTS v5 one. */
    model: z.string().min(1),
    /** The audio decoder. The light one is faster and does not hit full scale as `original` does. */
    decoder: z.enum(['original', 'w768-48k', 'w384-48k']).default('w384-48k'),
    /** auto, gpu, cpu, or a name `speech devices` lists. */
    device: z.string().default('auto'),
    /** How long loading the model may take. */
    loadMs: z.number().int().positive().default(60_000),
  })
  .strict();

const manner = z
  .object({
    /** The way of speaking, in words. */
    instructions: z.string(),
    /** The delivery tag put before each sentence, without its brackets. */
    tag: z.string(),
  })
  .partial()
  .strict();

/** The persona's voice.irodori: whose voice, and how to speak. */
export const irodoriVoiceSchema = manner
  .extend({
    /** A recording in the persona's voices folder, by its file name without .wav. */
    voice: z.string().default(''),
    /** The noise each sentence starts from. Unset: another one every time, so no two readings are the same. */
    seed: z.number().int().nonnegative().optional(),
    /** What differs per move (tease, deflate, ...). */
    moves: z.record(manner).default({}),
  })
  .strict();

type Message = { type: string; id?: string; pcm?: string; error?: { code?: string; message?: string } };
type Waiting = { chunks: Buffer[]; done: (pcm: Buffer) => void; fail: (e: Error) => void };
type Worker = { child: ChildProcess; ready: Promise<void>; waiting: Map<string, Waiting>; added: Map<string, Promise<unknown>> };

/**
 * Irodori-TTS through speech.cpp's `speech worker` (JSON Lines on its stdin and stdout). The worker is started by the
 * first sentence and again after it died. It speaks after a recording from the persona.
 */
export class IrodoriProvider implements TtsProvider {
  private readonly options: z.output<typeof irodoriOptionsSchema>;
  private readonly own: z.output<typeof irodoriVoiceSchema>;
  private readonly dir: string | null;
  private worker: Worker | null = null;
  private last = 0;
  private closed = false;

  constructor(
    readonly name: string,
    private readonly cfg: TtsProviderConfig,
    character?: CharacterVoiceService,
  ) {
    this.options = parseSection(irodoriOptionsSchema, cfg.options, `tts.providers.${name}.options`);
    this.own = parseSection(irodoriVoiceSchema, character?.engines.irodori, "the persona's voice.irodori");
    this.dir = character?.recordingsDir ?? null;
  }

  async listVoices(): Promise<TtsVoice[]> {
    return this.recordings().map((id) => ({ id, name: id }));
  }

  async synth(req: TtsRequest): Promise<TtsClip> {
    req.signal?.throwIfAborted();
    const style = { ...DEFAULT_STYLE, ...req.style };
    // square brackets are Irodori's own marks (a delivery tag), so none may come from the text
    const text = req.text.replace(/[[\]]/g, ' ').trim();
    const voice = this.choose(req);
    const manner = { ...this.own, ...(req.move ? this.own.moves[req.move] : undefined) };
    const w = this.start();
    await this.within(w.ready, req.signal);
    await this.within(this.add(w, voice), req.signal);
    const mono = await this.request(
      w,
      {
        type: 'synthesize',
        text: manner.tag ? `[${manner.tag}]${text}` : text,
        voice,
        speed: style.speed,
        ...(manner.instructions ? { instructions: manner.instructions } : {}),
        ...(this.own.seed === undefined ? {} : { seed: this.own.seed }),
      },
      req.signal,
    );
    const samples = new Float64Array(mono.length >> 1);
    for (let i = 0; i < samples.length; i++) samples[i] = mono.readInt16LE(i * 2) / 32768;
    let pcm = monoTo48kStereo(trimQuiet(await removeHum(samples)), style.volume);
    req.signal?.throwIfAborted();
    if (style.prePauseMs > 0) pcm = Buffer.concat([silence48kStereo(style.prePauseMs), pcm]);
    return { pcm48kStereo: pcm, durationMs: pcmMs(pcm) };
  }

  close(): void {
    this.closed = true;
    const w = this.worker;
    this.worker = null;
    w?.child.kill();
  }

  private recordings(): string[] {
    if (!this.dir) return [];
    return readdirSync(this.dir).filter((f) => f.toLowerCase().endsWith('.wav')).map((f) => f.slice(0, -4)).sort();
  }

  /** The config's voice (this PC's own choice) goes before the persona's. */
  private choose(req: TtsRequest): string {
    const voice = req.voice || (req.move && this.cfg.voices[req.move]) || this.cfg.voice || this.own.voice;
    if (!voice) throw this.err('config', 'no voice is chosen (voice.irodori.voice in the persona)');
    if (!this.recordings().includes(voice)) throw this.err('config', `the persona has no recording voices/${voice}.wav`);
    return voice;
  }

  private start(): Worker {
    if (this.closed) throw this.err('unavailable', 'speech synthesis was stopped');
    if (this.worker) return this.worker;
    const { program, model, decoder, device } = this.options;
    for (const f of [program, model]) if (!existsSync(f)) throw this.err('config', `${f} does not exist`);
    const child = spawn(program, ['worker', model, '--codec-decoder', decoder, '--device', device], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const waiting: Worker['waiting'] = new Map();
    let loaded!: () => void;
    let failed!: (e: Error) => void;
    const ready = new Promise<void>((ok, no) => {
      loaded = ok;
      failed = no;
    });
    ready.catch(() => {}); // told to whoever waits for it
    const w: Worker = { child, ready, waiting, added: new Map() };
    const dead = (why: string) => {
      clearTimeout(slow);
      if (this.worker === w) this.worker = null;
      const e = this.err('unavailable', why);
      failed(e);
      for (const r of waiting.values()) r.fail(e);
      waiting.clear();
      child.kill();
    };
    const slow = setTimeout(() => dead(`the model did not load within ${this.options.loadMs} ms`), this.options.loadMs);
    child.on('error', (e) => dead(`could not start ${program}: ${e.message}`));
    child.on('exit', (code) => dead(`the speech program ended (${code ?? 'killed'})`));
    child.stdin!.on('error', () => {}); // its exit says it
    createInterface({ input: child.stdout! }).on('line', (line) => {
      let m: Message;
      try {
        m = JSON.parse(line) as Message;
      } catch {
        return dead('the speech program answered with something unreadable');
      }
      if (m.type === 'ready') {
        clearTimeout(slow);
        return loaded();
      }
      if (m.type === 'fatal') return dead(m.error?.message ?? 'the model could not be loaded');
      const r = m.id === undefined ? undefined : waiting.get(m.id);
      if (!r || m.type === 'progress') return;
      if (m.type === 'chunk') return void r.chunks.push(Buffer.from(m.pcm ?? '', 'base64'));
      waiting.delete(m.id!);
      if (m.type === 'end') r.done(Buffer.concat(r.chunks));
      else r.fail(this.err('bad_response', m.error?.message ?? m.type));
    });
    return (this.worker = w);
  }

  /** Gives the worker a recording, once. */
  private add(w: Worker, voice: string): Promise<unknown> {
    let p = w.added.get(voice);
    if (!p) {
      p = this.request(w, { type: 'add_voice', name: voice, path: join(this.dir!, `${voice}.wav`) });
      w.added.set(voice, p);
      p.catch(() => w.added.delete(voice));
    }
    return p;
  }

  private request(w: Worker, message: Record<string, unknown>, signal?: AbortSignal): Promise<Buffer> {
    const id = String(++this.last);
    const send = (m: Record<string, unknown>) => w.child.stdin!.write(`${JSON.stringify({ ...m, id })}\n`);
    return new Promise<Buffer>((ok, no) => {
      if (this.worker !== w) return no(this.err('unavailable', 'the speech program ended'));
      const end = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      };
      const give = (e: Error) => {
        w.waiting.delete(id);
        end();
        send({ type: 'cancel' });
        no(e);
      };
      const abort = () => give(signal!.reason as Error); // cancelled by a barge-in: pass it on
      const timer = setTimeout(() => give(this.err('unavailable', `no speech within ${this.cfg.timeoutMs} ms`)), this.cfg.timeoutMs);
      w.waiting.set(id, {
        chunks: [],
        done: (pcm) => (end(), ok(pcm)),
        fail: (e) => (end(), no(e)),
      });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) return abort();
      send(message);
    });
  }

  /** Waits for something shared, which goes on when this sentence is cancelled. */
  private within<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return p;
    return new Promise<T>((ok, no) => {
      const abort = () => no(signal.reason as Error);
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort, { once: true });
      p.then(ok, no).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  private err(kind: TtsError['kind'], message: string): TtsError {
    return new TtsError(kind, message, this.name);
  }
}
