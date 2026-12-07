// Dictation: record from this Mac's microphone with ffmpeg and transcribe locally with whisper.cpp.
// Nothing leaves the machine, and the sandbox has no way to reach any of this.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_MODEL = 'ggml-small.en.bin';
const RATE = 16000;
const MAX_SECONDS = 180;       // a forgotten recording stops itself
const PARTIAL_SECONDS = 25;    // live text only re-transcribes the tail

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

export function createVoice({ config, modelsDir, ffmpeg = process.env.IRONHARNESS_FFMPEG || 'ffmpeg' }) {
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

  async function transcribe(wav) {
    const c = config();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-voice-'));
    const file = path.join(dir, 'speech.wav');
    fs.writeFileSync(file, wav, { mode: 0o600 });
    // A custom command gets the WAV path in place of {wav}; the default runs whisper.cpp.
    const [bin, args] = c.command
      ? ['/bin/sh', ['-c', c.command.includes('{wav}') ? c.command.split('{wav}').join('"$0"') : `${c.command} "$0"`, file]]
      : [which('whisper-cli'), ['-m', modelFile(c), '-nt', '-np', ...(c.language ? ['-l', c.language] : []), '-f', file]];
    try {
      const out = await new Promise((res, rej) => execFile(bin, args, { timeout: 120_000, maxBuffer: 4e6 },
        (e, so, se) => e ? rej(new Error(`transcription failed: ${(se || e.message).trim().split('\n').pop()}`)) : res(so)));
      return cleanTranscript(out);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  const pcm = r => Buffer.concat(r.chunks);

  async function start({ onMax } = {}) {
    const why = problem();
    if (why) throw new Error(why);
    if (rec) throw new Error('already recording');
    const proc = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'avfoundation', '-i', ':default', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const me = rec = { proc, chunks: [], err: '', exited: false };
    proc.stdin.on('error', () => {});
    proc.stdout.on('data', c => me.chunks.push(c));
    proc.stderr.on('data', c => { me.err += c; });
    me.exit = new Promise(res => {
      proc.on('error', e => { me.err = e.message; me.exited = true; res(); });
      proc.on('exit', () => { me.exited = true; res(); });
    });
    me.timer = setTimeout(() => { if (rec === me) onMax?.(); }, MAX_SECONDS * 1000);
    // Give ffmpeg a moment to fail loudly (no microphone permission, no device).
    await Promise.race([me.exit, new Promise(r => setTimeout(r, 400))]);
    if (me.exited) {
      clearTimeout(me.timer); rec = null;
      throw new Error(me.err.trim().split('\n').pop() || 'could not open the microphone (allow it for your terminal in System Settings → Privacy)');
    }
  }

  /** Text for what has been said so far. */
  async function partial() {
    if (!rec) return '';
    const all = pcm(rec);
    if (all.length < RATE) return '';
    return transcribe(wavFromPcm(all.subarray(Math.max(0, all.length - PARTIAL_SECONDS * RATE * 2))));
  }

  async function finish() {
    const me = rec;
    if (!me) return '';
    rec = null; clearTimeout(me.timer);
    try { me.proc.stdin.end('q'); } catch {}
    const kill = setTimeout(() => me.proc.kill('SIGKILL'), 3000);
    await me.exit; clearTimeout(kill);
    const all = pcm(me);
    return all.length < RATE * 2 * 0.4 ? '' : transcribe(wavFromPcm(all));
  }

  function cancel() {
    const me = rec;
    if (!me) return false;
    rec = null; clearTimeout(me.timer); me.proc.kill('SIGKILL');
    return true;
  }

  return { problem, start, partial, stop: finish, cancel, transcribe, get recording() { return !!rec; } };
}
