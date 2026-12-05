import { session, cookieToken, clearCookie, json, getSchool, getCountry, countryValid, makeToken, sessionCookie,
  schoolProfile, countryProfile, schoolExp, countryExp } from '../lib/auth.js';

// Restore / check a session (from the bearer token or the HttpOnly cookie).
// Once the challenge has started, the login is stretched to "challenge length + 20 days".
export async function GET(req) {
  const s = session(req);
  if (!s) return json({ error: 'no_session' }, 401);
  const token = req.headers.get('authorization')?.slice(7) || cookieToken(req);
  try {
    if (s.role === 'admin') return json({ token, exp: s.exp, profile: { role: 'admin' } });
    let profile, exp;
    if (s.role === 'country') {
      const rec = await getCountry(s.sid);
      if (!countryValid(rec, s.rev)) return json({ error: 'no_session' }, 401);
      profile = countryProfile(rec); exp = countryExp(rec);
    } else {
      const rec = await getSchool(s.sid);
      if (!rec || rec.disabled || Number(rec.rev || 0) !== s.rev) return json({ error: 'no_session' }, 401);
      profile = schoolProfile(rec); exp = await schoolExp(rec.id);
    }
    if (exp > s.exp + 3600e3) {                       // longer than the current login → issue a new one
      const t = makeToken(s.role, s.sid, s.rev, exp);
      return json({ token: t.token, exp: t.exp, profile }, 200, { 'set-cookie': sessionCookie(t.token, t.exp) });
    }
    return json({ token, exp: s.exp, profile });
  } catch (e) {
    console.error(e);
    return json({ error: 'server_error' }, 500);
  }
}

// Logout: clear the cookie.
export async function DELETE() {
  return json({ ok: true }, 200, { 'set-cookie': clearCookie() });
}
