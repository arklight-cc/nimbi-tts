import { parseSection, type ModuleContext, type NimbiModule } from '@arklight/nimbi-kernel';
import { ttsConfigSchema } from './config.ts';
import { TtsRegistry } from './registry.ts';

/** Provides the `tts` service: the configured engine with delivery jitter on top. */
export class TtsModule implements NimbiModule {
  readonly id = 'tts';
  readonly configSection = 'tts';
  readonly provides = ['tts'];
  readonly needs = [];

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(ttsConfigSchema, ctx.config, 'tts');
    let voice;
    try {
      voice = new TtsRegistry(cfg).voice();
    } catch (e) {
      ctx.log.warn(`speech synthesis is off: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    ctx.services.provide('tts', voice);
    ctx.log.info(`speech synthesis: ${voice.name}`);
  }

  async stop(): Promise<void> {}
}
