import type { TtsErrorKind, TtsService, TtsStyle } from '@arklight/nimbi-kernel';

export type { TtsClip, TtsErrorKind, TtsRequest, TtsStyle, TtsVoice } from '@arklight/nimbi-kernel';

/** A speech engine. The shape is the kernel's `tts` service, so anything here can be provided as it. */
export type TtsProvider = TtsService & {
  /** Loads what it needs ahead of the first sentence. */
  prepare?(): Promise<void>;
  /** Ends what the engine runs (its own program), when the module stops. */
  close?(): void;
};

export const DEFAULT_STYLE: TtsStyle = { speed: 1, pitch: 0, intonation: 1, dynamics: 1, volume: 1, prePauseMs: 0 };

export class TtsError extends Error {
  constructor(
    readonly kind: TtsErrorKind,
    message: string,
    readonly provider: string,
  ) {
    super(message);
    this.name = 'TtsError';
  }
}
