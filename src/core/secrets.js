// API keys live on the host only, outside the container and outside policy.json.
// Lookup order: environment variable, macOS Keychain, <home>/secrets.json (0600).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

export const PROVIDERS = {
  anthropic: { label: 'Anthropic', base: 'https://api.anthropic.com/v1', env: 'ANTHROPIC_API_KEY', id: 'claude-sonnet-5-5', auth: 'anthropic' },
  openai: { label: 'OpenAI', base: 'https://api.openai.com/v1', env: 'OPENAI_API_KEY', id: 'gpt-4.1' },
  openrouter: { label: 'OpenRouter', base: 'https://openrouter.ai/api/v1', env: 'OPENROUTER_API_KEY', id: 'anthropic/claude-sonnet-4.5' },
  ollama: { label: 'Ollama (local)', base: 'http://127.0.0.1:11434/v1', env: null, id: 'llama3.1', keyless: true },
  custom: { label: 'Custom OpenAI-compatible', base: null, env: 'IRONHARNESS_API_KEY', id: '' },
  mock: { label: 'Mock (fake, no key)', base: null, env: null, id: 'ironharness-mock', keyless: true },
};

const SERVICE = 'ironharness';
const mac = process.platform === 'darwin';

function readFile(paths) { try { return JSON.parse(fs.readFileSync(paths.secrets, 'utf8')); } catch { return {}; } }

export function getKey(paths, provider) {
  const p = PROVIDERS[provider];
  if (!p || p.keyless) return null;
  if (p.env && process.env[p.env]) return process.env[p.env];
  if (mac) {
    try { return execFileSync('security', ['find-generic-password', '-s', SERVICE, '-a', provider, '-w'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null; } catch {}
  }
  return readFile(paths)[provider] || null;
}

export function keySource(paths, provider) {
  const p = PROVIDERS[provider];
  if (!p) return null;
  if (p.keyless) return 'not needed';
  if (p.env && process.env[p.env]) return `env ${p.env}`;
  if (mac) { try { execFileSync('security', ['find-generic-password', '-s', SERVICE, '-a', provider], { stdio: 'ignore' }); return 'macOS Keychain'; } catch {} }
  return readFile(paths)[provider] ? 'secrets.json' : null;
}

export function setKey(paths, provider, key) {
  if (!PROVIDERS[provider] || PROVIDERS[provider].keyless) throw new Error(`${provider} does not use a key`);
  if (mac) {
    execFileSync('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', provider, '-w', key], { stdio: 'ignore' });
    return 'macOS Keychain';
  }
  const s = readFile(paths); s[provider] = key;
  fs.writeFileSync(paths.secrets, JSON.stringify(s), { mode: 0o600 });
  return 'secrets.json';
}

export function clearKey(paths, provider) {
  if (mac) { try { execFileSync('security', ['delete-generic-password', '-s', SERVICE, '-a', provider], { stdio: 'ignore' }); } catch {} }
  const s = readFile(paths); delete s[provider];
  fs.writeFileSync(paths.secrets, JSON.stringify(s), { mode: 0o600 });
}
