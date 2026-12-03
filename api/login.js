import { creds, makeToken, safeEq, sessionCookie, json } from '../lib/auth.js';

export async function POST(req) {
  const { email, code } = creds();
  if (!email || !code) return json({ error: 'not_configured' }, 500);

  let b = {};
  try { b = await req.json(); } catch {}

  const okEmail = safeEq(String(b.email || '').trim().toLowerCase(), email);
  const okCode = safeEq(String(b.code || '').trim(), code);
  if (!(okEmail && okCode)) {
    await new Promise((r) => setTimeout(r, 400)); // slow down guessing
    return json({ error: 'invalid' }, 401);
  }
  const { token, exp } = makeToken(); // valid for 50 days from this login
  return json({ token, exp }, 200, { 'set-cookie': sessionCookie(token, exp) });
}
