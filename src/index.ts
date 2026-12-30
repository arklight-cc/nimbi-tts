import type { ModuleCatalog } from '@arklight/nimbi-kernel';
import { TtsModule } from './module.ts';

export * from './config.ts';
export * from './types.ts';
export * from './audio.ts';
export * from './registry.ts';
export * from './jitter.ts';
export * from './pace.ts';
export * from './fallback.ts';
export * from './speakers.ts';
export * from './mix4.ts';
export * from './speechProcess.ts';
export * from './voicePack.ts';
export * from './module.ts';

/** The modules this package offers to `nimbi run` (the kernel's [kernel] packages). */
export const nimbiModules: ModuleCatalog = {
  'tts': () => new TtsModule(),
};
