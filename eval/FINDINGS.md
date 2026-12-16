# Findings

## 2026-12-16: first rounds, Qwen3.5-35B-A3B (Ornith's base) and Qwen3.6-35B-A3B

Round 1: 8 scenarios × 4 variants × 3 repeats × 2 models, 192 runs, $0.93 on OpenRouter. 8 runs were refused by
OpenRouter (key out of credit) and are left out.

| | Qwen3.5 baseline | hints | think-high | hints+think | Qwen3.6 baseline | hints | think-high | hints+think |
|---|---|---|---|---|---|---|---|---|
| pass rate | 91% | 91% | 86% | 95% | 92% | 96% | 96% | 100% |

What it says:

- **Ordinary coding is not where these models get stuck.** Fixing bugs (one or three), a feature checked by hidden
  tests, searching an 80,000-line log, an SQL question with a trap: almost always right, in 5 to 40 seconds, for
  a fraction of a cent each. The few `add-feature` failures were real mistakes (the `--overdue` flag parsed wrongly).
- **They got stuck on IronHarness itself.** Every Docker/Postgres failure had the same shape. The natural move is
  `docker exec <db> psql`; read-only access refuses it with "do not look for another way", the model then tries
  `localhost:<port>`, gets *connection refused*, and either gives up and asks the user (Qwen3.6) or wanders for up to
  84 tool calls through every container on the machine (Qwen3.5) before finding `ih-forward`.
- **More thinking did not help** (Qwen3.5 got slightly worse); hints in the prompt helped a little.

Changed in IronHarness as a result:

1. A refused `docker exec` now says what to do instead: `docker port`, `ih-forward <port>`, connect to localhost.
2. *Connection refused* on a localhost port that isn't forwarded adds an `[IronHarness]` line: run `ih-forward <port>`.

Round 2, the same two Postgres scenarios, Qwen3.5, plain IronHarness without hints, ×3: **6/6** (before: 5/6), at
most 15 tool calls per run (before: up to 84). The new messages fired in 4 of the 6 runs. Small sample, and round 2
also used Ornith's recommended sampling (temperature 0.6) and a 16k output cap, so rerun at a larger `--repeat`
before reading much into the numbers.

Next ideas: harder scenarios (these sit near the ceiling), the real Ornith model through your own endpoint, and
scenarios at work's real scale (a big repository, a real cluster with `kube-crashloop`).
