#!/usr/bin/env node
// Run the scenarios through real `ih` with real models, and write a report of what passed and where
// runs got stuck. See eval/README.md.
//
//   node eval/run.js [--models openrouter:qwen/qwen3.5-35b-a3b,…] [--scenarios a,b] [--variants baseline,hints]
//                    [--repeat 3] [--timeout 600] [--parallel 2] [--out eval/results/<time>]
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze, messages, stuck, transcript } from './analyze.js';
import { SCENARIOS } from './scenarios.js';
import { VARIANTS } from './variants.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IH = path.join(HERE, '../bin/ironharness.js');
export const DEFAULT_MODELS = ['openrouter:qwen/qwen3.5-35b-a3b'];

function options(argv) {
  const o = { models: DEFAULT_MODELS, scenarios: null, variants: ['baseline'], repeat: 1, timeout: 600, parallel: 1, out: null };
  for (let i = 0; i < argv.length; i++) {
    const [k, v] = argv[i].startsWith('--') && argv[i].includes('=') ? argv[i].split(/=(.*)/s) : [argv[i], argv[i + 1]];
    if (!argv[i].includes('=')) i++;
    const list = () => v.split(',').filter(Boolean);
    if (k === '--models') o.models = list();
    else if (k === '--scenarios') o.scenarios = list();
    else if (k === '--variants') o.variants = list();
    else if (k === '--repeat') o.repeat = Number(v);
    else if (k === '--timeout') o.timeout = Number(v);
    else if (k === '--parallel') o.parallel = Number(v);
    else if (k === '--out') o.out = v;
    else throw new Error(`unknown option ${k}`);
  }
  for (const v of o.variants) if (!VARIANTS[v]) throw new Error(`unknown variant ${v}; have: ${Object.keys(VARIANTS).join(', ')}`);
  return o;
}

const have = (cmd, args) => { try { execFileSync(cmd, args, { stdio: 'ignore', timeout: 15_000 }); return true; } catch { return false; } };

/** Scenarios to run: the ones named, or every one whose needs are met (kube only with EVAL_KUBE_CONTEXT). */
function pickScenarios(names) {
  const all = names || Object.keys(SCENARIOS).filter(n => SCENARIOS[n].needs !== 'kube' || process.env.EVAL_KUBE_CONTEXT);
  for (const n of all) {
    const s = SCENARIOS[n];
    if (!s) throw new Error(`unknown scenario ${n}; have: ${Object.keys(SCENARIOS).join(', ')}`);
    if (s.needs === 'kube' && !process.env.EVAL_KUBE_CONTEXT) throw new Error(`${n} needs EVAL_KUBE_CONTEXT=<a context you are happy for it to create a namespace in>`);
  }
  return all;
}

/** "provider:model" -> pi flags. A bare name is passed to --model as is. */
const modelFlags = spec => { const at = spec.indexOf(':'); return at > 0 ? ['--provider', spec.slice(0, at), '--model', spec.slice(at + 1)] : ['--model', spec]; };

function runIh({ project, env, args, timeout }) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [IH, ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '', err = '', timedOut = false;
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err = (err + d).slice(-20_000); });
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGTERM'); } catch {} }, timeout * 1000);
    child.on('close', code => { clearTimeout(timer); resolve({ out, err, code, timedOut }); });
  });
}

// Scenarios marked exclusive run one at a time: they see shared things (all of Docker, a cluster).
const locks = new Map();
function exclusively(name, fn) {
  const run = (locks.get(name) || Promise.resolve()).then(fn);
  locks.set(name, run.catch(() => {}));
  return run;
}

async function runOne(job) {
  return SCENARIOS[job.scenario].exclusive ? exclusively(job.scenario, () => runScenario(job)) : runScenario(job);
}

