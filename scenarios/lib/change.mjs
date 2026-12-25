// The claim changes, as plain text edits. The same two files the Backstage
// templates write, so scripts/check-claim-entities.sh still holds.
const DIGEST = /^sha256:[0-9a-f]{64}$/;

function swap(text, pattern, value, what) {
  const hits = [...text.matchAll(new RegExp(pattern, 'gm'))];
  if (hits.length !== 1) throw new Error(`expected one ${what}, found ${hits.length}`);
  return text.replace(new RegExp(pattern, 'm'), (_, before) => `${before}${value}`);
}

export function field(text, name) {
  return text.match(new RegExp(`^  ${name}: *"?([^"\\n]*)"?$`, 'm'))?.[1];
}
export const digestOf = (text) => field(text, 'image')?.split('@')[1];
export const databaseOf = (text) => text.match(/^ {2}databaseRef:\n {4}name: (\S+)/m)?.[1];

export function deploy(claim, entity, digest, size) {
  if (!DIGEST.test(digest)) throw new Error('the digest must be sha256 and 64 hex characters');
  const image = `${field(claim, 'image').split('@')[0]}@${digest}`;
  let c = swap(claim, '^(  image: ).*$', image, 'image in the claim');
  let e = swap(entity, '^(    platform\\.jordandesigns\\.io/image: ).*$', `"${image}"`, 'image annotation');
  if (size) {
    c = swap(c, '^(  size: ).*$', size, 'size in the claim');
    e = swap(e, '^(    platform\\.jordandesigns\\.io/size: ).*$', size, 'size annotation');
  }
  return { claim: c, entity: e };
}

export function rotate(claim) {
  const now = Number(field(claim, 'credentialGeneration') ?? 1);
  const text = field(claim, 'credentialGeneration')
    ? swap(claim, '^(  credentialGeneration: ).*$', now + 1, 'credentialGeneration')
    : `${claim.replace(/\n*$/, '\n')}  credentialGeneration: ${now + 1}\n`;
  return { claim: text, generation: now + 1 };
}
