// Voice for pi. The mic lives on the host (the container has none), so the pi extension in the box
// (docker/ih-voice.ts) asks this service, over voice.ih.internal, to record and transcribe:
//   POST /start    begin recording from the default microphone (ffmpeg, 16 kHz mono)
//   GET  /partial  transcript of what has been said so far (for live display)
//   POST /stop     stop, transcribe the whole recording, return { text }
//   POST /cancel   stop and discard
// Off until the user turns it on (policy.voice.enabled). Every recording is logged; macOS shows its own
// orange mic indicator. Transcription providers: openrouter, openai, custom (OpenAI-compatible
// /audio/transcriptions), or `command` (a local model: any program that prints the text for a WAV file).
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PROVIDERS, getKey } from '../core/secrets.js';

export const VOICE_PROVIDERS = {
  local: { label: 'Local: whisper.cpp on this Mac (private, free)', model: 'ggml-small.en.bin' },
  openrouter: { label: 'OpenRouter', model: 'openai/whisper-large-v3' },
  openai: { label: 'OpenAI', model: 'whisper-1' },
  custom: { label: 'Custom OpenAI-compatible (Groq, local whisper server, ...)', model: '' },
  command: { label: 'Local command (e.g. whisper-cli, runs on this Mac)', model: '' },
};
const MAX_SECONDS = 180;       // a forgotten recording stops itself
const RATE = 16000;
const INTERIM_SECONDS = 25;    // live partials only re-transcribe the tail

const whichSync = b => (process.env.PATH || '').split(path.delimiter).some(d => { try { fs.accessSync(path.join(d, b), fs.constants.X_OK); return true; } catch { return false; } });
const fail = (status, message) => Object.assign(new Error(message), { status });

export function wavFromPcm(pcm, rate = RATE) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

