// Hold space to talk. Terminals mostly don't say when a key is let go, so a hold is recognised by the
// keyboard's auto-repeat, and a release by the repeats stopping (or by a release event, where sent).
//
// A space is never delayed: it is typed at once, as always, so typing can't be reordered or slowed.
// Only when spaces arrive faster than anyone taps them are they taken back and recording starts.

const REPEAT_GAP_MS = 120;   // auto-repeat is quicker than this (macOS default is about 90 ms)
const REPEATS = 2;           // this many quick gaps in a row mean the key is being held
const FIRST_GAP_MS = 2000;   // the press that began a hold came at most this long before the repeats
const QUIET_MIN_MS = 220;    // no repeat for this long means the key was let go
const QUIET_MAX_MS = 500;
const PARTIAL_EVERY_MS = 300;
const BACKSPACE = '\x7f';

/**
 * editor: { type(data), insert(text), undo(), getText(), textBeforeCursor() }
 * keys:   pi-tui's { matchesKey, isKeyRelease }
 */
export function createDictation({ voice, editor, keys, status = () => {}, notify = () => {} }) {
  let session = null;                 // the recording in progress, if any
  let last = 0, quick = 0, taps = 0;  // when the last space came, quick gaps in a row, spaces in this run
  let spent = false;                  // this hold is over; ignore its repeats until the key is let go
  let spentTimer = null;

  const isSpace = data => data === ' ' || keys.matchesKey(data, 'space');
  const forget = () => { last = quick = taps = 0; };

  function letGoAfter(ms) {
    clearTimeout(spentTimer);
    spentTimer = setTimeout(() => { spent = false; }, ms);
  }

  // Wait for quiet, then let any input already queued up be handled before believing it.
  function watchRelease(s) {
    clearTimeout(s.quiet);
    s.quiet = setTimeout(() => {
      const seen = s.heard;
      setImmediate(() => { if (s.heard === seen) finish(s); });
    }, Math.min(QUIET_MAX_MS, Math.max(QUIET_MIN_MS, s.gap * 3)));
  }

  function show(s, text) {
    // Something else changed the prompt: leave it alone rather than undo the wrong thing.
    if (s.shown !== null && editor.getText() !== s.shown) { s.shown = null; s.lost = true; }
    if (s.lost) return;
    if (s.shown !== null) { editor.undo(); s.shown = null; }
    if (!text) return;
    const before = editor.textBeforeCursor();
    editor.insert((before && !/\s$/.test(before) ? ' ' : '') + text);
    s.shown = editor.getText();
  }

  async function live(s) {
    if (session !== s || s.ending) return;
    try {
      const text = await voice.partial();
      if (session === s && !s.ending && text) show(s, text);
    } catch { /* the final pass reports errors */ }
    if (session === s && !s.ending) s.next = setTimeout(() => live(s), PARTIAL_EVERY_MS);
  }

  function begin(gap, typed) {
    // Take back the spaces the hold typed, and only spaces.
    for (let i = 0; i < typed && editor.textBeforeCursor().endsWith(' '); i++) editor.type(BACKSPACE);
    const s = session = { gap, heard: 0, shown: null, held: [], ending: false, lost: false };
    status('● listening — release space to finish, esc to discard');
    watchRelease(s);
    s.started = voice.start({ onMax: () => finish(s) }).then(
      () => { live(s); return true; },
      e => {
        if (session !== s) return false;
        spent = true; letGoAfter(QUIET_MAX_MS); // don't try again for the same hold
        end(s);
        notify(`Voice: ${e.message}`, 'error');
        return false;
      });
  }

  // Back to normal typing, then replay what was typed meanwhile.
  function end(s) {
    clearTimeout(s.quiet); clearTimeout(s.next);
    if (session !== s) return;
    session = null;
    forget();
    status();
    for (const data of s.held) editor.type(data);
  }

  async function finish(s) {
    if (session !== s || s.ending) return;
    s.ending = true;
    spent = true; letGoAfter(QUIET_MAX_MS);
    clearTimeout(s.quiet); clearTimeout(s.next);
    status('transcribing…');
    if (!await s.started) return;
    try {
      const text = await voice.stop();
      if (session !== s) return; // discarded while transcribing
      show(s, text ? `${text} ` : '');
      if (s.lost && text) editor.insert(`${text} `);
    } catch (e) {
      notify(`Voice: ${e.message}`, 'error'); // whatever was already shown stays
    }
    end(s);
  }

  function discard() {
    const s = session;
    if (!s) return;
    voice.cancel();
    show(s, '');
    s.ending = true;
    spent = true; letGoAfter(QUIET_MAX_MS);
    end(s);
  }

  /** Every key meant for the prompt comes through here. */
  function input(data) {
    const released = keys.isKeyRelease(data);
    if (isSpace(data)) {
      if (released) {
        spent = false; forget();
        if (session) finish(session);
        return;
      }
      const now = Date.now(), gap = now - last;
      if (session) {
        last = now;
        if (!session.ending) { session.heard++; session.gap = gap; watchRelease(session); }
        else if (!spent) session.held.push(data); // a fresh tap while transcribing
        if (spent) letGoAfter(QUIET_MAX_MS);
        return;
      }
      if (spent) return letGoAfter(QUIET_MAX_MS);
      quick = last && gap <= REPEAT_GAP_MS ? quick + 1 : 0;
      if (!last || gap > FIRST_GAP_MS) taps = 0;
      last = now;
      if (quick >= REPEATS) {
        const problem = voice.problem();
        if (!problem) return begin(gap, Math.min(taps, REPEATS + 1));
        if (quick === REPEATS) notify(`Voice: ${problem}`, 'warning');
      }
      taps++;
      return editor.type(data);
    }
    if (released) return;
    forget();
    spent = false;
    if (!session) return editor.type(data);
    if (keys.matchesKey(data, 'escape')) return discard();
    if (keys.matchesKey(data, 'ctrl+c')) { discard(); return editor.type(data); }
    // Never send words you haven't seen yet.
    if (!keys.matchesKey(data, 'enter')) session.held.push(data);
    // Another key means the space bar is no longer what you're doing.
    finish(session);
  }

  return {
    input,
    cancel() { discard(); clearTimeout(spentTimer); spent = false; },
    get active() { return !!session; },
  };
}
