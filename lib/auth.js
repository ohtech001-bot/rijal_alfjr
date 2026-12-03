import { createHmac, timingSafeEqual } from 'node:crypto';

export const SESSION_DAYS = 50;
const TTL_MS = SESSION_DAYS * 864e5;
const COOKIE = 'rf_session';

// Credentials live in Vercel environment variables — never in the repository.
export function creds() {
  return {
    email: String(process.env.APP_EMAIL || '').trim().toLowerCase(),
    code: String(process.env.APP_CODE || '').trim(),
  };
}

function sign(exp) {
  const { email, code } = creds();
  const secret = process.env.AUTH_SECRET || code;
  return createHmac('sha256', secret).update(`rf:${email}:${exp}`).digest('hex');
}

// Token = "<expiry base36>.<hmac>". Self-contained: no session storage needed.
// Changing APP_CODE (or AUTH_SECRET) invalidates every session immediately.
export function makeToken() {
  const exp = Date.now() + TTL_MS;
  return { token: exp.toString(36) + '.' + sign(exp), exp };
}

export function verifyToken(t) {
  const [e, s] = String(t || '').split('.');
  const exp = parseInt(e, 36);
  if (!exp || !s || exp < Date.now()) return null;
  return safeEq(s, sign(exp)) ? exp : null;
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

export function authed(req) {
  const { email, code } = creds();
  if (!email || !code) return false;
  return !!(verifyToken(bearer(req)) || verifyToken(cookieToken(req)));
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
