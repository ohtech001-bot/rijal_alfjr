import { createHmac, timingSafeEqual, scryptSync, randomBytes } from 'node:crypto';
import { pipeline } from './db.js';

/*
  Accounts
  - Admin (owner): APP_EMAIL / APP_CODE from Vercel environment variables. Manages countries and schools.
  - Country supervisor: email + password + past-day password; sees all the country's schools,
    can enter any of them, and starts / ends / sets the length for all of them at once.
  - School: email + password + "past day" password, created by the admin, stored in Redis
    (passwords are hashed with scrypt — never stored as text).
  Token = "<exp36>.<role>.<schoolId>.<rev>.<hmac>" — self-contained, checked without a database
  call on every poll; writes and full loads also check the school's "rev", so changing a
  school's password or disabling it logs its devices out.
*/
export const SESSION_DAYS = 50;
const TTL_MS = SESSION_DAYS * 864e5;
const COOKIE = 'rf_session';

export const SCHOOLS = 'rf:schools';   // HASH schoolId -> JSON record
export const EMAILS = 'rf:emails';     // HASH email -> schoolId, or 'c:<countryId>' for a supervisor
export const COUNTRIES = 'rf:countries'; // HASH countryId -> JSON record (supervisor account + settings)
export const schoolKeys = (sid) => {
  const p = `rf:s:${sid}:`;
  // r = names from a bulk attendance list that were not found in the school (waiting for review)
  // n = serial numbers (contestantId -> number) of schools that record attendance with QR cards
  return { c: p + 'c', m: p + 'm', a: p + 'a', v: p + 'v', l: p + 'l', r: p + 'r', n: p + 'n' };
};

export function adminCreds() {
  return {
    email: String(process.env.APP_EMAIL || '').trim().toLowerCase(),
    code: String(process.env.APP_CODE || '').trim(),
  };
}
const secret = () => process.env.AUTH_SECRET || adminCreds().code;

/* ---- password hashing ---- */
export function hashPw(pw) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(String(pw), salt, 32).toString('hex');
}
export function checkPw(pw, stored) {
  const [salt, h] = String(stored || '').split(':');
  if (!salt || !h) return false;
  return safeEq(scryptSync(String(pw), salt, 32).toString('hex'), h);
}

/* ---- session tokens ---- */
const sign = (body) => createHmac('sha256', secret()).update('rf2:' + body).digest('hex');
export function makeToken(role, sid = '-', rev = 0, exp = Date.now() + TTL_MS) {
  const body = `${exp.toString(36)}.${role}.${sid}.${rev}`;
  return { token: body + '.' + sign(body), exp };
}
export function readToken(t) {
  const parts = String(t || '').split('.');
  if (parts.length !== 5) return null;
  const [e, role, sid, rev, s] = parts;
  const exp = parseInt(e, 36);
  if (!exp || exp < Date.now() || !secret()) return null;
  if (!safeEq(s, sign(parts.slice(0, 4).join('.')))) return null;
  if (role !== 'admin' && role !== 'school' && role !== 'country') return null;
  return { role, sid, rev: Number(rev) || 0, exp };
}

export function safeEq(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && timingSafeEqual(A, B);
}

export function cookieToken(req) {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : '';
}
function bearer(req) {
  const h = req.headers.get('authorization') || '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}
export function session(req) {
  return readToken(bearer(req)) || readToken(cookieToken(req));
}

/* Which school does this request act on?
   - school account: its own school
   - admin: the school named in the "X-School" header (admin opening a school) */
export function actingSchool(req) {
  const s = session(req);
  if (!s) return null;
  if (s.role === 'school') return { sid: s.sid, rev: s.rev, admin: false };
  const sid = String(req.headers.get('x-school') || '');
  if (!/^[a-z0-9]{6,24}$/.test(sid)) return null;
  // a country supervisor may act inside any school of its country (checked in schoolValid)
  if (s.role === 'country') return { sid, rev: null, admin: false, country: s.sid, crev: s.rev };
  return { sid, rev: null, admin: true };
}
// is the school still valid for this session? (deleted / disabled / password changed → no)
export function schoolValid(rec, who) {
  if (who.country) return !!rec && rec.cid === who.country;
  if (!rec || rec.disabled && !who.admin) return false;
  return who.admin || Number(rec.rev || 0) === who.rev;
}
// supervisor session still valid? (deleted / disabled / password changed → no)
export const countryValid = (crec, crev) => !!crec && !crec.disabled && Number(crec.rev || 0) === Number(crev);
export async function getCountry(cid) {
  const [raw] = await pipeline([['HGET', COUNTRIES, cid]]);
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}
/* How long a login lasts: the whole challenge + 20 days (e.g. 30 days → 50 days from day 1).
   Before the challenge starts: 50 days from now. Never less than 1 day, so a late login still works. */
export function sessionExpFor(startDate, days, now = Date.now()) {
  if (!startDate || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return now + TTL_MS;
  const [y, m, d] = startDate.split('-').map(Number);
  const end = Date.UTC(y, m - 1, d) + ((Number(days) || 30) + 20 + 1) * 864e5;
  return Math.max(end, now + 864e5);
}
// The profile each role gets after login (also returned by /api/session)
export const schoolProfile = (rec) => ({ role: 'school', sid: rec.id, cid: rec.cid || null, name: rec.name, askAge: rec.askAge !== false, askPhone: !!rec.askPhone, askQr: !!rec.askQr });
export const countryProfile = (rec) => ({ role: 'country', cid: rec.id, name: rec.name });

// A login lasts the whole challenge + 20 days (see sessionExpFor)
export async function schoolExp(sid) {
  const [m] = await pipeline([['HMGET', schoolKeys(sid).m, 'startDate', 'days']]);
  return sessionExpFor(m && m[0], m && m[1]);
}
export const countryExp = (rec) => sessionExpFor(rec.startDate, rec.days);

export async function getSchool(sid) {
  const [raw] = await pipeline([['HGET', SCHOOLS, sid]]);
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

/* ---- past-day unlock (5 minutes, per school) ---- */
export const UNLOCK_MS = 5 * 60 * 1000;
const signUnlock = (sid, exp) => createHmac('sha256', secret()).update(`rf2-unlock:${sid}:${exp}`).digest('hex');
export function makeUnlock(sid) {
  const exp = Date.now() + UNLOCK_MS;
  return { unlock: exp.toString(36) + '.' + signUnlock(sid, exp), exp };
}
export function verifyUnlock(sid, t, graceMs = 0) {
  const [e, s] = String(t || '').split('.');
  const exp = parseInt(e, 36);
  if (!exp || !s || exp + graceMs < Date.now()) return false;
  return safeEq(s, signUnlock(sid, exp));
}

/* ---- simple login throttling: 10 wrong attempts per email → wait 15 minutes ---- */
export async function tooManyFails(email) {
  const [n] = await pipeline([['GET', 'rf:fail:' + email]]);
  return Number(n || 0) >= 10;
}
export async function addFail(email) {
  await pipeline([['INCR', 'rf:fail:' + email], ['EXPIRE', 'rf:fail:' + email, 900]]);
}

// HttpOnly cookie set by the server: survives Safari's 7-day cap on script storage.
export function sessionCookie(token, exp) {
  const maxAge = Math.max(0, Math.floor((exp - Date.now()) / 1000));
  return `${COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}
export const clearCookie = () => `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}
export const slow = () => new Promise((r) => setTimeout(r, 400));
