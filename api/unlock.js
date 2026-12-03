import { authed, code2, makeUnlock, safeEq, json } from '../lib/auth.js';

// Second password (APP_CODE2) that opens editing of past days for 5 minutes.
export async function POST(req) {
  if (!authed(req)) return json({ error: 'unauthorized' }, 401);
  if (!code2()) return json({ error: 'not_configured' }, 500);
  let b = {};
  try { b = await req.json(); } catch {}
  if (!safeEq(String(b.code || '').trim(), code2())) {
    await new Promise((r) => setTimeout(r, 400)); // slow down guessing
    return json({ error: 'invalid' }, 403);
  }
  return json(makeUnlock());
}
