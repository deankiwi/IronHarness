// Hold space to talk, against pi's real editor, with keys sent at the speed a keyboard sends them
// and a stand-in microphone. Skips if pi isn't installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import { createDictation, replaceBefore } from '../src/dictation.js';
import { createVoice, wavFromPcm, capitalise } from '../src/voice.js';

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

function setup({ said = 'hello world', partial = 'hello', problem = null, startError = null, stopMs = 30, correct = null } = {}) {
  const calls = [], notes = [];
  const voice = {
    problem: () => problem,
    async start() { calls.push('start'); if (startError) throw new Error(startError); },
    async partial() { return partial; },
    async stop() { calls.push('stop'); await wait(stopMs); return Array.isArray(said) ? said.shift() : said; },
    cancel() { calls.push('cancel'); },
  };
  const plain = s => s;
  const editor = new piSdk.CustomEditor({ requestRender() {}, terminal: { rows: 40, columns: 100 } },
    { borderColor: plain, selectList: {} }, { matches: (d, a) => a === 'tui.editor.deleteCharBackward' && d === '\x7f' });
  const type = d => piSdk.CustomEditor.prototype.handleInput.call(editor, d);
  let status;
  const talk = createDictation({
    voice, keys: tui, correct, notify: m => notes.push(m), status: t => { status = t; },
    editor: {
      type, insert: t => editor.insertTextAtCursor(t), undo: () => editor.undo(), getText: () => editor.getText(),
      mark: () => JSON.stringify([editor.getText(), editor.getCursor()]), replaceBefore: (old, next) => replaceBefore(editor, old, next),
      textBeforeCursor: () => { const { line, col } = editor.getCursor(); return editor.getLines()[line].slice(0, col); },
    },
  });
  const press = async (text, gap = 20) => { for (const c of text) { talk.input(c); await wait(gap); } };
  // A real held key: one press, a pause before auto-repeat begins, then repeats.
  const hold = async (repeats = 12, { first = ' ', next = ' ', delay = 375, rate = 85 } = {}) => {
    talk.input(first); await wait(delay);
    for (let i = 0; i < repeats; i++) { talk.input(next); await wait(rate); }
  };
  return { talk, editor, calls, notes, press, hold, text: () => editor.getText(), type, status: () => status };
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

// A correction model that answers when told to.
function slowModel(answer = text => text.replace('hello', 'Hallo')) {
  const asked = [];
  return {
    asked,
    enabled: () => true,
    destination: () => 'model.example',
    run(text, { signal }) {
      return new Promise(resolve => asked.push({ text, signal, reply: (result = { text: answer(text) }) => { resolve(result); return wait(5); } }));
    },
  };
}
const UNDO = '\x1f'; // ctrl+- as a terminal sends it

test('a correction replaces the words, and one undo gives back exactly what was heard', { skip }, async () => {
  const model = slowModel();
  const t = setup({ correct: model });
  await t.press('before after');
  for (let i = 0; i < 5; i++) t.type('\x1b[D');
  await t.hold(); await wait(400);
  assert.equal(t.text(), 'before hello world after', 'the plain words are there before the model answers');
  assert.match(t.status(), /model\.example/);
  assert.equal(model.asked[0].text, 'hello world');
  const cursor = t.editor.getCursor();
  await model.asked[0].reply();
  assert.equal(t.text(), 'before Hallo world after');
  assert.match(t.status(), /undo/);
  t.editor.undo();
  assert.equal(t.text(), 'before hello world after');
  assert.deepEqual(t.editor.getCursor(), cursor);
  t.editor.undo();
  assert.equal(t.text(), 'before after');
});

test('after a correction, the undo key itself brings the heard words back', { skip }, async () => {
  const model = slowModel();
  const t = setup({ correct: model });
  t.editor.keybindings.matches = (d, a) => (a === 'tui.editor.undo' && d === UNDO) || (a === 'tui.editor.deleteCharBackward' && d === '\x7f');
  const { setKeybindings, getKeybindings } = tui;
  const was = getKeybindings();
  setKeybindings({ matches: (d, a) => a === 'tui.editor.undo' ? d === UNDO : was.matches(d, a), getKeys: a => was.getKeys(a) });
  try {
    await t.hold(); await wait(400);
    await model.asked[0].reply();
    assert.equal(t.text(), 'Hallo world ');
    t.talk.input(UNDO);
    assert.equal(t.text(), 'hello world ');
    assert.equal(t.status(), undefined);
  } finally { setKeybindings(was); }
});

test('pasted blocks survive a correction', { skip }, async () => {
  const model = slowModel();
  const t = setup({ correct: model });
  const pasted = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
  t.type(`\x1b[200~${pasted}\x1b[201~`);
  await t.hold(); await wait(400);
  await model.asked[0].reply();
  assert.equal(t.editor.getExpandedText(), `${pasted} Hallo world `);
});

test('typing, sending or changing the prompt drops a pending correction', { skip }, async () => {
  for (const act of [t => t.press('x'), t => t.press(' '), t => t.talk.input('\r'), t => t.talk.input('\x1b[D'), t => t.editor.insertTextAtCursor('!')]) {
    const model = slowModel();
    const t = setup({ correct: model });
    let sent = null;
    t.editor.onSubmit = s => { sent = s; };
    await t.hold(); await wait(900);
    await act(t);
    const after = t.text();
    await model.asked[0].reply();
    assert.equal(t.text(), after);
    if (sent !== null) assert.equal(sent, 'hello world', 'what was sent is what was heard');
  }
});

test('typing while the words are still being transcribed means no correction at all', { skip }, async () => {
  const model = slowModel();
  const t = setup({ correct: model, stopMs: 200 });
  await t.hold(5);
  await wait(300);
  await t.press('x');
  await wait(400);
  assert.equal(model.asked.length, 0);
  assert.equal(t.text(), 'hello world x');
});

test('speaking again while a correction is pending checks both together', { skip }, async () => {
  const model = slowModel(() => 'Hallo one two');
  const t = setup({ correct: model, said: ['hello one', 'two'], partial: '' });
  await t.hold(); await wait(900);
  await t.hold(); await wait(400);
  assert.ok(model.asked[0].signal.aborted);
  assert.deepEqual(model.asked.map(a => a.text), ['hello one', 'hello one two']);
  await model.asked[0].reply({ text: 'STALE' });
  assert.equal(t.text(), 'hello one two ');
  await model.asked[1].reply();
  assert.equal(t.text(), 'Hallo one two ');
  t.editor.undo();
  assert.equal(t.text(), 'hello one two ');
});

test('a correction arriving while space is going down for the next words is not lost', { skip }, async () => {
  const model = slowModel();
  const t = setup({ correct: model, said: ['hello one', 'two'], partial: '' });
  await t.hold(); await wait(900);
  t.talk.input(' ');               // the next hold begins
  await model.asked[0].reply();    // too late to apply: there is a space after the words
  assert.equal(t.text(), 'hello one  ');
  await wait(300);
  for (let i = 0; i < 8; i++) { t.talk.input(' '); await wait(85); }
  await wait(400);
  assert.equal(model.asked[1].text, 'hello one two');
});

test('a failed correction leaves the words and complains once', { skip }, async () => {
  const model = slowModel();
  const t = setup({ correct: model });
  for (const n of [0, 1]) {
    await t.hold(); await wait(900);
    await model.asked[n].reply({ text: null, error: 'HTTP 500' });
  }
  assert.equal(t.text(), 'hello world hello world ');
  assert.equal(t.notes.filter(n => /HTTP 500/.test(n)).length, 1);
  assert.equal(t.status(), undefined);
});

test('commands are never sent for correction', { skip }, async () => {
  const model = slowModel();
  const t = setup({ correct: model });
  await t.press('! ls');
  await t.hold(); await wait(400);
  assert.equal(model.asked.length, 0);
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

test('the vocabulary prompt is passed to whisper, and a looped answer is retried without it', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-voice-test-'));
  const oldPath = process.env.PATH;
  t.after(() => { process.env.PATH = oldPath; fs.rmSync(dir, { recursive: true, force: true }); });
  // A whisper that loops when prompted with "loop", and otherwise says whether it was prompted.
  fs.writeFileSync(path.join(dir, 'whisper-cli'), '#!/bin/sh\ncase "$*" in *loop*) echo "Test. Test. Test. Test. Test.";; *useAuth*) echo run the prompted;; *) echo plain;; esac\n', { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
  let on = true, terms = ['useAuth'];
  const voice = createVoice({ config: () => ({ model: 'ggml-x.bin', vocabulary: on }), modelsDir: dir, vocabulary: () => terms });
  const loud = wavFromPcm(Buffer.alloc(32000, 0x10)), quiet = wavFromPcm(Buffer.alloc(32000));
  assert.equal(voice.expected(), 'Glossary: useAuth.');
  assert.equal(await voice.transcribe(loud, voice.expected()), 'Run the prompted');
  assert.equal(capitalise('nginx fails', 'Glossary: nginx.'), 'nginx fails');
  assert.equal(await voice.transcribe(loud, 'loop'), 'plain');
  assert.equal(await voice.transcribe(quiet, 'x'), '', 'digital silence is not transcribed');
  on = false;
  assert.equal(voice.expected(), '');
});
