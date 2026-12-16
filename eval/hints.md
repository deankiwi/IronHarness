## How to work

- Look before you read: use `ls`, `rg -n` or `grep -n` and `wc -l` first. Read a large file only in parts.
- After each command, read its output and error before deciding the next step. Never run the same failing command
  twice: change something first.
- When you change code, run the tests or the program afterwards to check that it works.
- To find a service on the user's computer (a database, say): Docker first (`docker ps`, then `docker inspect` for
  its ports and environment), then `ih-forward <host port>`, then connect to `localhost:<host port>`.
- If IronHarness blocks something, do not try another route. Say what was blocked and stop.
- End with a short, direct answer to the question that was asked, including the exact values found.
