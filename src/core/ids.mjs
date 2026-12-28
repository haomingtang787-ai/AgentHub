import crypto from 'node:crypto';

export function nowIso() {
  return new Date().toISOString();
}

export function addMsIso(ms, baseDate = new Date()) {
  return new Date(baseDate.getTime() + ms).toISOString();
}

/**
 * Generates a lexicographically time-sortable prefixed ID:
 * <prefix>_<base36_timestamp_8chars><random_hex_12chars>
 */
export function newId(prefix) {
  const ts = Date.now().toString(36).padStart(9, '0');
  const rnd = crypto.randomBytes(6).toString('hex');
  return `${prefix}_${ts}${rnd}`;
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256Text(text) {
  return sha256Buffer(Buffer.from(String(text), 'utf8'));
}

export function safeJsonParse(raw, fallback = null) {
  if (raw == null || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function estimateTokens(textOrBytes) {
  const byteLen = typeof textOrBytes === 'number'
    ? textOrBytes
    : Buffer.byteLength(String(textOrBytes), 'utf8');
  // Conservative estimate for mixed UTF-8 CJK + English + JSON
  return Math.ceil(byteLen / 3);
}
