// Stands in for `speech worker`: the same protocol, a tone for speech. Texts steer it: "die" ends it, "slow" never answers.
import { createInterface } from 'node:readline';
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
send({ type: 'ready', protocol: 4 });
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  process.stderr.write(line);
  if (m.type === 'add_voice') return send({ type: 'end', id: m.id });
  if (m.type === 'cancel') return send({ type: 'cancelled', id: m.id });
  if (m.text.includes('die')) process.exit(3);
  if (m.text.includes('slow')) return;
  if (m.text.includes('refuse')) return send({ type: 'error', id: m.id, error: { code: 'x', message: 'refused' } });
  const pcm = Buffer.alloc(4800 * 2);
  for (let i = 0; i < 4800; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin((i * 2 * Math.PI * 300) / 48000)), i * 2);
  for (const part of [pcm.subarray(0, 4800), pcm.subarray(4800)]) send({ type: 'chunk', id: m.id, seq: 0, pcm: part.toString('base64') });
  send({ type: 'end', id: m.id, stop: 'complete' });
});
