// Certificates for the sandbox. The container trusts only public authorities; a company's internal
// sites are signed by its own, which IT installs on the Mac. Those are passed on, so nobody has to
// switch certificate checks off.
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import tls from 'node:tls';
import { cleanPath } from './paths.js';

export const CERT_FILE = '.ironharness-certs.pem'; // in the sandbox's home
export const CERT_ENV = Object.fromEntries(['SSL_CERT_FILE', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'PIP_CERT', 'GIT_SSL_CAINFO', 'CARGO_HTTP_CAINFO', 'NODE_EXTRA_CA_CERTS']
  .map(name => [name, `/home/node/${CERT_FILE}`]));

const trusted = kind => { try { return tls.getCACertificates(kind); } catch { return []; } };
const id = pem => new X509Certificate(pem).fingerprint256;

/**
 * Everything the sandbox should trust, or `pem: null` if the usual public authorities are all there is.
 * `system` is what this Mac trusts beyond those; `files` are .pem files you listed; `failed` couldn't be read.
 */
export function certBundle({ files = [], system = trusted('system'), bundled = trusted('bundled') } = {}) {
  const failed = [], extra = [...system];
  for (const file of files) {
    try {
      const found = fs.readFileSync(cleanPath(file), 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
      found.forEach(id); // throws on anything that isn't a certificate
      extra.push(...found);
    } catch { failed.push(cleanPath(file)); }
  }
  const known = new Set(bundled.map(id));
  const added = extra.filter(pem => { const i = id(pem); return !known.has(i) && known.add(i); });
  return { pem: added.length ? [...bundled, ...added].map(p => p.trim()).join('\n') + '\n' : null, added: added.length, failed };
}
