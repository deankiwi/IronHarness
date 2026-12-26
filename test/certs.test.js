import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { certBundle } from '../src/certs.js';

test('certificates this Mac trusts beyond the public ones are passed on, once; otherwise nothing changes', t => {
  const [company, other, ...bundled] = tls.getCACertificates('bundled');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-certs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'corp.pem'), junk = path.join(dir, 'junk.pem');
  fs.writeFileSync(file, `# our CA\n${company}\n${other}\n`);
  fs.writeFileSync(junk, 'not a certificate');
  assert.equal(certBundle({ system: [bundled[0]], bundled }).pem, null);
  const { pem, added, failed } = certBundle({ files: [file, junk], system: [company], bundled });
  assert.equal(added, 2);
  assert.deepEqual(failed, [junk]);
  assert.equal(pem.match(/BEGIN CERTIFICATE/g).length, bundled.length + 2);
});
