import { parseSection, type ModuleContext, type NimbiModule, type TtsService, type TtsVoice } from '@arklight/nimbi-kernel';
import { ttsConfigSchema, ttsProviderSchema, type TtsJitterConfig } from './config.ts';
import { TtsRegistry } from './registry.ts';
import { SpeakerFiles, speakers, type Speaker } from './speakers.ts';
import type { TtsProvider } from './types.ts';

/** Ready-made amounts of delivery jitter, to compare by ear (the jitter command). */
export const JITTER_LEVELS: Record<string, TtsJitterConfig> = {
  off: { speed: 0, pitch: 0, intonation: 0, dynamics: 0 },
  small: { speed: 0.04, pitch: 0.01, intonation: 0.08, dynamics: 0.15 },
  medium: { speed: 0.08, pitch: 0.03, intonation: 0.2, dynamics: 0.4 },
  large: { speed: 0.12, pitch: 0.05, intonation: 0.35, dynamics: 0.7 },
};

/**
 * Provides the `tts` service: the configured engine with the speaking pace and delivery jitter on top.
 * Commands: `voice` switches the voice for everything she says (it wins over the voices per move), `jitter`
 * the amount of jitter; both last until the core stops. `speaker` downloads and chooses one of the voices the
 * engines offer, which is kept (state) and goes before the config's engine.
 */
export class TtsModule implements NimbiModule {
  readonly id = 'tts';
  readonly configSection = 'tts';
  readonly provides = ['tts'];
  /** Whose voice it is, when the persona says so. */
  readonly wants = ['characterVoice'];
  private registry: TtsRegistry | null = null;
  private files: SpeakerFiles | null = null;

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(ttsConfigSchema, ctx.config, 'tts');
    // changed in place by the jitter command (the voice reads it at every synthesis)
    const jitter: TtsJitterConfig = { ...cfg.jitter };
    let jitterName = 'the config';
    const character = ctx.services.has('characterVoice') ? ctx.services.get('characterVoice') : undefined;
    const files = (this.files = new SpeakerFiles());

    /** The engine she speaks with: the voice chosen with `speaker`, else the config's. */
    const make = (speaker?: Speaker): TtsProvider => {
      const over = speaker && {
        providers: { ...cfg.providers, [speaker.id]: ttsProviderSchema.parse({ adapter: speaker.adapter, speed: 1, options: speaker.options(files.dir) }) },
        active: speaker.id,
        fallback: cfg.fallback || cfg.active,
      };
      const registry = new TtsRegistry({ ...cfg, ...over }, character, (m) => ctx.log.warn(m));
      const made = registry.voice(jitter);
      this.registry = registry;
      return made;
    };
    let speaker = speakers().find((s) => s.id === ctx.state.get<string>('speaker'));
    if (speaker && !files.installed(speaker)) {
      ctx.log.warn(`the voice ${speaker.id} is not downloaded; the config's speaks`);
      speaker = undefined;
    }
    let engine: TtsProvider | null = null;
    try {
      engine = make(speaker);
      if (speaker) {
        const { id } = speaker;
        // loaded ahead, so her first sentence does not wait for it
        this.registry!.provider(id).prepare!().catch((e: Error) => ctx.log.warn(`the voice ${id} did not load: ${e.message}`));
      }
    } catch (e) {
      ctx.log.warn(`speech synthesis is off: ${e instanceof Error ? e.message : String(e)}`);
    }
    const chosen = { id: '', name: 'the configured voice' };
    let voices: TtsVoice[] | null = null;

