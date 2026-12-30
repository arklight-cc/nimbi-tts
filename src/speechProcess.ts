import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { TtsError } from './types.ts';

type Message = { type: string; id?: string; pcm?: string; error?: { code?: string; message?: string } };
type Waiting = { chunks: Buffer[]; done: (pcm: Buffer) => void; fail: (e: Error) => void };
export type Running = { child: ChildProcess; ready: Promise<void>; waiting: Map<string, Waiting>; added: Map<string, Promise<unknown>> };

export type SpeechProgram = {
  program: string;
  args: string[];
  /** Files that must be there. */
  needs: string[];
  env?: NodeJS.ProcessEnv;
  /** How long loading the model may take. */
  loadMs: number;
  /** How long one sentence may take. */
  timeoutMs: number;
};

/**
 * A program that speaks, talked to in JSON Lines on its stdin and stdout (speech.cpp's `speech worker` protocol:
 * ready, then for each request chunks of 16-bit mono and an end). It is started by the first sentence and again
 * after it died.
 */
export class SpeechProcess {
  private worker: Running | null = null;
  private last = 0;
  private closed = false;

  constructor(
    private readonly name: string,
    private readonly what: SpeechProgram,
  ) {}

  start(): Running {
    if (this.closed) throw this.err('unavailable', 'speech synthesis was stopped');
    if (this.worker) return this.worker;
    const { program, args, needs, env, loadMs } = this.what;
    for (const f of needs) if (!existsSync(f)) throw this.err('config', `${f} does not exist`);
    const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}) });
    const waiting: Running['waiting'] = new Map();
    let loaded!: () => void;
    let failed!: (e: Error) => void;
    const ready = new Promise<void>((ok, no) => {
      loaded = ok;
      failed = no;
    });
    ready.catch(() => {}); // told to whoever waits for it
    const w: Running = { child, ready, waiting, added: new Map() };
    const dead = (why: string) => {
      clearTimeout(slow);
      if (this.worker === w) this.worker = null;
      const e = this.err('unavailable', why);
      failed(e);
      for (const r of waiting.values()) r.fail(e);
      waiting.clear();
      child.kill();
    };
    const slow = setTimeout(() => dead(`the model did not load within ${loadMs} ms`), loadMs);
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

  request(w: Running, message: Record<string, unknown>, signal?: AbortSignal): Promise<Buffer> {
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
      const timer = setTimeout(() => give(this.err('unavailable', `no speech within ${this.what.timeoutMs} ms`)), this.what.timeoutMs);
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
  within<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return p;
    return new Promise<T>((ok, no) => {
      const abort = () => no(signal.reason as Error);
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort, { once: true });
      p.then(ok, no).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  close(): void {
    this.closed = true;
    const w = this.worker;
    this.worker = null;
    w?.child.kill();
  }

  private err(kind: TtsError['kind'], message: string): TtsError {
    return new TtsError(kind, message, this.name);
  }
}
