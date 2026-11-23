import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel } from '@arklight/nimbi-kernel';
import { describe, expect, it } from 'vitest';
import { TtsModule } from '../src/index.ts';

const kernel = (config: Record<string, unknown>) => new Kernel({ config, dataRoot: mkdtempSync(join(tmpdir(), 'mod-')) });
const warned = (k: Kernel, text: string) => k.logs.recent().some((r) => r.level === 'warn' && r.msg.includes(text));

describe('the tts module', () => {
  it('provides the configured engine as `tts` (nothing is contacted until it speaks)', async () => {
    const k = kernel({ tts: { active: 'aivis', providers: { aivis: { preset: 'aivisspeech' } } } }).add(new TtsModule());
    await k.start();
    expect(k.services.get('tts').name).toBe('aivis');
    await k.stop();
  });

  it('without an engine: provides nothing and says why', async () => {
    const k = kernel({}).add(new TtsModule());
    await k.start();
    expect(k.services.has('tts')).toBe(false);
    expect(warned(k, 'tts.active is not set')).toBe(true);
    await k.stop();
  });
});
