/**
 * The voices nimbi can fetch and speak with, whatever the persona and the config say (2026-12-30, asked for by the
 * owner: each selectable, each downloadable from the desktop). Each engine's package adds its own.
 * Everything is kept under modelsDir('tts') and fetched only when it is missing.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { modelsDir } from '@arklight/nimbi-kernel';

/** One file (or a zip, unpacked into the folder `path`). */
export type Part = { path: string; url: string; bytes: number; sha256: string; unzip?: true };

export type Python = { env: string; requirements: string; bytes: number };

export type Speaker = {
  id: string;
  /** The engine that makes it. */
  engine: string;
  adapter: string;
  parts: Part[];
  /** Also needs Python with the packages of a requirements file, made in the folder `env`: about what it downloads. */
  python?: Python;
  /** The provider's options, with everything in the folder `dir`. */
  options: (dir: string) => Record<string, unknown>;
};

/** uv, which makes a Python environment. */
const uv: Part = {
  path: 'uv-0.10.7',
  url: 'https://github.com/astral-sh/uv/releases/download/0.10.7/uv-x86_64-pc-windows-msvc.zip',
  bytes: 22_209_950,
  sha256: '8881afb877996a1373a12e816395122a8d39a3ac06cd066272acdb49510cf0fe',
  unzip: true,
};

const known: Speaker[] = [];
/** Adds voices to choose from. Each engine adds its own when its package is loaded. */
export function registerSpeakers(...add: Speaker[]): void {
  for (const s of add) {
    const i = known.findIndex((k) => k.id === s.id);
    if (i < 0) known.push(s);
    else known[i] = s;
  }
}
export const speakers = (): readonly Speaker[] => known;

/** What a download is doing: waiting for its turn, how much of it is there, or that the Python parts are being installed (no amount known). */
export type Progress = { started: boolean; got: number; total: number; installing: boolean };

/** Fetches and keeps the voices' files. Downloads go one after another, so what two voices share is fetched once. */
export class SpeakerFiles {
  readonly dir: string;
  private readonly now = new Map<string, Progress>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly ending = new AbortController();

  constructor(
    dir = modelsDir('tts'),
    private readonly fetching: typeof fetch = fetch,
  ) {
    this.dir = dir;
  }

  private have(p: Part): boolean {
    const f = join(this.dir, p.path);
    return existsSync(f) && (p.unzip === true || statSync(f).size === p.bytes);
  }
  private pythonReady(p: Python): boolean {
    const done = join(this.dir, p.env, '.installed');
    return existsSync(done) && readFileSync(done, 'utf8') === wanted(p);
  }

  installed(s: Speaker): boolean {
    return s.parts.every((p) => this.have(p)) && (!s.python || this.pythonReady(s.python));
  }
  /** What is still to download, in bytes. */
  missing(s: Speaker): number {
    return this.lacking(s).reduce((n, p) => n + p.bytes, 0) + (s.python && !this.pythonReady(s.python) ? s.python.bytes : 0);
  }
  private lacking(s: Speaker): Part[] {
    const all = s.python && !this.pythonReady(s.python) ? [...s.parts, uv] : s.parts;
    return all.filter((p) => !this.have(p));
  }
  progress(s: Speaker): Progress | null {
    return this.now.get(s.id) ?? null;
  }

  /** Downloads what is missing. It goes on when whoever asked goes away; stop() ends it. */
  get(s: Speaker, tell: (p: Progress) => void = () => {}): Promise<void> {
    if (this.now.has(s.id)) return Promise.reject(new Error(`${s.id} is being downloaded already`));
    if (process.platform !== 'win32' && (s.python || s.parts.some((p) => p.unzip))) return Promise.reject(new Error(`${s.id} can be downloaded on Windows only`));
    const p: Progress = { started: false, got: 0, total: 0, installing: false };
    this.now.set(s.id, p);
    const run = async () => {
      try {
        p.started = true;
        const todo = this.lacking(s);
        p.total = todo.reduce((n, x) => n + x.bytes, 0);
        for (const part of todo) {
          await this.fetchPart(part, (n) => {
            p.got += n;
            tell(p);
          });
        }
        if (s.python && !this.pythonReady(s.python)) {
          p.installing = true;
          tell(p);
          await this.installPython(s.python);
        }
      } finally {
        this.now.delete(s.id);
      }
    };
    const mine = this.queue.then(run);
    this.queue = mine.catch(() => {});
    return mine;
  }

  stop(): void {
    this.ending.abort(new Error('nimbi is stopping'));
  }

  private async fetchPart(part: Part, more: (bytes: number) => void): Promise<void> {
    const { signal } = this.ending;
    signal.throwIfAborted();
    const dest = join(this.dir, part.path);
    const file = `${dest}.part`;
    mkdirSync(dirname(dest), { recursive: true });
    const res = await this.fetching(part.url, { signal });
    if (!res.ok || !res.body) throw new Error(`could not download ${part.url}: HTTP ${res.status}`);
    const hash = createHash('sha256');
    const count = new Transform({
      transform(chunk: Buffer, _enc, done) {
        hash.update(chunk);
        more(chunk.length);
        done(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), count, createWriteStream(file), { signal });
      if (hash.digest('hex') !== part.sha256) throw new Error(`${part.url} is not the file expected (its SHA-256 differs)`);
      if (!part.unzip) return renameSync(file, dest);
      // unpacked beside and renamed, so a stopped download is never taken for a finished one
      const beside = `${dest}.new`;
      rmSync(beside, { recursive: true, force: true });
      mkdirSync(beside);
      await run(join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', beside], signal);
      renameSync(beside, dest);
    } finally {
      rmSync(file, { force: true });
    }
  }

  private async installPython(p: Python): Promise<void> {
    const { signal } = this.ending;
    const env = join(this.dir, p.env);
    const exe = join(this.dir, uv.path, 'uv.exe');
    // its own Python too, not one that happens to be on this PC
    const own = { UV_PYTHON_INSTALL_DIR: join(this.dir, 'python'), UV_PYTHON_PREFERENCE: 'only-managed' };
    await run(exe, ['venv', '--clear', '--python', '3.10', env], signal, own);
    // every version is written out in the list, so where a package comes from may differ (PyTorch has its own index)
    await run(exe, ['pip', 'install', '--index-strategy', 'unsafe-best-match', '--python', join(env, 'Scripts', 'python.exe'), '-r', p.requirements], signal, own);
    writeFileSync(join(env, '.installed'), wanted(p));
  }
}

/** The list of Python parts, to install them again when it changes. */
const wanted = (p: Python) => createHash('sha256').update(readFileSync(p.requirements, 'utf8').replaceAll('\r\n', '\n')).digest('hex');

function run(program: string, args: string[], signal: AbortSignal, env: Record<string, string> = {}): Promise<void> {
  return new Promise((ok, no) => {
    const child = spawn(program, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, signal, env: { ...process.env, ...env } });
    let said = '';
    child.stderr.on('data', (d: Buffer) => (said = (said + d.toString()).slice(-2000)));
    child.on('error', no);
    child.on('exit', (code) => (code === 0 ? ok() : no(new Error(`${program} failed (${code ?? 'killed'}): ${said.trim()}`))));
  });
}
