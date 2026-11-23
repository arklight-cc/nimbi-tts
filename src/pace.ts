import type { TtsClip, TtsProvider, TtsRequest } from './types.ts';

/** Speaking pace: the configured multiplier, and a little faster or slower by sentence length. */
export type Pace = { scale: number; byLength: boolean };

/**
 * The speed a sentence is read at (2026-11-20: closer to a person's pace). The requested speed (the
 * move's) times scale; with byLength, short replies ("うん。") go faster and long explanations a little slower.
 */
export function pacedSpeed(text: string, speed: number, pace: Pace): number {
  const chars = [...text.replace(/[、。！？!?…‥\s]/g, '')].length;
  const byLength = !pace.byLength ? 0 : chars <= 6 ? 0.1 : chars <= 12 ? 0.05 : chars > 30 ? -0.05 : 0;
  return speed * pace.scale + byLength;
}

/** Applies the pace, before the delivery jitter. */
export class PacedTts implements TtsProvider {
  readonly name: string;

  constructor(
    private readonly inner: TtsProvider,
    private readonly pace: Pace,
  ) {
    this.name = inner.name;
  }

  listVoices: TtsProvider['listVoices'] = (signal) => this.inner.listVoices(signal);

  synth(req: TtsRequest): Promise<TtsClip> {
    return this.inner.synth({ ...req, style: { ...req.style, speed: pacedSpeed(req.text, req.style?.speed ?? 1, this.pace) } });
  }
}
