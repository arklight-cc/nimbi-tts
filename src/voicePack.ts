import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** A voice's own folder has a voice.json: by engine, how that engine makes this voice (each checks its own part). */
export function voicePack(dir: string): Record<string, unknown> {
  const file = join(dir, 'voice.json');
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
