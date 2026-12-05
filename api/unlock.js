import { actingSchool, getSchool, getCountry, schoolValid, countryValid, checkPw, makeUnlock, adminCreds, safeEq, json, slow } from '../lib/auth.js';

// The past-day password opens editing of past days for 5 minutes; it is also needed to end or restart
// the challenge. Accepted: the school's own password, the country supervisor's (inside its schools),
// or the owner's main password.
export async function POST(req) {
  const who = actingSchool(req);
  if (!who) return json({ error: 'unauthorized' }, 401);
  let b = {};
  try { b = await req.json(); } catch {}
  const code = String(b.code || '').trim().slice(0, 200);
  try {
    const rec = await getSchool(who.sid);
    if (!schoolValid(rec, who)) return json({ error: 'unauthorized' }, 401);
    let ok = checkPw(code, rec.ed) || (who.admin && safeEq(code, adminCreds().code));
    if (!ok && who.country) {
      const crec = await getCountry(who.country);
      if (!countryValid(crec, who.crev)) return json({ error: 'unauthorized' }, 401);
      ok = checkPw(code, crec.ed);
    }
    if (!ok) { await slow(); return json({ error: 'invalid' }, 403); }
    return json(makeUnlock(who.sid));
  } catch (e) {
    console.error(e);
    return json({ error: 'server_error' }, 500);
  }
}
