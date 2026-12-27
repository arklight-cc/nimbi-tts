import { TtsError, type TtsClip, type TtsProvider, type TtsRequest } from './types.ts';

/** How long the other engine keeps speaking before the first is tried again (so she does not change voice back and forth). */
const REST_MS = 60_000;

/** Another engine speaks when the configured one cannot (not installed, not running). */
export class FallbackTts implements TtsProvider {
  readonly name: string;
  private restUntil = 0;

  constructor(
    private readonly first: TtsProvider,
    private readonly second: TtsProvider,
    private readonly warn: (msg: string) => void = () => {},
    private readonly now: () => number = () => performance.now(),
  ) {
    this.name = first.name;
  }

  listVoices: TtsProvider['listVoices'] = (signal) => this.first.listVoices(signal);

  async synth(req: TtsRequest): Promise<TtsClip> {
    if (this.now() >= this.restUntil) {
      try {
        return await this.first.synth(req);
      } catch (e) {
        if (!(e instanceof TtsError) || e.kind === 'bad_response') throw e;
        this.restUntil = this.now() + REST_MS;
        this.warn(`${this.first.name} cannot speak (${e.message}); ${this.second.name} speaks for now`);
      }
    }
    // a voice asked for by id is the first engine's
    return this.second.synth({ ...req, voice: undefined });
  }
}
