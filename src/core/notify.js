// Desktop notification so a request doesn't sit unnoticed while you're in another window.
import { execFile } from 'node:child_process';

let last = 0;
export function notify(title, message) {
  if (process.platform !== 'darwin' || Date.now() - last < 1500) return;
  last = Date.now();
  const esc = s => String(s).replace(/[\\"]/g, ' ').slice(0, 200);
  execFile('osascript', ['-e', `display notification "${esc(message)}" with title "${esc(title)}" sound name "Glass"`], () => {});
}
