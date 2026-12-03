import { session, json, hashPw, SCHOOLS, EMAILS, schoolKeys } from '../lib/auth.js';
import { pipeline, writeBatchCmd } from '../lib/db.js';
import { randomBytes } from 'node:crypto';

// Admin only: list / create / update / delete schools.
const isAdmin = (req) => { const s = session(req); return s && s.role === 'admin'; };
const isEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 120;
const isTz = (tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };
const clean = (s, max = 80) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
const pub = (r, count) => ({ id: r.id, name: r.name, country: r.country, tz: r.tz, email: r.email,
  askAge: r.askAge !== false, disabled: !!r.disabled, createdAt: r.createdAt, contestants: count ?? 0 });

async function allSchools() {
  const [flat] = await pipeline([['HGETALL', SCHOOLS]]);
  const out = [];
  for (let i = 0; i < (flat || []).length; i += 2) { try { out.push(JSON.parse(flat[i + 1])); } catch {} }
  return out;
}

export async function GET(req) {
  if (!isAdmin(req)) return json({ error: 'unauthorized' }, 401);
  try {
    const list = await allSchools();
    const counts = list.length ? await pipeline(list.map((r) => ['HLEN', schoolKeys(r.id).c])) : [];
    const schools = list.map((r, i) => pub(r, counts[i])).sort((a, b) => a.createdAt - b.createdAt);
    return json({ schools });
  } catch (e) { console.error(e); return json({ error: 'server_error' }, 500); }
}

export async function POST(req) {
  if (!isAdmin(req)) return json({ error: 'unauthorized' }, 401);
  let b = {};
  try { b = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
  try {
    if (b.action === 'create') return await create(b);
    if (b.action === 'update') return await update(b);
    if (b.action === 'delete') return await remove(b);
    return json({ error: 'bad_action' }, 400);
  } catch (e) { console.error(e); return json({ error: 'server_error' }, 500); }
}

function validate(b, creating) {
  const name = clean(b.name), country = clean(b.country, 60);
  const email = String(b.email || '').trim().toLowerCase();
  const tz = String(b.tz || 'Asia/Jerusalem');
  if (name.length < 2) return { error: 'bad_name' };
  if (!isEmail(email)) return { error: 'bad_email' };
  if (!isTz(tz)) return { error: 'bad_tz' };
  for (const k of ['password', 'editPassword']) {
    const v = String(b[k] || '');
    if ((creating || v) && v.trim().length < 6) return { error: 'short_' + k };
  }
  return { name, country, email, tz };
}

async function create(b) {
  const v = validate(b, true);
  if (v.error) return json(v, 400);
  const [taken] = await pipeline([['HGET', EMAILS, v.email]]);
  if (taken) return json({ error: 'email_taken' }, 409);
  const id = randomBytes(6).toString('hex');
  const rec = { id, ...v, pw: hashPw(String(b.password).trim()), ed: hashPw(String(b.editPassword).trim()),
    askAge: b.askAge !== false, rev: 1, disabled: false, createdAt: Date.now() };
  await pipeline([['HSET', SCHOOLS, id, JSON.stringify(rec)], ['HSET', EMAILS, v.email, id]]);
  return json({ ok: true, school: pub(rec, 0) });
}

async function update(b) {
  const [raw] = await pipeline([['HGET', SCHOOLS, String(b.id || '')]]);
  if (!raw) return json({ error: 'not_found' }, 404);
  const rec = JSON.parse(raw);
  const v = validate({ ...rec, ...b, password: b.password || '', editPassword: b.editPassword || '' }, false);
  if (v.error) return json(v, 400);
  const cmds = [];
  let logout = false;
  if (v.email !== rec.email) {
    const [taken] = await pipeline([['HGET', EMAILS, v.email]]);
    if (taken && taken !== rec.id) return json({ error: 'email_taken' }, 409);
    cmds.push(['HDEL', EMAILS, rec.email], ['HSET', EMAILS, v.email, rec.id]);
    logout = true;
  }
  // name / age-mode changes reach the school's phones on their next sync (no logout)
  const notify = v.name !== rec.name || (typeof b.askAge === 'boolean' && b.askAge !== (rec.askAge !== false));
  Object.assign(rec, v);
  if (typeof b.askAge === 'boolean') rec.askAge = b.askAge;
  if (String(b.password || '').trim()) { rec.pw = hashPw(String(b.password).trim()); logout = true; }
  if (String(b.editPassword || '').trim()) rec.ed = hashPw(String(b.editPassword).trim());
  if (typeof b.disabled === 'boolean' && b.disabled !== !!rec.disabled) { rec.disabled = b.disabled; logout = true; }
  if (logout) rec.rev = (Number(rec.rev) || 0) + 1;    // signs out the school's devices
  cmds.push(['HSET', SCHOOLS, rec.id, JSON.stringify(rec)]);
  if (notify) { const k = schoolKeys(rec.id); cmds.push(writeBatchCmd([k.c, k.m, k.a, k.v, k.l], [{ cmds: [], log: { t: 'school' } }])); }
  await pipeline(cmds);
  const [count] = await pipeline([['HLEN', schoolKeys(rec.id).c]]);
  return json({ ok: true, school: pub(rec, count) });
}

async function remove(b) {
  const [raw] = await pipeline([['HGET', SCHOOLS, String(b.id || '')]]);
  if (!raw) return json({ error: 'not_found' }, 404);
  const rec = JSON.parse(raw);
  // the admin must type the school's exact name — protects against a mistaken tap
  if (clean(b.confirm) !== rec.name) return json({ error: 'confirm_mismatch' }, 400);
  const k = schoolKeys(rec.id);
  await pipeline([['DEL', k.c, k.m, k.a, k.v, k.l], ['HDEL', EMAILS, rec.email], ['HDEL', SCHOOLS, rec.id]]);
  return json({ ok: true });
}
