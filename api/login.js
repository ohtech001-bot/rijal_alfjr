import { adminCreds, makeToken, safeEq, checkPw, sessionCookie, json, slow, EMAILS, SCHOOLS, tooManyFails, addFail } from '../lib/auth.js';
import { pipeline } from '../lib/db.js';

// One login page for everyone: the email decides whether this is the admin or which school.
export async function POST(req) {
  let b = {};
  try { b = await req.json(); } catch {}
  const email = String(b.email || '').trim().toLowerCase().slice(0, 200);
  const code = String(b.code || '').trim().slice(0, 200);
  if (!email || !code) return json({ error: 'invalid' }, 401);

  try {
    if (await tooManyFails(email)) return json({ error: 'locked' }, 429);

    // admin
    const admin = adminCreds();
    if (admin.email && admin.code && safeEq(email, admin.email)) {
      if (!safeEq(code, admin.code)) { await addFail(email); await slow(); return json({ error: 'invalid' }, 401); }
      const { token, exp } = makeToken('admin');
      return json({ token, exp, profile: { role: 'admin' } }, 200, { 'set-cookie': sessionCookie(token, exp) });
    }
    if (!admin.code) return json({ error: 'not_configured' }, 500);

    // school
    const [sid] = await pipeline([['HGET', EMAILS, email]]);
    const [raw] = sid ? await pipeline([['HGET', SCHOOLS, sid]]) : [null];
    const rec = raw ? JSON.parse(raw) : null;
    if (!rec || !checkPw(code, rec.pw)) { await addFail(email); await slow(); return json({ error: 'invalid' }, 401); }
    if (rec.disabled) return json({ error: 'disabled' }, 403);
    const { token, exp } = makeToken('school', rec.id, rec.rev || 0);
    return json({ token, exp, profile: { role: 'school', sid: rec.id, name: rec.name, country: rec.country, askAge: rec.askAge !== false } },
      200, { 'set-cookie': sessionCookie(token, exp) });
  } catch (e) {
    console.error(e);
    return json({ error: String(e && e.message).includes('not_configured') ? 'db_not_configured' : 'server_error' }, 500);
  }
}
