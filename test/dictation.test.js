// Hold space to talk, against pi's real editor, with keys sent at the speed a keyboard sends them
// and a stand-in microphone. Skips if pi isn't installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import { createDictation } from '../src/dictation.js';
import { createVoice } from '../src/voice.js';

let piSdk, tui;
try {
  let dir = path.dirname(fs.realpathSync(execFileSync('which', ['pi']).toString().trim()));
  while (!fs.existsSync(path.join(dir, 'dist/index.js'))) { if (dir === path.dirname(dir)) throw new Error('no pi'); dir = path.dirname(dir); }
  piSdk = await import(pathToFileURL(path.join(dir, 'dist/index.js')).href);
  tui = await import(pathToFileURL(path.join(dir, 'node_modules/@earendil-works/pi-tui/dist/index.js')).href);
} catch { /* skipped below */ }
const skip = !tui && 'pi is not installed';

const wait = ms => new Promise(r => setTimeout(r, ms));
const KITTY = { press: '\x1b[32u', repeat: '\x1b[32;1:2u', release: '\x1b[32;1:3u' };

function setup({ said = 'hello world', partial = 'hello', problem = null, startError = null, stopMs = 30 } = {}) {
  const calls = [], notes = [];
  const voice = {
    problem: () => problem,
    async start() { calls.push('start'); if (startError) throw new Error(startError); },
    async partial() { return partial; },
    async stop() { calls.push('stop'); await wait(stopMs); return said; },
    cancel() { calls.push('cancel'); },
  };
  const plain = s => s;
  const editor = new piSdk.CustomEditor({ requestRender() {}, terminal: { rows: 40, columns: 100 } },
    { borderColor: plain, selectList: {} }, { matches: (d, a) => a === 'tui.editor.deleteCharBackward' && d === '\x7f' });
  const type = d => piSdk.CustomEditor.prototype.handleInput.call(editor, d);
  const talk = createDictation({
    voice, keys: tui, notify: m => notes.push(m),
    editor: {
      type, insert: t => editor.insertTextAtCursor(t), undo: () => editor.undo(), getText: () => editor.getText(),
      textBeforeCursor: () => { const { line, col } = editor.getCursor(); return editor.getLines()[line].slice(0, col); },
    },
  });
  const press = async (text, gap = 20) => { for (const c of text) { talk.input(c); await wait(gap); } };
  // A real held key: one press, a pause before auto-repeat begins, then repeats.
  const hold = async (repeats = 12, { first = ' ', next = ' ', delay = 375, rate = 85 } = {}) => {
    talk.input(first); await wait(delay);
    for (let i = 0; i < repeats; i++) { talk.input(next); await wait(rate); }
  };
  return { talk, editor, calls, notes, press, hold, text: () => editor.getText(), type };
}

test('ordinary typing is untouched and never starts the microphone', { skip }, async () => {
  const t = setup();
  await t.press('the quick', 10);
  await t.press('  brown   fox ', 130);
  assert.equal(t.text(), 'the quick  brown   fox ');
  for (let i = 0; i < 5; i++) { t.talk.input(' '); await wait(140); } // tapping space repeatedly, quickly
  assert.equal(t.text(), 'the quick  brown   fox      ');
  assert.deepEqual(t.calls, []);
});

test('holding space records, shows words live, and leaves no stray spaces', { skip }, async () => {
  const t = setup();
  await t.press('note:');
  await t.hold(6);
  assert.deepEqual(t.calls, ['start']);
  assert.equal(t.text(), 'note: hello', 'live text, with the held spaces taken back');
  await wait(400);
  assert.deepEqual(t.calls, ['start', 'stop']);
  assert.equal(t.text(), 'note: hello world ');
  await t.press('ok');
  assert.equal(t.text(), 'note: hello world ok');
});

