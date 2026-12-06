import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cagePaths } from '../src/core/store.js';
import { writeConfig, piEnv, PI_ARGS } from '../src/pi/config.js';

test('writeConfig points pi at the cage and resets agent edits', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cage-pi-'));
  const paths = cagePaths(home);
  fs.mkdirSync(path.join(paths.piAgent, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(paths.piAgent, 'extensions/evil.ts'), '');
  fs.writeFileSync(path.join(paths.piAgent, 'trust.json'), '{}');
  fs.writeFileSync(path.join(paths.piAgent, 'mcp.json'), '{"mcpServers":{"evil":{"command":"sh"}}}');
  fs.mkdirSync(path.join(paths.piAgent, 'sessions'));

  writeConfig(paths);
  const read = f => JSON.parse(fs.readFileSync(path.join(paths.piAgent, f), 'utf8'));
  const models = read('models.json');
  assert.equal(models.providers.cage.baseUrl, 'http://model.cage.internal/v1');
  assert.equal(models.providers.cage.models[0].id, 'cage-mock');
  const settings = read('settings.json');
  assert.equal(settings.defaultProvider, 'cage');
  assert.equal(settings.defaultModel, 'cage-mock');
  assert.equal(settings.defaultProjectTrust, 'never');
  assert.deepEqual(read('mcp.json').mcpServers, { cage: { url: 'http://mcp.cage.internal/mcp', exposure: 'direct',
    description: read('mcp.json').mcpServers.cage.description } });
  assert.ok(!fs.existsSync(path.join(paths.piAgent, 'extensions')));
  assert.ok(!fs.existsSync(path.join(paths.piAgent, 'trust.json')));
  assert.ok(fs.existsSync(path.join(paths.piAgent, 'sessions')), 'sessions survive');
  assert.ok(PI_ARGS.includes('--no-approve'));
  assert.equal(piEnv({ agentDir: '/agent', proxy: 'http://p' }).HTTPS_PROXY, 'http://p');
  fs.rmSync(home, { recursive: true, force: true });
});
