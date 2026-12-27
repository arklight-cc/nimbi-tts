# nimbi-tts

Speech synthesis: VOICEVOX-compatible engines (AivisSpeech, VOICEVOX) and Irodori-TTS (through speech.cpp), with jitter.

Whose voice it is comes from the persona (`voice` in its `persona.json`); where the engine is comes from the config:

```toml
[tts]
active = "irodori"
fallback = "aivis"          # speaks when the active one cannot

[tts.providers.irodori]
adapter = "irodori"
[tts.providers.irodori.options]
program = "C:/path/to/speech.exe"
model = "C:/path/to/Irodori-TTS-1.3B-PDD-4step-v5-Q8_0.gguf"

[tts.providers.aivis]
preset = "aivisspeech"
```

```json
"voice": {
  "aivisspeech": { "voice": "888753760", "voices": { "deflate": "888753765" } },
  "irodori": { "voice": "calm", "instructions": "...", "tag": "light, conversational", "moves": { "tease": { "tag": "playful" } } }
}
```

Irodori speaks after a recording: `calm` is `voices/calm.wav` in the persona. Use only a voice you made or whose
owner agreed. A `voice` in the config goes before the persona's, on that PC.

A module of nimbi. It depends only on the kernel (`@arklight/nimbi-kernel`), which is expected next to this folder (`../nimbi-kernel`) during development.

```
pnpm install
pnpm test
```

## License

nimbi-tts is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General
Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option)
any later version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the
implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE).

If you run a changed version for others to use over a network (a bot, a service), you must offer them its source
(the license's section 13).
