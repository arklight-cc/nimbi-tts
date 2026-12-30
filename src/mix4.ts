import type { Part } from './speakers.ts';

/** The voice mix4 (2026-12-30): several engines make it, so its folder is shared by their repositories. */
const MIX4 = 'https://huggingface.co/arklight-cc/nimbi-voice-mix4/resolve/main';
export const mix4 = (file: string, bytes: number, sha256: string): Part => ({ path: `mix4/${file}`, url: `${MIX4}/${file}`, bytes, sha256 });
/** What the voice's folder always has: how each engine makes it, and the licence that must go with it. */
export const mix4Always = [
  mix4('voice.json', 554, 'b984c5a3b2362a017cc657ef43ef6c56ae64f1766069ba5185bbac2c4410b63a'),
  mix4('LICENSE.txt', 10_020, '841ec166f293db138d5e0ccacf2aaab71bb0eecdad128af8ab3378708e3259dc'),
];
