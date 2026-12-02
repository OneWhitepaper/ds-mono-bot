// Adapted from OpenMausBot shared/redact.ts at 238f2c67eae3018c17ee4ac2431f7a818d279fff.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Port adaptations and exact source paths: ./upstream.json.
const REDACTION_MARKER = /^«redacted \d+ chars»$/;
const mask = (value) => REDACTION_MARKER.test(value) ? value : `\xABredacted ${value.length} chars\xBB`;
const KEY_PREFIXES = [
  /\bom[dg]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
  // desktop device and model-only credentials
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
  // anthropic / openai
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  // stripe secret and restricted keys
  /\bxai-[A-Za-z0-9_-]{20,}/g,
  // xai (grok)
  /\bgsk_[A-Za-z0-9]{40,}/g,
  // groq
  /\bcsk-[A-Za-z0-9]{32,}/g,
  // cerebras
  /\bLLM\|\d{6,}\|[A-Za-z0-9_-]{16,}/g,
  // meta model api
  /\bhf_[A-Za-z0-9]{30,}/g,
  // hugging face
  /\bpypi-AgE[A-Za-z0-9_-]{82,}/g,
  // pypi and testpypi api tokens (macaroons)
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  // github classic
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  // github fine-grained
  /\bgl(?:pat|dt|rtr?)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*/g,
  // gitlab personal, deploy and runner tokens (routable ones carry .-parts)
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/g,
  // slack
  /\bxapp-\d-[A-Za-z0-9-]{20,}/g,
  // slack app-level (socket mode) tokens
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // aws access key id, long-term (AKIA) or temporary STS (ASIA)
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  // google api key
  /\bnpm_[A-Za-z0-9]{20,}/g,
  // npm
  /\bntn_[A-Za-z0-9]{46}(?![A-Za-z0-9_-])/g,
  // notion integration tokens
  /\bpplx-[A-Za-z0-9]{48}(?![A-Za-z0-9_-])/g,
  // perplexity api keys
  /\bwhsec_[A-Za-z0-9_-]{20,}/g,
  // webhook secrets, alone or in an automation's address
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
  // sendgrid api keys
  /\bbak_[A-Za-z0-9_-]{20,}/g
  // Bot API keys
];
const KEY_PREFIX_TESTS = KEY_PREFIXES.map((re) => new RegExp(re.source));
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const JWT_RUN = /[A-Za-z0-9_-]*/y;
const WORD = /[A-Za-z0-9_]/;
const runEnd = (text, from) => {
  JWT_RUN.lastIndex = from;
  JWT_RUN.test(text);
  return JWT_RUN.lastIndex;
};
function* jwtSpans(text) {
  for (let from = 0; ; ) {
    const at = text.indexOf("eyJ", from);
    if (at < 0) return;
    if (at > 0 && WORD.test(text[at - 1])) {
      from = at + 1;
      continue;
    }
    const first = runEnd(text, at);
    if (first - at - 3 < 8 || text[first] !== ".") {
      from = Math.max(first, at + 1);
      continue;
    }
    const second = runEnd(text, first + 1);
    if (second - first - 1 < 8 || text[second] !== ".") {
      from = first;
      continue;
    }
    let third = runEnd(text, second + 1);
    while (third > second + 1 && text[third - 1] === "-") third -= 1;
    if (third - second - 1 < 8) {
      from = first;
      continue;
    }
    yield [at, third];
    from = third;
  }
}
function maskJwts(text) {
  let out = "", last = 0;
  for (const [start, end] of jwtSpans(text)) {
    out += text.slice(last, start) + mask(text.slice(start, end));
    last = end;
  }
  return last === 0 ? text : out + text.slice(last);
}
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/g;
function maskPemBlocks(text) {
  let out = "", last = 0;
  for (PEM_BEGIN.lastIndex = 0; ; ) {
    const begin = PEM_BEGIN.exec(text);
    if (!begin) break;
    PEM_END.lastIndex = PEM_BEGIN.lastIndex;
    const end = PEM_END.exec(text);
    if (!end) break;
    out += `${text.slice(last, begin.index)}${begin[0]}
${mask(text.slice(PEM_BEGIN.lastIndex, end.index).trim())}
${end[0]}`;
    last = PEM_END.lastIndex;
    PEM_BEGIN.lastIndex = last;
  }
  return last === 0 ? text : out + text.slice(last);
}
function holdsCredential(text) {
  return PRIVATE_KEY_BLOCK.test(text) || KEY_PREFIX_TESTS.some((re) => re.test(text)) || !jwtSpans(text).next().done;
}
const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{12,})/g;
const BASIC_AUTH = /(\bAuthorization["']?\s*[:=]\s*["']?Basic\s+)([A-Za-z0-9+/]{4,}={0,2})(?![A-Za-z0-9._~+/=-])/gi;
const KEY_VALUE = /(?<![A-Za-z0-9])((?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?)(["']?\s*[=:]\s*)(["']?)([A-Za-z0-9._~+/=-]{8,})\3/gi;
const KEY_SUFFIX_ASSIGNMENT = /(?<=[A-Za-z0-9_-])([_-]key)s?(=)(["']?)([A-Za-z0-9._~+/=-]+)\3/gi;
const SECRET_FLAG = /(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|\s+))(["']?)(?!-)([A-Za-z0-9._~+/=-]+)\2/gi;
const URL_USERINFO = /([a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@'"]+:)([^\s/@'"«»]+)(@)/gi;
const HELD_SECRET_MASK = "\u2022\u2022\u2022\u2022\u2022\u2022";
const heldSecretScrubbers = /* @__PURE__ */ new Set();
function addHeldSecretScrubber(scrub) {
  heldSecretScrubbers.add(scrub);
  return () => {
    heldSecretScrubbers.delete(scrub);
  };
}
function scrubHeldSecrets(text) {
  if (!text || heldSecretScrubbers.size === 0) return text;
  let out = text;
  for (const scrub of heldSecretScrubbers) out = scrub(out);
  return out;
}
function redactSecretsInText(text) {
  if (!text) return text;
  const held = scrubHeldSecrets(text);
  if (held.length < 8) return held;
  let out = held;
  out = maskPemBlocks(out);
  for (const re of KEY_PREFIXES) out = out.replace(re, (m) => mask(m));
  out = maskJwts(out);
  out = out.replace(BEARER, (_m, lead, tok) => `${lead}${mask(tok)}`);
  out = out.replace(BASIC_AUTH, (_m, lead, creds) => `${lead}${mask(creds)}`);
  out = out.replace(KEY_VALUE, (_m, key, sep, quote, value) => `${key}${sep}${quote}${mask(value)}${quote}`);
  out = out.replace(KEY_SUFFIX_ASSIGNMENT, (_m, key, sep, quote, value) => `${key}${sep}${quote}${mask(value)}${quote}`);
  out = out.replace(SECRET_FLAG, (_m, flag, quote, value) => `${flag}${quote}${mask(value)}${quote}`);
  out = out.replace(URL_USERINFO, (_m, lead, secret, at) => `${lead}${mask(secret)}${at}`);
  return out;
}
function redactParams(params) {
  return Object.fromEntries(Object.entries(params).map(([name, value]) => [name, typeof value === "string" ? redactSecretsInText(value) : value]));
}
export {
  HELD_SECRET_MASK,
  addHeldSecretScrubber,
  holdsCredential,
  mask,
  redactParams,
  redactSecretsInText,
  scrubHeldSecrets
};
