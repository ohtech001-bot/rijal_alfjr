import { session, json, checkPw, safeEq, adminCreds, getCountry, countryValid, getSchool, slow,
  SCHOOLS, COUNTRIES, schoolKeys } from '../lib/auth.js';
import { pipeline, writeBatchCmd } from '../lib/db.js';
import { parseHash, plan, dayNum, isDate, isDay, DEFAULT_DAYS, MAX_DAYS } from '../lib/school.js';

/*
  One country = several schools. Used by:
  - the country supervisor (and the owner): list of schools, statistics of all schools, and
    start / end / restart / length for all schools at once
  - every school: the country-wide ranking and where its own students stand in it
  Statistics are computed here from the schools' data and kept ~30 s in memory, so many schools
  opening the ranking in the same minutes cost the database almost nothing.
*/

// who is asking, and for which country
async function caller(req, cidParam) {
  const s = session(req);
  if (!s) return null;
  if (s.role === 'admin') return cidParam ? { role: 'admin', cid: cidParam } : null;
  if (s.role === 'country') {
    const crec = await getCountry(s.sid);
    return countryValid(crec, s.rev) ? { role: 'country', cid: s.sid, crec } : null;
  }
  if (s.role === 'school') {
    const rec = await getSchool(s.sid);
    if (!rec || rec.disabled || Number(rec.rev || 0) !== s.rev) return null;
    return { role: 'school', cid: rec.cid || null, sid: rec.id };
  }
  return null;
}

