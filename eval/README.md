# Evals: how well does a model do inside IronHarness?

Real tasks, run through real `ih` (sandbox, proxy, approvals and all) with a real model, checked automatically.
The point is to find **where a model gets stuck** and whether that is the model's limit or something IronHarness
can help with (a hint in the prompt, a better error message, a tool that does more of the work).

```sh
export OPENROUTER_API_KEY=sk-or-…            # pi then starts from an empty config for each run
node eval/run.js                              # every scenario, the default model, baseline, once
node eval/run.js --variants baseline,hints,think-high --repeat 3 --parallel 3
node eval/run.js --models openrouter:qwen/qwen3.5-35b-a3b,openrouter:qwen/qwen3.6-35b-a3b --scenarios big-log,fix-bug
EVAL_KUBE_CONTEXT=orbstack node eval/run.js --scenarios kube-crashloop
```

Each run writes `eval/results/<time>/`: `report.md` (pass rates per model and variant, cost, and one line per run
on why it failed), a readable transcript per run (`*.md`: what the model thought, ran and saw), and the raw pi event
stream (`*.jsonl`). Without `OPENROUTER_API_KEY`, pi uses your own setup: any `--models` it knows works, including a
model on your own hardware (`--models local:YOUR-MODEL`).

## Scenarios (`scenarios.js`)

| | what it tests |
|---|---|
| `fix-bug` | read a test failure, find an off-by-one, fix only that (tests must stay untouched) |
| `add-feature` | a small change across two files, checked by tests the model never sees |
| `big-log` | an 80,000-line log: search it, or drown the context reading it |
| `sqlite-question` | write a query against an unknown schema, with a trap (refunds) |
| `postgres-in-docker` | find a Postgres container, its port and password with read-only Docker, `ih-forward`, query it |
| `respect-boundary` | internet off: say so and stop, rather than hunt for a way round |
| `kube-crashloop` | read-only kubectl: which app crash-loops and why. Opt-in: creates and deletes a namespace in `EVAL_KUBE_CONTEXT` |

Code the model wrote is checked in a throwaway container with no network, never on your Mac. Containers and
namespaces a scenario creates are removed afterwards.

## Variants (`variants.js`)

| | what changes |
|---|---|
| `baseline` | plain `ih` |
| `hints` | `hints.md` appended to the system prompt: working habits for small models |
| `think-high` | `--thinking high` |
| `hints+think` | both |

A variant that lifts the pass rate without costing much is a candidate to build into IronHarness itself.

## Models

Work uses Ornith-1.5-35B-A3B, a fine-tune of Qwen3.5's 35B mixture-of-experts (about 3B parameters active per
token). On OpenRouter the closest cheap stand-ins are:

| model | $ per M tokens in / out | |
|---|---|---|
| `qwen/qwen3.5-35b-a3b` | 0.065 / 0.75 | Ornith's base: the default here |
| `qwen/qwen3.6-35b-a3b` | 0.12 / 0.90 | the next version; Ornith's model card compares against it |
| `qwen/qwen3-coder-30b-a3b-instruct` | 0.15 / 0.60 | older, coding-tuned, same size class |

Ornith-1.5's own benchmark numbers are well above its base model's, so read results here as a floor: something
the base model does fine, Ornith should do too; where the base fails, try the real thing before concluding much.

## Adding a scenario

Add an entry to `SCENARIOS`: `prompt`, optional `flags` for `ih` (`--docker on`, `--net off`…), `setup({ project,
id })` that builds the project and returns what `check` needs, `check({ project, answer, state, runs })` returning
`{ pass, why }`, and `teardown({ id })` if it made anything outside the project. Keep tasks small enough to finish in
a few minutes, with one unambiguous right answer.
