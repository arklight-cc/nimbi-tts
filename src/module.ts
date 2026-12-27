import { parseSection, type ModuleContext, type NimbiModule, type TtsService, type TtsVoice } from '@arklight/nimbi-kernel';
import { ttsConfigSchema, type TtsJitterConfig } from './config.ts';
import { TtsRegistry } from './registry.ts';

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
 * the amount of jitter; both last until the core stops.
 */
export class TtsModule implements NimbiModule {
  readonly id = 'tts';
  readonly configSection = 'tts';
  readonly provides = ['tts'];
  /** Whose voice it is, when the persona says so. */
  readonly wants = ['characterVoice'];
  private registry: TtsRegistry | null = null;

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(ttsConfigSchema, ctx.config, 'tts');
    // changed in place by the jitter command (the voice reads it at every synthesis)
    const jitter: TtsJitterConfig = { ...cfg.jitter };
    let jitterName = 'the config';
    const character = ctx.services.has('characterVoice') ? ctx.services.get('characterVoice') : undefined;
    this.registry = new TtsRegistry(cfg, character, (m) => ctx.log.warn(m));
    let inner;
    try {
      inner = this.registry.voice(jitter);
    } catch (e) {
      ctx.log.warn(`speech synthesis is off: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const engine = inner;
    const chosen = { id: '', name: 'the configured voice' };
    let voices: TtsVoice[] | null = null;
    const voice: TtsService = {
      name: engine.name,
      listVoices: (signal) => engine.listVoices(signal),
      synth: (req) => engine.synth(chosen.id ? { ...req, voice: chosen.id } : req),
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
        voices ??= await engine.listVoices();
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
    this.registry?.close();
    this.registry = null;
  }
}