async function runScenario({ scenario, model, variant, rep, outDir, timeout, o }) {
  const s = SCENARIOS[scenario];
  const id = crypto.randomBytes(3).toString('hex');
  const label = `${scenario}__${model.replace(/[^\w.-]+/g, '_')}__${variant}__${rep}`;
  // Under your home folder: the sandbox won't mount macOS temp folders.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.ih-eval-')));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  execFileSync('git', ['init', '-q', project]);
  let state, result;
  const started = Date.now();
  try {
    state = await s.setup?.({ project, root, id });
    const env = { ...process.env, IRONHARNESS_HOME: path.join(root, 'ih') };
    // With a key in the environment, pi starts from an empty config: your own settings, extensions and
    // saved logins stay out of it (and a stale saved key can't win over the one you gave).
    if (process.env.OPENROUTER_API_KEY && !process.env.PI_CODING_AGENT_DIR) {
      env.PI_CODING_AGENT_DIR = path.join(root, 'pi');
      fs.mkdirSync(env.PI_CODING_AGENT_DIR);
      // OpenRouter holds back credit for the most a reply could cost, so a model's huge default
      // maximum fails on a key with a small limit. Sampling as Ornith's model card recommends.
      const overrides = Object.fromEntries(o.models.filter(m => m.startsWith('openrouter:')).map(m => [m.slice('openrouter:'.length),
        { maxTokens: Number(process.env.EVAL_MAX_TOKENS) || 16384, samplingParams: { temperature: 0.6, top_p: 0.95, top_k: 20 } }]));
      fs.writeFileSync(path.join(env.PI_CODING_AGENT_DIR, 'models.json'), JSON.stringify({ providers: { openrouter: { modelOverrides: overrides } } }));
    }
    const args = ['--mode', 'json', '--no-session', ...modelFlags(model), ...VARIANTS[variant], ...(s.flags || []), '-p', s.prompt];
    const r = await runIh({ project, env, args, timeout });
    const msgs = messages(r.out);
    const a = analyze(msgs);
    let verdict;
    try { verdict = await s.check({ project, answer: a.answer, state, runs: a.calls }); }
    catch (e) { verdict = { pass: false, why: `check failed: ${e.message}` }; }
    if (!msgs.length) verdict = { pass: false, why: `ih produced no events: ${r.err.trim().split('\n').slice(-3).join(' ')}` };
    fs.writeFileSync(path.join(outDir, `${label}.jsonl`), r.out);
    fs.writeFileSync(path.join(outDir, `${label}.md`), `# ${label}\n\n**${verdict.pass ? 'PASS' : 'FAIL'}**: ${verdict.why}\n\n` +
      (verdict.pass ? '' : `Stuck: ${stuck(a, r) || 'no obvious pattern; read below'}\n\n`) + (r.err.trim() ? `<details><summary>stderr</summary>\n\n\`\`\`\n${r.err.slice(-3000)}\n\`\`\`\n</details>\n\n` : '') + transcript(msgs));
    const { calls, answer, ...nums } = a;
    // Credit, auth and rate-limit errors are about the account, not the model: such a run doesn't count.
    const invalid = /\b(401|402|403|429)\b|credits|rate.?limit|api key/i.test(a.modelError || '') ? a.modelError.slice(0, 160) : undefined;
    result = { scenario, model, variant, rep, invalid, pass: !!verdict.pass, why: verdict.why, stuck: verdict.pass ? '' : stuck(a, r), timedOut: r.timedOut,
      seconds: Math.round((Date.now() - started) / 1000), ...nums, answer: answer.slice(0, 500), transcript: `${label}.md` };
  } catch (e) {
    result = { scenario, model, variant, rep, pass: false, why: `setup/run failed: ${e.message.split('\n')[0]}`, stuck: '', seconds: Math.round((Date.now() - started) / 1000) };
  } finally {
    try { await s.teardown?.({ project, state, id }); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(`${result.invalid ? 'VOID' : result.pass ? 'PASS' : 'FAIL'}  ${label}  ${result.seconds}s  $${(result.cost || 0).toFixed(4)}  ${result.why}`);
  return result;
}

const pct = (n, d) => d ? `${Math.round(100 * n / d)}%` : '–';

export function report(all, o) {
  const results = all.filter(r => !r.invalid);
  const voided = all.filter(r => r.invalid);
  const lines = [`# IronHarness eval, ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`, '',
    `Models: ${o.models.join(', ')} · variants: ${o.variants.join(', ')} · ×${o.repeat} each`, ''];
  const keys = [...new Set(results.map(r => `${r.model} · ${r.variant}`))];
  const scen = [...new Set(results.map(r => r.scenario))];
  lines.push(`| scenario | ${keys.join(' | ')} |`, `|---|${keys.map(() => '---').join('|')}|`);
  for (const sc of scen) {
    lines.push(`| ${sc} | ${keys.map(k => { const rs = results.filter(r => r.scenario === sc && `${r.model} · ${r.variant}` === k); return `${rs.filter(r => r.pass).length}/${rs.length}`; }).join(' | ')} |`);
  }
  lines.push(`| **all** | ${keys.map(k => { const rs = results.filter(r => `${r.model} · ${r.variant}` === k); return `**${pct(rs.filter(r => r.pass).length, rs.length)}**`; }).join(' | ')} |`);
  lines.push(`| cost | ${keys.map(k => `$${results.filter(r => `${r.model} · ${r.variant}` === k).reduce((s, r) => s + (r.cost || 0), 0).toFixed(3)}`).join(' | ')} |`, '');
  if (voided.length) lines.push(`${voided.length} run(s) left out: the API refused them (${[...new Set(voided.map(r => r.invalid.slice(0, 60)))].join('; ')}). Rerun those.`, '');
  lines.push('## Every run', '', '| | scenario | model · variant | turns | tools (errors) | s | $ | why / where it got stuck |', '|---|---|---|---|---|---|---|---|');
  for (const r of all) lines.push(`| ${r.invalid ? '⚪' : r.pass ? '✅' : '❌'} | ${r.scenario} | ${r.model} · ${r.variant} | ${r.turns ?? ''} | ${r.toolCalls ?? ''} (${r.toolErrors ?? ''}) | ${r.seconds} | ${(r.cost || 0).toFixed(4)} | ${[r.why, r.stuck].filter(Boolean).join(' — ').replace(/\|/g, '/')} ${r.transcript ? `[transcript](${r.transcript})` : ''} |`);
  return lines.join('\n') + '\n';
}

async function main() {
  // node eval/run.js --report <results dir>: rebuild report.md from results.json.
  if (process.argv[2] === '--report') {
    const dir = path.resolve(process.argv[3]);
    const rs = JSON.parse(fs.readFileSync(path.join(dir, 'results.json'), 'utf8'));
    const o = { models: [...new Set(rs.map(r => r.model))], variants: [...new Set(rs.map(r => r.variant))], repeat: Math.max(...rs.map(r => r.rep)) };
    fs.writeFileSync(path.join(dir, 'report.md'), report(rs, o));
    return console.log(report(rs, o).split('## Every run')[0]);
  }
  const o = options(process.argv.slice(2));
  const scenarios = pickScenarios(o.scenarios);
  if (!have('docker', ['info'])) throw new Error('Docker is not running');
  const outDir = path.resolve(o.out || path.join(HERE, 'results', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)));
  fs.mkdirSync(outDir, { recursive: true });
  const jobs = [];
  for (let rep = 1; rep <= o.repeat; rep++) for (const scenario of scenarios) for (const model of o.models) for (const variant of o.variants) jobs.push({ scenario, model, variant, rep, outDir, timeout: o.timeout, o });
  console.log(`${jobs.length} runs → ${outDir}`);
  const results = [];
  const workers = Array.from({ length: Math.max(1, o.parallel) }, async () => { while (jobs.length) results.push(await runOne(jobs.shift())); });
  await Promise.all(workers);
  results.sort((a, b) => a.scenario.localeCompare(b.scenario) || a.model.localeCompare(b.model) || a.variant.localeCompare(b.variant) || a.rep - b.rep);
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
  fs.writeFileSync(path.join(outDir, 'report.md'), report(results, o));
  console.log(`\n${report(results, o).split('## Every run')[0]}Report: ${path.join(outDir, 'report.md')}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(e => { console.error(`eval: ${e.message}`); process.exit(1); });
