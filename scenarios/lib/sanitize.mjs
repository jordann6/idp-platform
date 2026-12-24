// Masks cloud identifiers and refuses to let a record out while one is left.
// Raw recordings stay on the laptop. Only masked text goes into a report.

const ID = '[0-9a-fA-F]';
export const RULES = [
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, null],
  ['a password value', /("?(?:password|passwd|pwd|DB_PASSWORD|client_secret|SecretString)"?\s*[=:]\s*"?)(?!\[|\{|<|REDACTED|authentication\b|null\b|"|\s|$)[^\s",;}]{6,}/gi, '$1REDACTED'],
  ['a token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|ASIA[A-Z0-9]{16}|ya29\.[\w-]{20,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+)/g, 'REDACTED'],
  ['a subscription, tenant or client ID', new RegExp(`\\b${ID}{8}-${ID}{4}-${ID}{4}-${ID}{4}-${ID}{12}\\b`, 'g'), 'SUBSCRIPTION_ID'],
  ['a GCP project ID', /\bidp-platform-[0-9a-f]{4}\b/g, 'PROJECT_ID'],
  ['a GCP project number', /\bprojects\/\d{9,}/g, 'projects/PROJECT_ID'],
  ['a GCP project number', /(?<![\w.])\d{9,}(?=-compute@)/g, 'PROJECT_ID'],
  ['an AWS account ID', /(?<![\w.-])\d{12}(?![\w-])/g, 'ACCOUNT_ID'],
  ['an address', /(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\w.]*\d)/g, 'ADDRESS'],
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
  for (const [, pattern, replacement] of RULES) if (replacement !== null) out = out.replace(pattern, replacement);
  return out;
}

// Names what is left, never the value itself.
export function scan(text, known = {}) {
  const found = new Set();
  for (const [name, pattern] of RULES) {
    for (const m of text.matchAll(pattern)) if (!/REDACTED/.test(m[0])) found.add(name);
  }
  for (const [label, value] of Object.entries(known)) {
    if (value && value.length >= 6 && text.toLowerCase().includes(value.toLowerCase())) found.add(label);
  }
  return [...found];
}

// A status message that carries an identifier, or the mask an earlier tool put
// in its place, was not sanitized by the platform.
export function carriesId(message, known = {}) {
  return scan(message, known).length > 0
    || /<(?:project|acct|id|num|ip)>|\b(?:PROJECT_ID|ACCOUNT_ID|SUBSCRIPTION_ID)\b|\/subscriptions\/|\bprojects\/[^/\s]+\//.test(message);
}