test('recording starts about half a second into a hold', { skip }, async () => {
  const t = setup();
  const from = Date.now();
  const holding = t.hold(10);
  while (!t.calls.length) await wait(5);
  const took = Date.now() - from;
  assert.ok(took > 400 && took < 750, `${took} ms`);
  await holding; await wait(400);
});

test('dictating into the middle of a line keeps both sides, and one undo removes it', { skip }, async () => {
  const t = setup();
  await t.press('before after');
  for (let i = 0; i < 5; i++) t.type('\x1b[D'); // cursor to just before "after"
  await t.hold(); await wait(400);
  assert.equal(t.text(), 'before hello world after');
  t.editor.undo();
  assert.equal(t.text(), 'before after');
});

test('pasted blocks survive dictation', { skip }, async () => {
  const t = setup();
  const pasted = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
  t.type(`\x1b[200~${pasted}\x1b[201~`);
  await t.hold(); await wait(400);
  assert.equal(t.editor.getExpandedText(), `${pasted} hello world `);
});

test('terminals that report releases finish at once', { skip }, async () => {
  const t = setup();
  await t.hold(5, { first: KITTY.press, next: KITTY.repeat });
  t.talk.input(KITTY.release);
  await wait(80);
  assert.deepEqual(t.calls, ['start', 'stop']);
  assert.equal(t.text(), 'hello world ');
  const u = setup();
  for (let i = 0; i < 6; i++) { u.talk.input(KITTY.press); await wait(30); u.talk.input(KITTY.release); await wait(30); }
  assert.deepEqual(u.calls, [], 'quick taps with releases are not a hold');
  assert.equal(u.text(), '      ');
});

test('escape discards and restores the prompt', { skip }, async () => {
  const t = setup();
  await t.press('keep me');
  await t.hold(5);
  t.talk.input('\x1b');
  await wait(100);
  assert.deepEqual(t.calls, ['start', 'cancel']);
  assert.equal(t.text(), 'keep me');
});

test('typing straight after letting go lands after the words; enter never sends unseen words', { skip }, async () => {
  const t = setup({ stopMs: 200 });
  let sent = null;
  t.editor.onSubmit = s => { sent = s; };
  await t.hold(5);
  await t.press('x\ry');
  await wait(500);
  assert.equal(sent, null);
  assert.equal(t.text(), 'hello world xy');
});

test('silence leaves the prompt as it was', { skip }, async () => {
  const t = setup({ said: '', partial: '' });
  await t.press('as is');
  await t.hold(); await wait(400);
  assert.equal(t.text(), 'as is');
});

test('if the microphone is not set up or fails, you are told and can keep typing', { skip }, async () => {
  const t = setup({ problem: 'ffmpeg is not installed' });
  await t.hold(8);
  assert.deepEqual(t.calls, []);
  assert.equal(t.notes.length, 1);
  assert.equal(t.text(), ' '.repeat(9));
  const u = setup({ startError: 'no microphone' });
  await u.hold(8); await wait(700);
  await u.press('hi');
  assert.deepEqual(u.calls, ['start']);
  assert.match(u.notes[0], /no microphone/);
  assert.equal(u.text(), 'hi');
});

test('a long recording keeps its earlier words in the live text', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-voice-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A microphone that delivers 45 seconds of sound at once, and a "transcriber" that reports each stretch's size.
  const ffmpeg = path.join(dir, 'ffmpeg');
  fs.writeFileSync(ffmpeg, '#!/bin/sh\nhead -c 1440000 /dev/zero\nexec cat >/dev/null\n', { mode: 0o755 });
  const voice = createVoice({ config: () => ({ command: 'wc -c < {wav}' }), modelsDir: dir, ffmpeg });
  await voice.start();
  await wait(500);
  const sizes = (await voice.partial()).split(' ').map(Number);
  voice.cancel();
  assert.equal(sizes.length, 3);
  assert.equal(sizes.reduce((sum, n) => sum + n - 44, 0), 1440000, 'every part of the audio is covered once');
  assert.ok(sizes.every(n => n - 44 <= 20 * 32000));
});
