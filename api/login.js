import { adminCreds, makeToken, safeEq, checkPw, sessionCookie, json, slow, EMAILS, SCHOOLS, COUNTRIES,
  tooManyFails, addFail, schoolProfile, countryProfile, schoolExp, countryExp } from '../lib/auth.js';
import { pipeline } from '../lib/db.js';

// One login page for everyone: the email decides whether this is the owner, a country supervisor or a school.
export async function POST(req) {
  let b = {};
  try { b = await req.json(); } catch {}
  const email = String(b.email || '').trim().toLowerCase().slice(0, 200);
  const code = String(b.code || '').trim().slice(0, 200);
  if (!email || !code) return json({ error: 'invalid' }, 401);

  try {
    if (await tooManyFails(email)) return json({ error: 'locked' }, 429);

    // owner
    const admin = adminCreds();
    if (admin.email && admin.code && safeEq(email, admin.email)) {
      if (!safeEq(code, admin.code)) { await addFail(email); await slow(); return json({ error: 'invalid' }, 401); }
      const { token, exp } = makeToken('admin');
      return json({ token, exp, profile: { role: 'admin' } }, 200, { 'set-cookie': sessionCookie(token, exp) });
    }
    if (!admin.code) return json({ error: 'not_configured' }, 500);

    const [ref] = await pipeline([['HGET', EMAILS, email]]);
    const isCountry = typeof ref === 'string' && ref.startsWith('c:');
    const [raw] = ref ? await pipeline([['HGET', isCountry ? COUNTRIES : SCHOOLS, isCountry ? ref.slice(2) : ref]]) : [null];
    const rec = raw ? JSON.parse(raw) : null;
    if (!rec || !rec.pw || !checkPw(code, rec.pw)) { await addFail(email); await slow(); return json({ error: 'invalid' }, 401); }
    if (rec.disabled) return json({ error: 'disabled' }, 403);

    if (isCountry) {
      const { token, exp } = makeToken('country', rec.id, rec.rev || 0, countryExp(rec));
      return json({ token, exp, profile: countryProfile(rec) }, 200, { 'set-cookie': sessionCookie(token, exp) });
    }
    const { token, exp } = makeToken('school', rec.id, rec.rev || 0, await schoolExp(rec.id));
    return json({ token, exp, profile: schoolProfile(rec) }, 200, { 'set-cookie': sessionCookie(token, exp) });
  } catch (e) {
    console.error(e);
    return json({ error: String(e && e.message).includes('not_configured') ? 'db_not_configured' : 'server_error' }, 500);
  }
}
