// Masks cloud identifiers and refuses to let a record out while one is left.
// Raw recordings stay on the laptop. Only masked text goes into a report.
import { isIPv6 } from 'node:net';

const HOSTS = 'run\\.app|azurecontainerapps\\.io|azurecr\\.io|vault\\.azure\\.net|database\\.azure\\.com|windows\\.net|rds\\.amazonaws\\.com|elb\\.amazonaws\\.com|eks\\.amazonaws\\.com|dkr\\.ecr\\.[a-z0-9-]+\\.amazonaws\\.com';
// [name, pattern, replacement, test]. A null replacement is never masked, so
// a text with one is refused. test narrows a pattern that is too wide.
export const RULES = [
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, null],
  ['credentials in a URL', /(:\/\/)(?!REDACTED@)[^\s/@"']+@/g, '$1REDACTED@'],
  ['a secret key', /((?:secret[_ -]?(?:access[_ -]?)?key|account[_ -]?key|api[_ -]?key|client[_ -]?secret|secretstring)"?\s*[=:]\s*"?)(?!REDACTED)[^\s",;}]+/gi, '$1REDACTED'],
  ['a password value', /((?:password|passwd|pwd)"?\s*[=:]\s*"?)(?!REDACTED)[^\s",;}]+/gi, '$1REDACTED'],
  ['a token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|A(?:KIA|SIA)[A-Z0-9]{16}|ya29\.[\w-]{20,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+)/g, 'REDACTED'],
  ['a user name', /((?:assumed-role\/[^/\s"']+|:user)\/)(?!USER)[^\s"',]+/g, '$1USER'],
  ['a home path', /(\/(?:Users|home)\/)(?!USER)[^/\s"']+/g, '$1USER'],
  ['an email address', /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, 'EMAIL'],
  ['a cloud host name', new RegExp(`(?:[\\w-]+\\.)+(?:${HOSTS})\\b`, 'gi'), 'HOST'],
  ['a subscription, tenant or client ID', /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi, 'SUBSCRIPTION_ID'],
  ['a GCP project ID', /\bidp-platform-[0-9a-f]{4}\b/g, 'PROJECT_ID'],
  ['a GCP project number', /\bprojects\/\d{9,}/g, 'projects/PROJECT_ID'],
  ['an account ID or project number', /(?<![0-9a-f.])\d{12}(?![0-9a-f])/g, 'ACCOUNT_ID'],
  ['an address', /(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\w.]*\d)/g, 'ADDRESS'],
  ['an address', /(?<![\w:.])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi, 'ADDRESS', isIPv6],
];

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// known: literal identifiers read at the start of a live run, such as
// { PROJECT_ID: '...', ACCOUNT_ID: '...' }. They are masked even in a form no
// rule describes.
export function mask(text, known = {}) {
  let out = text;
  for (const [label, value] of Object.entries(known)) {
    if (value && value.length >= 6) out = out.replace(new RegExp(escape(value), 'gi'), label);
  }
  for (const [, pattern, replacement, test] of RULES) {
    if (replacement === null) continue;
    out = out.replace(pattern, test ? (m) => (test(m) ? replacement : m) : replacement);
  }
  return out;
}

// Names what is left, never the value itself.
export function scan(text, known = {}) {
  const found = new Set();
  for (const [name, pattern, , test] of RULES) {
    for (const m of text.matchAll(pattern)) if (!test || test(m[0])) found.add(name);
  }
  for (const [label, value] of Object.entries(known)) {
    if (value && value.length >= 6 && text.toLowerCase().includes(value.toLowerCase())) found.add(label);
  }
  return [...found];
}

// A status message that carries an identifier was not sanitized by the platform.
// The platform writes <project> itself. In an imported recording, though, such a
// mask was put there by an earlier tool, in the place of a real identifier.
export function carriesId(message, known = {}, imported = false) {
  if (imported && /<(?:project|acct|id|num|ip)>/.test(message)) return true;
  return scan(message, known).length > 0
    || /\b(?:PROJECT_ID|ACCOUNT_ID|SUBSCRIPTION_ID)\b|\/subscriptions\/|\bprojects\/(?!<project>\/)[^/\s]+\//.test(message);
}
