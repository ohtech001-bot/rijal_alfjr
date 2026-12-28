import { session, json, hashPw, SCHOOLS, EMAILS, COUNTRIES, schoolKeys } from '../lib/auth.js';
import { pipeline, writeBatchCmd } from '../lib/db.js';
import { numberCmd } from '../lib/school.js';
import { randomBytes } from 'node:crypto';

/* Owner only: countries (with a supervisor account, or none) and their schools.
   Nothing here deletes data except the explicit "delete school" action (which needs the exact name). */
const isAdmin = (req) => { const s = session(req); return s && s.role === 'admin'; };
const isEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 120;
const clean = (s, max = 80) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
const pw6 = (v) => String(v || '').trim().length >= 6;
const pubSchool = (r, count) => ({ id: r.id, cid: r.cid || null, name: r.name, email: r.email, askAge: r.askAge !== false, askPhone: !!r.askPhone, askQr: !!r.askQr,
  disabled: !!r.disabled, createdAt: r.createdAt, contestants: count ?? 0 });
const pubCountry = (c) => ({ id: c.id, name: c.name, email: c.email || '', hasLogin: !!c.pw, askAge: c.askAge !== false, askPhone: !!c.askPhone, askQr: !!c.askQr,
  disabled: !!c.disabled, createdAt: c.createdAt });
const newId = () => randomBytes(6).toString('hex');

async function loadAll() {
  const [sf, cf] = await pipeline([['HGETALL', SCHOOLS], ['HGETALL', COUNTRIES]]);
  const parse = (flat) => { const out = []; for (let i = 0; i < (flat || []).length; i += 2) { try { out.push(JSON.parse(flat[i + 1])); } catch {} } return out; };
  return { schools: parse(sf), countries: parse(cf) };
}

/* Schools created before countries existed: each becomes a country with the same name holding just
   that school. Only adds records/fields — the school, its login and all its data stay as they are. */
async function migrate(all) {
  const have = new Set(all.countries.map((c) => c.id));
  const cmds = [];
  for (const s of all.schools) {
    if (s.cid && have.has(s.cid)) continue;
    const cid = s.cid || 'c' + s.id;
    if (!have.has(cid)) {
      const c = { id: cid, name: s.name, email: '', pw: '', ed: '', rev: 1, askAge: s.askAge !== false, createdAt: s.createdAt || Date.now(), legacy: true };
      all.countries.push(c); have.add(cid);
      cmds.push(['HSET', COUNTRIES, cid, JSON.stringify(c)]);
    }
    if (s.cid !== cid) { s.cid = cid; cmds.push(['HSET', SCHOOLS, s.id, JSON.stringify(s)]); }
  }
  if (cmds.length) await pipeline(cmds);
}

export async function GET(req) {
  if (!isAdmin(req)) return json({ error: 'unauthorized' }, 401);
  try {
    const all = await loadAll();
    await migrate(all);
    const counts = all.schools.length ? await pipeline(all.schools.map((r) => ['HLEN', schoolKeys(r.id).c])) : [];
    const byC = {};
    all.schools.forEach((r, i) => (byC[r.cid] ||= []).push(pubSchool(r, counts[i])));
    const countries = all.countries.map((c) => ({ ...pubCountry(c),
      schools: (byC[c.id] || []).sort((a, b) => a.createdAt - b.createdAt) })).sort((a, b) => a.createdAt - b.createdAt);
    return json({ countries });
  } catch (e) { console.error(e); return json({ error: 'server_error' }, 500); }
}

