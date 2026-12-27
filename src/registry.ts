import type { CharacterVoiceService } from '@arklight/nimbi-kernel';
import type { TtsConfig, TtsJitterConfig, TtsProviderConfig } from './config.ts';
import { FallbackTts } from './fallback.ts';
import { IrodoriProvider } from './irodori.ts';
import { JitterTts } from './jitter.ts';
import { PacedTts } from './pace.ts';
import { TtsError, type TtsProvider } from './types.ts';
import { VoicevoxProvider } from './voicevox.ts';

export type TtsAdapterFactory = (name: string, cfg: TtsProviderConfig, character?: CharacterVoiceService) => TtsProvider;

const adapters = new Map<string, TtsAdapterFactory>();

/**
 * Adds a kind of speech engine.
 * Supporting a new engine means writing one class that implements TtsProvider and registering it here.
 */
export function registerTtsAdapter(adapter: string, factory: TtsAdapterFactory): void {
  adapters.set(adapter, factory);
}

registerTtsAdapter('voicevox', (name, cfg, character) => new VoicevoxProvider(name, cfg, character));
registerTtsAdapter('irodori', (name, cfg, character) => new IrodoriProvider(name, cfg, character));

export class TtsRegistry {
  private readonly cache = new Map<string, TtsProvider>();
  constructor(
    private readonly cfg: TtsConfig,
    /** How the character sounds, from her persona. */
    private readonly character?: CharacterVoiceService,
    private readonly warn: (msg: string) => void = () => {},
  ) {}

  names(): string[] {
    return Object.keys(this.cfg.providers);
  }

  provider(name: string): TtsProvider {
    const hit = this.cache.get(name);
    if (hit) return hit;
    const pc = this.cfg.providers[name];
    if (!pc) throw new TtsError('config', `tts.providers.${name} does not exist`, name);
    const factory = adapters.get(pc.adapter);
    if (!factory) {
      throw new TtsError('config', `adapter "${pc.adapter}" is not supported (supported: ${[...adapters.keys()].join(', ')})`, name);
    }
    const made = factory(name, pc, this.character);
    this.cache.set(name, made);
    return made;
  }

  /**
   * The voice used in conversation: the configured engine with the speaking pace and delivery jitter on top.
   * jitter: the amount (read at every synthesis, so it may be changed in place). For measuring, call the bare engine with active().
   */
  voice(jitter: TtsJitterConfig = this.cfg.jitter): TtsProvider {
    const { active, fallback } = this.cfg;
    const spoken = (engine: TtsProvider, name: string) =>
      new PacedTts(new JitterTts(engine, jitter), { scale: this.cfg.providers[name]?.speed ?? this.cfg.speed, byLength: this.cfg.speedByLength });
    if (!active || !fallback || fallback === active) return spoken(this.active(), active);
    const second = spoken(this.provider(fallback), fallback);
    let first;
    try {
      first = spoken(this.active(), active);
    } catch (e) {
      this.warn(`${active} cannot be used (${e instanceof Error ? e.message : String(e)}); ${fallback} speaks instead`);
      return second;
    }
    return new FallbackTts(first, second, this.warn);
  }

  /** Ends what the engines run. */
  close(): void {
    for (const p of this.cache.values()) p.close?.();
    this.cache.clear();
  }

  /** The configured engine, bare. */
  active(): TtsProvider {
    if (!this.cfg.active) throw new TtsError('config', 'tts.active is not set', 'tts');
    return this.provider(this.cfg.active);
  }
}
