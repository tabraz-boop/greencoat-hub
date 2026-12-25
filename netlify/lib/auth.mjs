/**
 * Auth helpers: hashed PINs/passwords (scrypt), signed staff session tokens (HMAC),
 * and the admin password check shared by admin-data.mjs.
 */
import crypto from "node:crypto";
import { STORES, store, readJSON, updateJSON } from "./store.mjs";

export const DEFAULT_ADMIN_PASSWORD = "greencoat2026"; // only used until ADMIN_PASSWORD is set or changed in the console
export const TOKEN_TTL_MS = 24 * 3600 * 1000;

const b64url = (buf) => Buffer.from(buf).toString("base64url");

export function hashSecret(secret, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(String(secret), salt, 32).toString("hex");
  return { hash, salt };
}

export function verifySecret(secret, record) {
  if (!record?.hash || !record?.salt) return false;
  const a = Buffer.from(crypto.scryptSync(String(secret), record.salt, 32).toString("hex"));
  const b = Buffer.from(record.hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ── Signing secret ────────────────────────────────────────────────────
// Prefer SESSION_SECRET from the Netlify env; otherwise generate one once and keep it in Blobs,
// so the portal works without any extra setup.
let cachedSecret = null;
async function getSigningSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (cachedSecret) return cachedSecret;
  const s = store(STORES.config);
  let rec = await s.get("session_secret", { type: "json" }).catch(() => null);
  if (!rec?.secret) {
    await s.setJSON("session_secret", { secret: crypto.randomBytes(32).toString("hex"), createdAt: new Date().toISOString() }, { onlyIfNew: true });
    rec = await s.get("session_secret", { type: "json" });
  }
  cachedSecret = rec.secret;
  return cachedSecret;
}

export async function signStaffToken({ staffName, staffKey, pinVersion }) {
  const now = Date.now();
  const payload = b64url(JSON.stringify({ n: staffName, k: staffKey, v: pinVersion || "", iat: now, exp: now + TOKEN_TTL_MS }));
  const sig = b64url(crypto.createHmac("sha256", await getSigningSecret()).update(payload).digest());
  return `${payload}.${sig}`;
}

/**
 * Verifies a staff token and that it was issued for the staff member's current PIN
 * (an admin PIN reset invalidates existing sessions). Returns { staffName, staffKey } or null.
 */
export async function verifyStaffToken(token) {
  if (typeof token !== "string" || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  const expected = b64url(crypto.createHmac("sha256", await getSigningSecret()).update(payload).digest());
  if (!safeEqual(sig, expected)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return null; }
  if (!data?.k || !data?.exp || Date.now() > data.exp) return null;
  const pin = await readJSON(STORES.pins, data.k);
  if (!pin || (pin.setAt || "") !== data.v) return null;
  return { staffName: data.n, staffKey: data.k };
}

// ── Admin password ────────────────────────────────────────────────────
// Valid if it matches ADMIN_PASSWORD (Netlify env — works for recovery) or the password set from the
// admin console (stored hashed in Blobs). The original default was readable in the old admin page, so it
// is accepted only while no other password has been set: a new one set in the console retires it, even
// if ADMIN_PASSWORD still holds it. `usingDefault` makes the console ask for a change.
export async function checkAdminPassword(password) {
  if (!password) return { ok: false };
  const envPass = process.env.ADMIN_PASSWORD || "";
  const isDefault = safeEqual(password, DEFAULT_ADMIN_PASSWORD);
  if (!isDefault && envPass && safeEqual(password, envPass)) return { ok: true, usingDefault: false };
  // Not readJSON(): if this read fails, stop — don't treat it as "no password has been set"
  const stored = await store(STORES.config).get("admin_auth", { type: "json" });
  if (stored?.hash && verifySecret(password, stored)) return { ok: true, usingDefault: isDefault };
  if (isDefault && !stored?.hash && (!envPass || envPass === DEFAULT_ADMIN_PASSWORD)) return { ok: true, usingDefault: true };
  return { ok: false };
}

// ── Enrolment code ───────────────────────────────────────────────────
// Needed once, when a staff member creates their first PIN, so that someone who only knows a
// colleague's name can't claim their account. Shown in the admin console. It is a 4-digit number so
// it is easy to pass on, which makes it guessable — so attempts are capped (see checkEnrolCode).
const ENROL_KEY = "enrol_code_v2";
const OLD_ENROL_KEY = "enrol_code"; // 6-character code used before; still accepted until a new code is made
const ENROL_TRIES_KEY = "enrol_tries";
const ENROL_MAX_TRIES = 10;
const ENROL_WINDOW_MS = 60 * 60 * 1000;

export async function getEnrolCode({ regenerate = false } = {}) {
  const rec = await updateJSON(STORES.config, ENROL_KEY, (cur) =>
    cur?.code && !regenerate ? undefined : { code: String(crypto.randomInt(1000, 10000)), createdAt: new Date().toISOString() });
  if (regenerate) {
    await store(STORES.config).delete(OLD_ENROL_KEY);
    await store(STORES.config).delete(ENROL_TRIES_KEY);
  }
  return rec;
}

/** → { ok } or { ok: false, lockedUntil }. An attempt is counted before the code is compared, so
 *  sending many guesses at once can't get past the cap. */
export async function checkEnrolCode(input) {
  const typed = String(input || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!typed) return { ok: false };
  const now = Date.now();
  const tries = await updateJSON(STORES.config, ENROL_TRIES_KEY, (cur) =>
    cur && now - cur.since < ENROL_WINDOW_MS ? { since: cur.since, count: Math.min(cur.count + 1, ENROL_MAX_TRIES + 1) } : { since: now, count: 1 });
  if (tries.count > ENROL_MAX_TRIES) return { ok: false, lockedUntil: new Date(tries.since + ENROL_WINDOW_MS).toISOString() };
  const [{ code }, old] = await Promise.all([getEnrolCode(), readJSON(STORES.config, OLD_ENROL_KEY)]);
  const ok = safeEqual(typed, code) || (!!old?.code && safeEqual(typed, old.code));
  if (ok) await store(STORES.config).delete(ENROL_TRIES_KEY);
  return { ok };
}

export function bearer(req) {
  return (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
}
