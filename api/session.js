import { cookieToken, readToken, clearCookie, json, getSchool } from '../lib/auth.js';

// Restore a session from the HttpOnly cookie (e.g. after the browser cleared localStorage).
// Keeps the original expiry — it does not extend the 50 days.
export async function GET(req) {
  const token = cookieToken(req);
  const s = readToken(token);
  if (!s) return json({ error: 'no_session' }, 401);
  if (s.role === 'admin') return json({ token, exp: s.exp, profile: { role: 'admin' } });
  const rec = await getSchool(s.sid);
  if (!rec || rec.disabled || Number(rec.rev || 0) !== s.rev) return json({ error: 'no_session' }, 401);
  return json({ token, exp: s.exp, profile: { role: 'school', sid: rec.id, name: rec.name, country: rec.country, askAge: rec.askAge !== false } });
}

// Logout: clear the cookie.
export async function DELETE() {
  return json({ ok: true }, 200, { 'set-cookie': clearCookie() });
}
