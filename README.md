# nimbi-tts

Speech synthesis: the part every engine shares (which one speaks, pace, jitter, another engine stepping in, downloading
voices). Each engine is a repository of its own that adds itself when it is listed in `[kernel] packages`:

| Package | Engine |
|---|---|
| `nimbi-tts-voicevox` | AivisSpeech, VOICEVOX |
| `nimbi-tts-irodori` | Irodori-TTS (through speech.cpp) |
| `nimbi-tts-stylebert` | Style-Bert-VITS2 (in Python) |
| `nimbi-tts-chibi` | chibi-tts (on the CPU) |

Whose voice it is comes from the persona (`voice` in its `persona.json`); where the engine is comes from the config:

```toml
[tts]
active = "irodori"
fallback = "aivis"          # speaks when the active one cannot

[tts.providers.irodori]     # what goes here is in the engine's README
adapter = "irodori"
```

`speaker` lists the voices the engines can download, `speaker get <id>` downloads one, `speaker use <id>` speaks with it
from then on (`speaker use default`: the config's again). They are kept in the shared models folder.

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