export async function POST(req) {
  if (!isAdmin(req)) return json({ error: 'unauthorized' }, 401);
  let b = {};
  try { b = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
  try {
    if (b.action === 'createCountry') return await createCountry(b);
    if (b.action === 'updateCountry') return await updateCountry(b);
    if (b.action === 'addSchool') return await addSchool(b);
    if (b.action === 'update') return await updateSchool(b);
    if (b.action === 'delete') return await removeSchool(b);
    return json({ error: 'bad_action' }, 400);
  } catch (e) { console.error(e); return json({ error: 'server_error' }, 500); }
}

// one account (country supervisor or school): name, email, password, past-day password
function account(b, creating, prefix = '') {
  const name = clean(b.name), email = String(b.email || '').trim().toLowerCase();
  if (name.length < 2) return { error: prefix + 'bad_name' };
  if (!isEmail(email)) return { error: prefix + 'bad_email' };
  if ((creating || b.password) && !pw6(b.password)) return { error: prefix + 'short_password' };
  if ((creating || b.editPassword) && !pw6(b.editPassword)) return { error: prefix + 'short_editPassword' };
  return { name, email };
}
async function emailsFree(list, exceptId) {
  const refs = await pipeline([['HMGET', EMAILS, ...list]]);
  const taken = (refs[0] || []).findIndex((r) => r && r !== exceptId && r !== 'c:' + exceptId);
  return taken < 0 ? null : list[taken];
}

// a country without a supervisor (e.g. one school) has only a name: the owner manages it
const nameOnly = (b) => { const name = clean(b.name); return name.length < 2 ? { error: 'bad_name' } : { name, email: '' }; };

async function createCountry(b) {
  const noSup = b.noSupervisor === true;
  const c = noSup ? nameOnly(b) : account(b, true);
  if (c.error) return json(c, 400);
  const list = Array.isArray(b.schools) ? b.schools : [];
  if (!list.length || list.length > 100) return json({ error: 'bad_schools' }, 400);
  const schools = [];
  for (let i = 0; i < list.length; i++) {
    const s = account(list[i], true, `s${i}:`);
    if (s.error) return json(s, 400);
    schools.push({ ...s, password: String(list[i].password).trim(), editPassword: String(list[i].editPassword).trim() });
  }
  const emails = [...(noSup ? [] : [c.email]), ...schools.map((s) => s.email)];
  const dup = emails.find((e, i) => emails.indexOf(e) !== i);
  if (dup) return json({ error: 'email_repeated', email: dup }, 400);
  const taken = await emailsFree(emails);
  if (taken) return json({ error: 'email_taken', email: taken }, 409);

  const askAge = b.askAge !== false, askPhone = b.askPhone === true, askQr = b.askQr === true, now = Date.now();
  const crec = { id: newId(), ...c, pw: noSup ? '' : hashPw(String(b.password).trim()), ed: noSup ? '' : hashPw(String(b.editPassword).trim()),
    rev: 1, askAge, askPhone, askQr, disabled: false, createdAt: now };
  const cmds = [['HSET', COUNTRIES, crec.id, JSON.stringify(crec)]];
  if (!noSup) cmds.push(['HSET', EMAILS, crec.email, 'c:' + crec.id]);
  const out = [];
  schools.forEach((s, i) => {
    const rec = { id: newId(), cid: crec.id, name: s.name, email: s.email, tz: 'Asia/Jerusalem', pw: hashPw(s.password),
      ed: hashPw(s.editPassword), askAge, askPhone, askQr, rev: 1, disabled: false, createdAt: now + i };
    cmds.push(['HSET', SCHOOLS, rec.id, JSON.stringify(rec)], ['HSET', EMAILS, rec.email, rec.id]);
    out.push(pubSchool(rec, 0));
  });
  await pipeline(cmds);
  return json({ ok: true, country: { ...pubCountry(crec), schools: out } });
}

async function updateCountry(b) {
  const [raw] = await pipeline([['HGET', COUNTRIES, String(b.id || '')]]);
  if (!raw) return json({ error: 'not_found' }, 404);
  const crec = JSON.parse(raw);
  const reg = () => { if (typeof b.askAge === 'boolean') crec.askAge = b.askAge; if (typeof b.askPhone === 'boolean') crec.askPhone = b.askPhone; if (typeof b.askQr === 'boolean') crec.askQr = b.askQr; };
  // still without a supervisor: only the name and the defaults for new schools change
  if (!crec.pw && (b.noSupervisor === true || !String(b.email || '').trim())) {
    const n = nameOnly(b);
    if (n.error) return json(n, 400);
    crec.name = n.name; reg(); delete crec.legacy;
    await pipeline([['HSET', COUNTRIES, crec.id, JSON.stringify(crec)]]);
    return json({ ok: true, country: pubCountry(crec) });
  }
  // a country without a supervisor gets one here: setting it needs both passwords
  const c = account(b, !crec.pw);
  if (c.error) return json(c, 400);
  const cmds = [];
  let logout = false;
  if (c.email !== crec.email) {
    const taken = await emailsFree([c.email], crec.id);
    if (taken) return json({ error: 'email_taken', email: taken }, 409);
    if (crec.email) cmds.push(['HDEL', EMAILS, crec.email]);
    cmds.push(['HSET', EMAILS, c.email, 'c:' + crec.id]);
    logout = true;
  }
  crec.name = c.name; crec.email = c.email;
  if (pw6(b.password)) { crec.pw = hashPw(String(b.password).trim()); logout = true; }
  if (pw6(b.editPassword)) crec.ed = hashPw(String(b.editPassword).trim());
  reg();   // defaults for new schools of this country
  delete crec.legacy;
  if (logout) crec.rev = (Number(crec.rev) || 0) + 1;      // signs the supervisor's devices out
  cmds.push(['HSET', COUNTRIES, crec.id, JSON.stringify(crec)]);
  await pipeline(cmds);
  return json({ ok: true, country: pubCountry(crec) });
}

async function addSchool(b) {
  const [craw] = await pipeline([['HGET', COUNTRIES, String(b.cid || '')]]);
  if (!craw) return json({ error: 'not_found' }, 404);
  const crec = JSON.parse(craw);
  const s = account(b, true);
  if (s.error) return json(s, 400);
  if (await emailsFree([s.email])) return json({ error: 'email_taken', email: s.email }, 409);
  const rec = { id: newId(), cid: crec.id, ...s, tz: 'Asia/Jerusalem', pw: hashPw(String(b.password).trim()),
    ed: hashPw(String(b.editPassword).trim()), askAge: typeof b.askAge === 'boolean' ? b.askAge : crec.askAge !== false,
    askPhone: typeof b.askPhone === 'boolean' ? b.askPhone : !!crec.askPhone,
    askQr: typeof b.askQr === 'boolean' ? b.askQr : !!crec.askQr,
    rev: 1, disabled: false, createdAt: Date.now() };
  await pipeline([['HSET', SCHOOLS, rec.id, JSON.stringify(rec)], ['HSET', EMAILS, rec.email, rec.id]]);
  return json({ ok: true, school: pubSchool(rec, 0) });
}

async function updateSchool(b) {
  const [raw] = await pipeline([['HGET', SCHOOLS, String(b.id || '')]]);
  if (!raw) return json({ error: 'not_found' }, 404);
  const rec = JSON.parse(raw);
  const v = account({ ...b, name: b.name ?? rec.name, email: b.email ?? rec.email }, false);
  if (v.error) return json(v, 400);
  const cmds = [];
  let logout = false;
  if (v.email !== rec.email) {
    const taken = await emailsFree([v.email], rec.id);
    if (taken) return json({ error: 'email_taken', email: taken }, 409);
    cmds.push(['HDEL', EMAILS, rec.email], ['HSET', EMAILS, v.email, rec.id]);
    logout = true;
  }
  // name / age-mode changes reach the school's phones on their next sync (no logout)
  const notify = v.name !== rec.name || (typeof b.askAge === 'boolean' && b.askAge !== (rec.askAge !== false))
    || (typeof b.askPhone === 'boolean' && b.askPhone !== !!rec.askPhone)
    || (typeof b.askQr === 'boolean' && b.askQr !== !!rec.askQr);
  const qrOn = b.askQr === true && !rec.askQr;
  rec.name = v.name; rec.email = v.email;
  if (typeof b.askAge === 'boolean') rec.askAge = b.askAge;
  if (typeof b.askPhone === 'boolean') rec.askPhone = b.askPhone;
  if (typeof b.askQr === 'boolean') rec.askQr = b.askQr;
  if (pw6(b.password)) { rec.pw = hashPw(String(b.password).trim()); logout = true; }
  if (pw6(b.editPassword)) rec.ed = hashPw(String(b.editPassword).trim());
  if (typeof b.disabled === 'boolean' && b.disabled !== !!rec.disabled) { rec.disabled = b.disabled; logout = true; }
  if (logout) rec.rev = (Number(rec.rev) || 0) + 1;    // signs out the school's devices
  cmds.push(['HSET', SCHOOLS, rec.id, JSON.stringify(rec)]);
  if (notify) { const k = schoolKeys(rec.id); cmds.push(writeBatchCmd([k.c, k.m, k.a, k.v, k.l], [{ cmds: [], log: { t: 'school' } }])); }
  await pipeline(cmds);
  // QR cards switched on: the contestants already registered get their serial numbers now (their records don't change)
  if (qrOn) await numberExisting(schoolKeys(rec.id));
  const [count] = await pipeline([['HLEN', schoolKeys(rec.id).c]]);
  return json({ ok: true, school: pubSchool(rec, count) });
}

async function numberExisting(k) {
  const [vals] = await pipeline([['HGETALL', k.c]]);
  const cs = [];
  for (let i = 1; i < (vals || []).length; i += 2) { try { cs.push(JSON.parse(vals[i])); } catch {} }
  if (cs.length) await pipeline([numberCmd(k, cs)]);
}

async function removeSchool(b) {
  const [raw] = await pipeline([['HGET', SCHOOLS, String(b.id || '')]]);
  if (!raw) return json({ error: 'not_found' }, 404);
  const rec = JSON.parse(raw);
  // the owner must type the school's exact name — protects against a mistaken tap
  if (clean(b.confirm) !== rec.name) return json({ error: 'confirm_mismatch' }, 400);
  const k = schoolKeys(rec.id);
  await pipeline([['DEL', k.c, k.m, k.a, k.v, k.l, k.r, k.n], ['HDEL', EMAILS, rec.email], ['HDEL', SCHOOLS, rec.id]]);
  return json({ ok: true });
}