async function countrySchools(cid) {
  const [flat] = await pipeline([['HGETALL', SCHOOLS]]);
  const out = [];
  for (let i = 0; i < (flat || []).length; i += 2) {
    try { const r = JSON.parse(flat[i + 1]); if (r.cid === cid) out.push(r); } catch {}
  }
  return out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

// where a school stands today: day number, last counted day, closed days
function schoolDay(m, tz, now) {
  const days = Number(m.days) || DEFAULT_DAYS;
  if (!m.startDate) return { started: false, days };
  const raw = dayNum(m.startDate, now, tz);
  const ended = m.ended === '1';
  const cur = ended ? (Number(m.endDay) || 1) : Math.max(1, Math.min(days, raw));
  return { started: true, days, raw, ended, cur, startDate: m.startDate, today: !ended && raw >= 1 && raw <= days ? raw : 0 };
}

const cache = new Map();   // cid -> { at, data }
async function compute(cid, maxAgeMs) {
  const hit = cache.get(cid);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.data;
  const now = Date.now();
  const schools = await countrySchools(cid);
  const res = schools.length ? await pipeline(schools.flatMap((r) => { const k = schoolKeys(r.id); return [['HGETALL', k.c], ['HGETALL', k.m], ['HGETALL', k.a]]; })) : [];
  const outSchools = [], students = [];
  schools.forEach((r, i) => {
    const cs = parseHash(res[i * 3]), m = parseHash(res[i * 3 + 1]), a = parseHash(res[i * 3 + 2]);
    const st = schoolDay(m, r.tz || 'Asia/Jerusalem', now);
    let presentToday = 0, count = 0;
    for (const [id, json] of Object.entries(cs)) {
      let c; try { c = JSON.parse(json); } catch { continue; }
      const bits = a[id] || '';
      let p = 0, ab = 0;
      if (st.started) for (let d = 1; d <= st.cur; d++) {
        if (bits[d - 1] === '1') p++; else if (st.ended || d < st.raw) ab++;
      }
      if (st.today && bits[st.today - 1] === '1') presentToday++;
      students.push([c.name, c.age ?? null, i, p, ab, id]);
      count++;
    }
    outSchools.push({ id: r.id, name: r.name, askAge: r.askAge !== false, askPhone: !!r.askPhone, askQr: !!r.askQr, contestants: count, presentToday, ...st });
  });
  // ranking: most days present first; equal days share the same rank
  students.sort((x, y) => y[3] - x[3]);
  let prev = -1, rank = 0;
  students.forEach((s, i) => { if (s[3] !== prev) { rank = i + 1; prev = s[3]; } s.push(rank); });
  const data = { at: now, schools: outSchools, students };
  cache.set(cid, { at: now, data });
  return data;
}

export async function GET(req) {
  const url = new URL(req.url);
  const op = url.searchParams.get('op') || 'schools';
  try {
    const who = await caller(req, url.searchParams.get('cid'));
    if (!who) return json({ error: 'unauthorized' }, 401);

    // a school (or the supervisor inside one): the country ranking + its own students' places
    if (op === 'rank') {
      let sid = who.sid, cid = who.cid;
      if (who.role !== 'school') {
        sid = String(req.headers.get('x-school') || url.searchParams.get('sid') || '');
        const rec = await getSchool(sid);
        if (!rec || rec.cid !== who.cid) return json({ error: 'unauthorized' }, 401);
      }
      if (!cid) return json({ single: true });
      const d = await compute(cid, 30000);
      const si = d.schools.findIndex((s) => s.id === sid);
      const mine = {};
      d.students.forEach((s) => { if (s[2] === si) mine[s[5]] = [s[6], s[3]]; });   // id → [general rank, days present]
      return json({ at: d.at, schools: d.schools.length, total: d.students.length,
        top: d.students.slice(0, 100).map((s) => [s[0], d.schools[s[2]].name, s[3], s[6], s[2] === si]), mine });
    }

    if (who.role === 'school') return json({ error: 'unauthorized' }, 401);

    // supervisor home: the schools and where each one is (cheap: no attendance read)
    if (op === 'schools') {
      const schools = await countrySchools(who.cid);
      const res = schools.length ? await pipeline(schools.flatMap((r) => { const k = schoolKeys(r.id); return [['HLEN', k.c], ['HGETALL', k.m]]; })) : [];
      const now = Date.now();
      return json({ schools: schools.map((r, i) => ({ id: r.id, name: r.name, askAge: r.askAge !== false, askPhone: !!r.askPhone, askQr: !!r.askQr, contestants: res[i * 2] || 0,
        ...schoolDay(parseHash(res[i * 2 + 1]), r.tz || 'Asia/Jerusalem', now) })) });
    }

    // statistics of all schools (the supervisor presses «اعرض»)
    if (op === 'stats') {
      const d = await compute(who.cid, 10000);
      return json({ at: d.at, schools: d.schools, students: d.students.map((s) => [s[0], s[1], s[2], s[3], s[4], s[6]]) });
    }

    // the supervisor's draw: everyone who attended at least one day between two dates, in every school (read only)
    if (op === 'draw') {
      const from = url.searchParams.get('from'), to = url.searchParams.get('to');
      if (!isDate(from) || !isDate(to) || from > to) return json({ error: 'bad_date' }, 400);
      const schools = await countrySchools(who.cid);
      const res = schools.length ? await pipeline(schools.flatMap((r) => { const k = schoolKeys(r.id); return [['HGETALL', k.c], ['HGETALL', k.m], ['HGETALL', k.a]]; })) : [];
      const ud = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
      const now = Date.now(), names = [];
      schools.forEach((r, i) => {
        const st = schoolDay(parseHash(res[i * 3 + 1]), r.tz || 'Asia/Jerusalem', now);
        if (!st.started) return;
        // the dates → this school's day numbers (schools may have started on different dates)
        const a = Math.max(1, (ud(from) - ud(st.startDate)) / 864e5 + 1), b = Math.min(st.cur, (ud(to) - ud(st.startDate)) / 864e5 + 1);
        if (a > b) return;
        const cs = parseHash(res[i * 3]), att = parseHash(res[i * 3 + 2]);
        for (const [id, raw] of Object.entries(cs)) {
          const bits = att[id] || '';
          if (bits.slice(a - 1, b).includes('1')) { try { names.push([JSON.parse(raw).name, i, id]); } catch {} }
        }
      });
      return json({ at: now, schools: schools.map((r) => r.name), names });
    }
    return json({ error: 'bad_op' }, 400);
  } catch (e) { console.error(e); return json({ error: 'server_error' }, 500); }
}

// start / end / restart / length — for every school of the country at once
export async function POST(req) {
  let b = {};
  try { b = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
  try {
    const who = await caller(req, String(b.cid || ''));
    if (!who || who.role === 'school') return json({ error: 'unauthorized' }, 401);
    const crec = who.crec || await getCountry(who.cid);
    if (!crec) return json({ error: 'not_found' }, 404);

    // ending or restarting the challenge needs the supervisor's past-day password (owner: also the main password)
    if (b.action === 'end' || b.action === 'reset') {
      const code = String(b.code || '').trim();
      const ok = (crec.ed && checkPw(code, crec.ed)) || (who.role === 'admin' && safeEq(code, adminCreds().code));
      if (!ok) { await slow(); return json({ error: 'invalid_code' }, 403); }
    }

    const schools = await countrySchools(who.cid);
    if (!schools.length) return json({ error: 'no_schools' }, 400);
    const metas = await pipeline(schools.map((r) => ['HGETALL', schoolKeys(r.id).m]));
    const now = Date.now();
    const cmds = [];
    let done = 0, skipped = 0;
    const apply = (r, op) => {
      const p = plan(op, { now, tz: r.tz || 'Asia/Jerusalem', dayOk: () => true });
      if (!p) return false;
      const k = schoolKeys(r.id);
      cmds.push(writeBatchCmd([k.c, k.m, k.a, k.v, k.l], [p]));
      return true;
    };

    if (b.action === 'start') {
      if (!isDate(b.date) || dayNum(b.date, now, 'Asia/Jerusalem') < 1) return json({ error: 'bad_date' }, 400);
      schools.forEach((r, i) => {
        const m = parseHash(metas[i]);
        if (m.startDate) { skipped++; return; }          // already running: never wiped by "start all"
        if (dayNum(b.date, now, r.tz || 'Asia/Jerusalem') - 1 >= (Number(m.days) || DEFAULT_DAYS)) { skipped++; return; }
        if (apply(r, { t: 'start', date: b.date })) done++;
      });
      crec.startDate = b.date;
    } else if (b.action === 'end') {
      schools.forEach((r, i) => {
        const st = schoolDay(parseHash(metas[i]), r.tz || 'Asia/Jerusalem', now);
        if (!st.started || st.ended) { skipped++; return; }
        if (apply(r, { t: 'end', endDay: st.cur, endedAt: now })) done++;
      });
    } else if (b.action === 'reset') {   // attendance is cleared, names stay
      schools.forEach((r, i) => {
        if (!parseHash(metas[i]).startDate) { skipped++; return; }
        if (apply(r, { t: 'reset' })) done++;
      });
      delete crec.startDate;
    } else if (b.action === 'days') {
      const n = parseInt(b.n, 10);
      if (!isDay(n) || n > MAX_DAYS) return json({ error: 'bad_days' }, 400);
      // can't be shorter than a day a running school has already reached
      const need = Math.max(0, ...schools.map((r, i) => { const st = schoolDay(parseHash(metas[i]), r.tz || 'Asia/Jerusalem', now); return st.started && !st.ended ? st.cur : 0; }));
      if (n < need) return json({ error: 'days_too_short', min: need }, 400);
      schools.forEach((r) => { if (apply(r, { t: 'days', n })) done++; });
      crec.days = n;
    } else return json({ error: 'bad_action' }, 400);

    cmds.push(['HSET', COUNTRIES, crec.id, JSON.stringify(crec)]);   // start date / length → login duration
    await pipeline(cmds);
    cache.delete(who.cid);
    return json({ ok: true, done, skipped });
  } catch (e) { console.error(e); return json({ error: 'server_error' }, 500); }
}
