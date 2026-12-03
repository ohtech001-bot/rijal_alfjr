import { actingSchool, getSchool, schoolValid, checkPw, makeUnlock, adminCreds, safeEq, json, slow } from '../lib/auth.js';

// The school's "past day" password opens editing of past days for 5 minutes.
// The admin (when viewing a school) may also use the admin password.
export async function POST(req) {
  const who = actingSchool(req);
  if (!who) return json({ error: 'unauthorized' }, 401);
  let b = {};
  try { b = await req.json(); } catch {}
  const code = String(b.code || '').trim().slice(0, 200);
  try {
    const rec = await getSchool(who.sid);
    if (!schoolValid(rec, who)) return json({ error: 'unauthorized' }, 401);
    const ok = checkPw(code, rec.ed) || (who.admin && safeEq(code, adminCreds().code));
    if (!ok) { await slow(); return json({ error: 'invalid' }, 403); }
    return json(makeUnlock(who.sid));
  } catch (e) {
    console.error(e);
    return json({ error: 'server_error' }, 500);
  }
}