export function create({ store, paths, ffmpeg = process.env.IRONHARNESS_FFMPEG || 'ffmpeg' } = {}) {
  let rec = null, server = null;

  async function transcribe(wav) {
    const cfg = store.get().voice;
    const prov = VOICE_PROVIDERS[cfg.provider];
    if (!prov) throw fail(400, 'unknown voice provider');
    const t0 = Date.now();
    const done = (text, extra = {}) => { store.log({ type: 'voice', provider: cfg.provider, ms: Date.now() - t0, bytes_out: ['command', 'local'].includes(cfg.provider) ? 0 : wav.length, ...extra }); return text.trim(); };

    if (cfg.provider === 'local' || cfg.provider === 'command') {
      let command = cfg.command;
      if (cfg.provider === 'local') {
        const bin = ['whisper-cli', '/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli'].find(b => b === 'whisper-cli' ? whichSync(b) : fs.existsSync(b));
        const model = path.join(paths.models, path.basename(cfg.model || VOICE_PROVIDERS.local.model));
        if (!bin) throw fail(400, 'whisper.cpp is not installed: brew install whisper-cpp');
        if (!fs.existsSync(model)) throw fail(400, `model file missing: ${model}`);
        command = `${bin} -m '${model}' -nt -np${cfg.language ? ` -l ${cfg.language.replace(/[^a-z-]/gi, '')}` : ''} -f {wav}`;
      }
      if (!command) throw fail(400, 'no local command set: add one in the control panel (Voice tab)');
      fs.mkdirSync(paths.voice, { recursive: true, mode: 0o700 });
      const file = path.join(paths.voice, `rec-${process.pid}-${Date.now()}.wav`);
      fs.writeFileSync(file, wav, { mode: 0o600 });
      try {
        const q = `'${file.replace(/'/g, `'\\''`)}'`;
        const cmd = command.includes('{wav}') ? command.split('{wav}').join(q) : `${command} ${q}`;
        const out = await new Promise((res, rej) => execFile('/bin/sh', ['-c', cmd], { timeout: 120_000, maxBuffer: 4e6 }, (e, so, se) => e ? rej(fail(502, `local command failed: ${(se || e.message).trim().split('\n').pop()}`)) : res(so)));
        return done(out.replace(/\[[\d:. ->]+\]|\[[A-Z_ ]+\]|\((?:[a-z ]+)\)$/g, ' ').replace(/\s+/g, ' '), { status: 200 });
      } finally { fs.rmSync(file, { force: true }); }
    }

    const key = getKey(paths, cfg.provider);
    if (!key) throw fail(401, `no API key for ${cfg.provider}: run on the host: ironharness model key ${cfg.provider}`);
    const model = cfg.model || prov.model;
    const base = (cfg.base_url || PROVIDERS[cfg.provider]?.base || '').replace(/\/+$/, '');
    if (!base) throw fail(400, 'voice provider needs a base URL');
    const headers = { authorization: `Bearer ${key}` };
    let init;
    if (cfg.provider === 'openrouter') {
      headers['content-type'] = 'application/json';
      init = { method: 'POST', headers, body: JSON.stringify({ model, input_audio: { data: wav.toString('base64'), format: 'wav' }, ...(cfg.language ? { language: cfg.language } : {}) }) };
    } else {
      const form = new FormData();
      form.set('model', model); form.set('response_format', 'json');
      if (cfg.language) form.set('language', cfg.language);
      form.set('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
      init = { method: 'POST', headers, body: form };
    }
    let r;
    try { r = await fetch(`${base}/audio/transcriptions`, { ...init, signal: AbortSignal.timeout(60_000) }); }
    catch (e) { throw fail(502, `transcription provider unreachable: ${e.message}`); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { done('', { status: r.status }); throw fail(502, data?.error?.message || `transcription failed (${r.status})`); }
    return done(String(data.text || ''), { status: r.status, model });
  }

  // One microphone, several possible agents: whoever starts a recording owns it (x-ih-agent header).
  const owned = (me, who) => { if (me.who !== who) throw fail(409, 'another agent is using the microphone right now'); };

  function start(who) {
    if (!store.get().voice.enabled) throw fail(403, 'voice is off. Turn it on with `ironharness voice on` or in the control panel (Voice tab)');
    if (rec) throw fail(409, 'already recording');
    const proc = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'avfoundation', '-i', ':default', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const me = rec = { proc, who, chunks: [], t0: Date.now(), err: '', exited: false };
    proc.stdout.on('data', c => me.chunks.push(c));
    proc.stderr.on('data', c => { me.err += c; });
    me.exit = new Promise(res => {
      proc.on('error', e => { me.err = e.code === 'ENOENT' ? 'ffmpeg is not installed on the host (brew install ffmpeg)' : e.message; me.exited = true; res(); });
      proc.on('exit', () => { me.exited = true; res(); });
    });
    me.timer = setTimeout(() => { if (rec === me) stop(undefined).catch(() => {}); }, MAX_SECONDS * 1000);
    store.log({ type: 'voice', action: 'start' });
    return new Promise(res => setTimeout(() => {   // give ffmpeg a moment to fail loudly (no mic permission, no device)
      if (me.exited) { rec = null; clearTimeout(me.timer); res({ error: fail(500, me.err.trim().split('\n').pop() || 'could not open the microphone') }); } else res({ ok: true });
    }, 600)).then(r => { if (r.error) throw r.error; return { recording: true, max_seconds: MAX_SECONDS }; });
  }

  const pcmOf = me => Buffer.concat(me.chunks);

  async function partial(who) {
    const me = rec; if (!me) throw fail(409, 'not recording'); owned(me, who);
    const pcm = pcmOf(me); if (pcm.length < RATE * 2 * 0.5) return { text: '', seconds: pcm.length / (RATE * 2) };
    const tail = pcm.subarray(Math.max(0, pcm.length - INTERIM_SECONDS * RATE * 2));
    return { text: await transcribe(wavFromPcm(tail)), seconds: pcm.length / (RATE * 2) };
  }

  async function stop(who) {
    const me = rec; if (!me) throw fail(409, 'not recording'); if (who !== undefined) owned(me, who);
    rec = null; clearTimeout(me.timer);
    try { me.proc.stdin.write('q'); me.proc.stdin.end(); } catch {}
    const kill = setTimeout(() => me.proc.kill('SIGKILL'), 3000);
    await me.exit; clearTimeout(kill);
    const pcm = pcmOf(me), seconds = pcm.length / (RATE * 2);
    store.log({ type: 'voice', action: 'stop', seconds: Math.round(seconds * 10) / 10 });
    if (seconds < 0.4) return { text: '', seconds };
    return { text: await transcribe(wavFromPcm(pcm)), seconds };
  }

  function cancel(who) {
    const me = rec; if (!me) return { cancelled: false };
    if (who !== undefined && me.who !== who) return { cancelled: false };
    rec = null; clearTimeout(me.timer); try { me.proc.kill('SIGKILL'); } catch {}
    store.log({ type: 'voice', action: 'cancel' });
    return { cancelled: true };
  }

  const routes = {
    'POST /start': start, 'GET /partial': partial, 'POST /stop': stop, 'POST /cancel': async who => cancel(who),
    'GET /status': async () => ({ enabled: !!store.get().voice.enabled, recording: !!rec, key: store.get().voice.key }),
  };
  function handler(req, res) {
    const route = routes[`${req.method} ${new URL(req.url, 'http://v').pathname}`];
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (!route) return send(404, { error: 'not found' });
    req.resume();
    Promise.resolve().then(() => route(String(req.headers['x-ih-agent'] || ''))).then(o => send(200, o), e => send(e.status || 500, { error: e.status ? e.message : 'internal error' }));
  }

  return {
    async start() {
      try { fs.unlinkSync(paths.voiceSock); } catch {}
      server = http.createServer(handler);
      await new Promise((ok, bad) => server.once('error', bad).listen(paths.voiceSock, ok));
      fs.chmodSync(paths.voiceSock, 0o600);
    },
    async stop() {
      cancel(undefined);
      if (!server) return;
      server.closeAllConnections?.();
      await new Promise(ok => server.close(ok)); server = null;
      try { fs.unlinkSync(paths.voiceSock); } catch {}
    },
    transcribe, wavFromPcm,
  };
}