    let changing = false;
    /** Changes the engine: the old one ends first (both may not fit in the GPU's memory). A new one that cannot load is not kept. */
    const use = async (next: Speaker | undefined): Promise<void> => {
      if (changing) throw new Error('the voice is being changed already');
      changing = true;
      const before = speaker;
      const turn = (to: Speaker | undefined) => {
        this.registry?.close();
        engine = make(to);
        speaker = to;
        voices = null;
        chosen.id = '';
        chosen.name = 'the configured voice';
      };
      try {
        turn(next);
        if (next) await this.registry!.provider(next.id).prepare!();
        ctx.state.set('speaker', next?.id ?? '');
      } catch (e) {
        turn(before);
        throw e;
      } finally {
        changing = false;
      }
    };
    ctx.commands.register({
      name: 'speaker',
      usage: 'speaker [get <id> | use <id> | use default]',
      summary: 'list the voices that can be downloaded, download one, or speak with one',
      description: 'The voice chosen here is kept after a restart and goes before the engine in the config; `speaker use default` goes back to the config.',
      options: [{ name: 'json', summary: 'the list as one JSON line' }],
      permission: 'control',
      run: async ({ args, opts, out }) => {
        const [what, id] = args;
        if (!what) {
          const rows = speakers().map((s) => {
            const p = files.progress(s);
            return {
              id: s.id,
              engine: s.engine,
              installed: files.installed(s),
              missing: files.missing(s),
              now: s === speaker,
              ...(p ? { busy: p.installing ? 'install' : p.started ? 'download' : 'waiting', percent: p.total ? Math.floor((p.got / p.total) * 100) : 0 } : {}),
            };
          });
          if (opts.json) return void out(JSON.stringify(rows));
          for (const r of rows) {
            const state = r.busy ? (r.busy === 'download' ? `${r.busy} ${r.percent}%` : r.busy) : r.installed ? 'ready' : `${Math.ceil(r.missing / 1e6)} MB to download`;
            out(`${r.now ? '*' : ' '} ${r.id.padEnd(20)} ${r.engine.padEnd(18)} ${state}`);
          }
          return void out(speaker ? '' : `the config's engine speaks${cfg.active ? ` (${cfg.active})` : ''}`);
        }
        if ((what !== 'get' && what !== 'use') || !id) throw new Error('wants get <id>, use <id> or use default');
        if (what === 'use' && id === 'default') {
          if (!cfg.active) throw new Error('tts.active is not set in the config');
          await use(undefined);
          return void out(`the config's engine speaks (${cfg.active})`);
        }
        const s = speakers().find((x) => x.id === id);
        if (!s) throw new Error(`there is no "${id}" (there are ${speakers().map((x) => x.id).join(', ')})`);
        if (what === 'get') {
          let shown = '';
          await files.get(s, (p) => {
            const line = p.installing ? 'installing the Python parts' : `${Math.floor((p.got / p.total) * 10) * 10}%`;
            if (line !== shown) out((shown = line));
          });
          return void out(`${s.id} is ready`);
        }
        if (!files.installed(s)) throw new Error(`${s.id} is not downloaded (speaker get ${s.id})`);
        await use(s);
        out(`${s.id} speaks`);
        if (!ctx.services.has('tts')) out('nimbi had no voice when it started: restart it to hear this one');
      },
    });
    if (!engine) return;
    const first = engine;
    const voice: TtsService = {
      get name() {
        return (engine ?? first).name;
      },
      listVoices: (signal) => (engine ?? first).listVoices(signal),
      synth: (req) => (engine ?? first).synth(chosen.id ? { ...req, voice: chosen.id } : req),
    };
    ctx.services.provide('tts', voice);
    ctx.log.info(`speech synthesis: ${voice.name}`);

    ctx.commands.register({
      name: 'voice',
      usage: 'voice [<id or part of a name> | default]',
      summary: 'switch her voice (style); without one, list the voices',
      description: 'The voice chosen here wins over the voices per move until the core stops. `voice default` goes back to the config.',
      permission: 'control',
      run: async ({ args, out }) => {
        const query = args.join(' ').trim();
        voices ??= await voice.listVoices();
        const line = (v: TtsVoice) => `  ${v.id}  ${v.name}`;
        if (!query) {
          out(`voices (now: ${chosen.name})`);
          for (const v of voices) out(line(v));
          return;
        }
        if (query === 'default') {
          chosen.id = '';
          chosen.name = 'the configured voice';
          return void out('back to the configured voice');
        }
        const hits = voices.filter((v) => v.id === query || v.name.includes(query));
        const exact = hits.find((v) => v.id === query) ?? (hits.length === 1 ? hits[0] : undefined);
        if (!exact) {
          out(hits.length ? 'more than one fits:' : `none fits "${query}"; the voices:`);
          for (const v of hits.length ? hits : voices) out(line(v));
          return 1;
        }
        chosen.id = exact.id;
        chosen.name = exact.name;
        out(`voice: ${exact.name} (voice default goes back)`);
      },
    });
    ctx.commands.register({
      name: 'jitter',
      usage: `jitter [${Object.keys(JITTER_LEVELS).join(' | ')} | default]`,
      summary: 'show or switch how much her delivery varies (compare with say -n 3 <text>)',
      permission: 'control',
      run: ({ args, out }) => {
        const level = args[0];
        const show = () => `jitter: ${jitterName} (speed ±${jitter.speed}, pitch ±${jitter.pitch}, intonation ±${jitter.intonation}, dynamics ±${jitter.dynamics})`;
        if (level === undefined) return void out(show());
        const amount = level === 'default' ? cfg.jitter : JITTER_LEVELS[level];
        if (!amount) throw new Error(`wants one of ${Object.keys(JITTER_LEVELS).join(', ')} or default, got "${level}"`);
        Object.assign(jitter, amount);
        jitterName = level === 'default' ? 'the config' : level;
        out(show());
      },
    });
  }

  async stop(): Promise<void> {
    this.files?.stop();
    this.registry?.close();
    this.registry = null;
  }
}
