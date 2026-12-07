// Dictation: record from this Mac's microphone with ffmpeg and transcribe locally with whisper.cpp.
// Neither the sound nor this transcription leaves the machine, and the sandbox has no way to reach any
// of this. (The optional correction step in correct.js is separate, and off unless you set it up.)
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { whisperPrompt } from './vocab.js';

const DEFAULT_MODEL = 'ggml-small.en.bin';
const RATE = 16000;
const MAX_SECONDS = 180;       // a forgotten recording stops itself
const CHUNK_SECONDS = 20;      // live text settles a stretch once it grows past this

export function wavFromPcm(pcm, rate = RATE) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const which = b => [...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin']
  .map(d => path.join(d, b)).find(p => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } });

// whisper prints markers such as [BLANK_AUDIO] or (silence) when nothing was said.
export const cleanTranscript = s => String(s).replace(/\[[\d:. ->]+\]|\[[A-Z_ ]+\]|\((?:[a-z ]+)\)/g, ' ').replace(/\s+/g, ' ').trim();

// A prompt can make whisper invent speech from silence, usually one word over and over.
export const looped = s => /(?:^|\s)(\S+)(?:\s+\1){3,}(?=\s|$)/i.test(s);

// whisper copies the style of its prompt, and after a list it tends to start in lower case. Put the
// capital back, unless the first word is one of the names.
export function capitalise(text, prompt) {
  const first = /^[a-z]+(?=$|[\s,.!?])/.exec(text)?.[0];
  return !first || prompt.split(/[\s,:]+/).some(w => w.replace(/\.$/, '') === first) ? text : first[0].toUpperCase() + text.slice(1);
}

// Digital silence (a muted microphone). Real rooms are louder than this.
const silent = wav => { for (let i = 44; i + 1 < wav.length; i += 2) if (Math.abs(wav.readInt16LE(i)) > 100) return false; return true; };

export function createVoice({ config, modelsDir, vocabulary, ffmpeg = process.env.IRONHARNESS_FFMPEG || 'ffmpeg' }) {
  let rec = null;

  // Only a local whisper.cpp model file counts; older settings may name a cloud model here.
  const modelFile = c => path.join(modelsDir, /^ggml-[\w.-]+\.bin$/.test(c.model) ? c.model : DEFAULT_MODEL);

  /** What's missing before dictation can work, or null. */
  function problem() {
    if (!which(ffmpeg) && !fs.existsSync(ffmpeg)) return 'ffmpeg is not installed: brew install ffmpeg';
    const c = config();
    if (c.command) return null;
    if (!which('whisper-cli')) return 'whisper.cpp is not installed: brew install whisper-cpp';
    if (!fs.existsSync(modelFile(c))) return 'speech model missing: run `ih voice-setup`';
    return null;
  }

  // Names to expect, as whisper's initial prompt. It only helps spelling, so failing is not an error.
  function expected() {
    if (config().vocabulary === false) return '';
    try { return whisperPrompt(vocabulary?.() || []); } catch { return ''; }
  }

  async function transcribe(wav, prompt = '') {
    const c = config();
    if (!c.command && silent(wav)) return '';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-voice-'));
    const file = path.join(dir, 'speech.wav');
    fs.writeFileSync(file, wav, { mode: 0o600 });
    // A custom command gets the WAV path in place of {wav}; the default runs whisper.cpp.
    const [bin, args] = c.command
      ? ['/bin/sh', ['-c', c.command.includes('{wav}') ? c.command.split('{wav}').join('"$0"') : `${c.command} "$0"`, file]]
      : [which('whisper-cli'), ['-m', modelFile(c), '-nt', '-np', ...(c.language ? ['-l', c.language] : []), ...(prompt ? ['--prompt', prompt] : []), '-f', file]];
    try {
      const out = await new Promise((res, rej) => execFile(bin, args, { timeout: 120_000, maxBuffer: 4e6 },
        (e, so, se) => e ? rej(new Error(`transcription failed: ${(se || e.message).trim().split('\n').pop()}`)) : res(so)));
      const text = cleanTranscript(out);
      if (!prompt) return text;
      return looped(text) || /^glossary\b/i.test(text) ? await transcribe(wav) : capitalise(text, prompt);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  const pcm = r => Buffer.concat(r.chunks);

  /** Where to cut a long stretch: the quietest moment in its last few seconds, so words stay whole. */
  function pause(audio) {
    const step = RATE / 5 * 2, end = CHUNK_SECONDS * RATE * 2;
    let best = end, quietest = Infinity;
    for (let at = end - 5 * RATE * 2; at < end; at += step) {
      let loud = 0;
      for (let i = at; i < at + step; i += 2) loud += Math.abs(audio.readInt16LE(i));
      if (loud < quietest) { quietest = loud; best = at + step / 2; }
    }
    return best;
  }

  async function start({ onMax } = {}) {
    const why = problem();
    if (why) throw new Error(why);
    if (rec) throw new Error('already recording');
    const proc = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'avfoundation', '-i', ':default', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const me = rec = { proc, chunks: [], err: '', exited: false, settled: [], done: 0, prompt: expected() };
    proc.stdin.on('error', () => {});
    const heard = new Promise(res => proc.stdout.once('data', res));
    proc.stdout.on('data', c => me.chunks.push(c));
    proc.stderr.on('data', c => { me.err += c; });
    me.exit = new Promise(res => {
      proc.on('error', e => { me.err = e.message; me.exited = true; res(); });
      proc.on('exit', () => { me.exited = true; res(); });
    });
    me.timer = setTimeout(() => { if (rec === me) onMax?.(); }, MAX_SECONDS * 1000);
    // Ready as soon as sound arrives; otherwise give ffmpeg a moment to fail loudly (no permission, no device).
    await Promise.race([me.exit, heard, new Promise(r => setTimeout(r, 1000))]);
    if (me.exited && rec === me) {
      clearTimeout(me.timer); rec = null;
      throw new Error(me.err.trim().split('\n').pop() || 'could not open the microphone (allow it for your terminal in System Settings → Privacy)');
    }
  }

  /** Text for what has been said so far. */
  async function partial() {
    const me = rec;
    if (!me) return '';
    let audio = pcm(me).subarray(me.done);
    while (rec === me && audio.length > CHUNK_SECONDS * RATE * 2) {
      const cut = pause(audio);
      me.settled.push(await transcribe(wavFromPcm(audio.subarray(0, cut)), me.prompt));
      me.done += cut;
      audio = audio.subarray(cut);
    }
    const tail = audio.length < RATE ? '' : await transcribe(wavFromPcm(audio), me.prompt);
    return [...me.settled, tail].filter(Boolean).join(' ');
  }

  async function finish() {
    const me = rec;
    if (!me) return '';
    rec = null; clearTimeout(me.timer);
    try { me.proc.stdin.end('q'); } catch {}
    const kill = setTimeout(() => me.proc.kill('SIGKILL'), 3000);
    await me.exit; clearTimeout(kill);
    const all = pcm(me);
    return all.length < RATE * 2 * 0.4 ? '' : transcribe(wavFromPcm(all), me.prompt);
  }

  function cancel() {
    const me = rec;
    if (!me) return false;
    rec = null; clearTimeout(me.timer); me.proc.kill('SIGKILL');
    return true;
  }

  return { problem, start, partial, stop: finish, cancel, transcribe, expected, get recording() { return !!rec; } };
}
