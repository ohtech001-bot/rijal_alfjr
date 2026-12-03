import { authed, json, verifyUnlock } from '../lib/auth.js';
import { pipeline } from '../lib/db.js';

/*
  Redis layout (prefix rf:) — designed to keep command usage low (free tier):
    rf:c     HASH  contestantId -> JSON {id,name,age,createdAt}
    rf:meta  HASH  startDate, ended ("1"/"0"), endDay, endedAt, days (competition length)
    rf:att   HASH  "<day>:<contestantId>" -> "1"   (present on that day)
    rf:ver   INT   bumped on every write
  A poll with no changes costs 1 command (GET rf:ver).
  Absence is never stored: not present on a closed day = absent.
*/
const MAX_DAYS = 365;      // upper bound for any competition length
const DEFAULT_DAYS = 30;   // used until the judges choose a length from the menu
const C = 'rf:c', M = 'rf:meta', AT = 'rf:att', V = 'rf:ver';

const isId = (s) => typeof s === 'string' && /^[a-z0-9]{4,40}$/i.test(s);
const isDay = (d) => Number.isInteger(d) && d >= 1 && d <= MAX_DAYS;
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const allDaysOf = (id) => Array.from({ length: MAX_DAYS }, (_, i) => `${i + 1}:${id}`);

function cleanC(c) {
  if (!c || !isId(c.id)) return null;
  const name = String(c.name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const age = parseInt(c.age, 10);
  if (!name || !(age >= 1 && age <= 99)) return null;
  return { id: c.id, name, age, createdAt: Number(c.createdAt) || Date.now() };
}

/* ---- Past days are locked: changing them needs the APP_CODE2 unlock (5 minutes) ---- */
const TZ = process.env.APP_TZ || 'Asia/Jerusalem';   // the judges' local day boundary
const dateIn = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
const utc = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const dayNum = (start, ms) => Math.round((utc(dateIn(ms)) - utc(start)) / 864e5) + 1;
const UNLOCK_GRACE = 15 * 60 * 1000;   // an edit made while unlocked may arrive a bit late (weak network)

function markAllowed(op, meta, now) {
  if (!meta.startDate) return true;                              // nothing started: no past days
  if (verifyUnlock(op.u, UNLOCK_GRACE)) return true;             // judge entered APP_CODE2
  const ts = Number(op.ts);
  const hasTs = ts > now - 3 * 864e5 && ts < now + 5 * 60e3;     // when the tap happened (offline queue)
  if (meta.ended === '1' && !(hasTs && ts < Number(meta.endedAt || 0))) return false;
  const today = dayNum(meta.startDate, now);
  const madeOn = hasTs ? dayNum(meta.startDate, ts) : today;
  return op.d >= Math.min(today, madeOn);                        // today (or the day it was tapped)
}

function cmdsFor(op) {
  switch (op && op.t) {
    case 'upsert': {
      const c = cleanC(op.c);
      return c ? [['HSET', C, c.id, JSON.stringify(c)]] : null;
    }
    case 'del':
      if (!isId(op.id)) return null;
      return [['HDEL', C, op.id], ['HDEL', AT, ...allDaysOf(op.id)]];
    case 'mark':
      if (!isId(op.id) || !isDay(op.d)) return null;
      return [op.v ? ['HSET', AT, `${op.d}:${op.id}`, '1'] : ['HDEL', AT, `${op.d}:${op.id}`]];
    case 'start':
      if (!isDate(op.date)) return null;
      return [['DEL', AT], ['HSET', M, 'startDate', op.date, 'ended', '0', 'endDay', '', 'endedAt', '']];
    case 'end':
      if (!isDay(op.endDay)) return null;
      return [['HSET', M, 'ended', '1', 'endDay', String(op.endDay), 'endedAt', String(Number(op.endedAt) || Date.now())]];
    case 'days':
      if (!isDay(op.n)) return null;
      return [['HSET', M, 'days', String(op.n)]];
    case 'reset': // keeps the chosen competition length
      return [['DEL', AT], ['HDEL', M, 'startDate', 'ended', 'endDay', 'endedAt']];
    case 'import': {
      const d = op.data;
      if (!d || !Array.isArray(d.contestants) || d.contestants.length > 3000) return null;
      const cs = d.contestants.map(cleanC).filter(Boolean);
      const ids = new Set(cs.map((c) => c.id));
      const cmds = [['DEL', C, M, AT]];
      if (cs.length) cmds.push(['HSET', C, ...cs.flatMap((c) => [c.id, JSON.stringify(c)])]);
      const nd = parseInt(d.days, 10);
      if (isDay(nd)) cmds.push(['HSET', M, 'days', String(nd)]);
      if (isDate(d.startDate)) {
        const ed = parseInt(d.endDay, 10);
        cmds.push(['HSET', M, 'startDate', d.startDate, 'ended', d.ended ? '1' : '0',
          'endDay', isDay(ed) ? String(ed) : '', 'endedAt', d.endedAt ? String(Number(d.endedAt) || '') : '']);
      }
      const fields = [];
      for (let day = 1; day <= MAX_DAYS; day++) {
        for (const id of (d.attendance && d.attendance[day]) || []) if (ids.has(id)) fields.push(`${day}:${id}`, '1');
      }
      if (fields.length) cmds.push(['HSET', AT, ...fields]);
      return cmds;
    }
  }
  return null;
}

function parseHash(flat) {
  const o = {};
  for (let i = 0; i < (flat || []).length; i += 2) o[flat[i]] = flat[i + 1];
  return o;
}

export async function GET(req) {
  if (!authed(req)) return json({ error: 'unauthorized' }, 401);
  try {
    const known = new URL(req.url).searchParams.get('v');
    if (known !== null) {
      const [ver] = await pipeline([['GET', V]]);
      if (String(ver || 0) === known) return json({ same: true, ver: Number(ver || 0) }); // 1 command
    }
    const [ver, ch, mh, ah] = await pipeline([['GET', V], ['HGETALL', C], ['HGETALL', M], ['HGETALL', AT]]);
    const contestants = [];
    for (const v of Object.values(parseHash(ch))) { try { contestants.push(JSON.parse(v)); } catch {} }
    const m = parseHash(mh);
    const attendance = {};
    for (const f of Object.keys(parseHash(ah))) {
      const i = f.indexOf(':');
      const d = f.slice(0, i), id = f.slice(i + 1);
      (attendance[d] ||= []).push(id);
    }
    return json({
      ver: Number(ver || 0),
      data: {
        contestants,
        days: Number(m.days) || DEFAULT_DAYS,
        startDate: m.startDate || null,
        ended: m.ended === '1',
        endDay: m.endDay ? Number(m.endDay) : null,
        endedAt: m.endedAt ? Number(m.endedAt) : null,
        attendance,
      },
    });
  } catch (e) { return dbError(e); }
}

export async function POST(req) {
  if (!authed(req)) return json({ error: 'unauthorized' }, 401);
  let b;
  try { b = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
  const ops = Array.isArray(b && b.ops) ? b.ops : [];
  if (!ops.length || ops.length > 200) return json({ error: 'bad_ops' }, 400);

  try {
    // competition dates are needed only to check attendance changes (1 extra command)
    let meta = {};
    if (ops.some((op) => op && op.t === 'mark')) {
      const [mh] = await pipeline([['HGETALL', M]]);
      meta = parseHash(mh);
    }
    const now = Date.now();
    const cmds = [];
    let skipped = 0, locked = 0;
    for (const op of ops) {
      if (op && op.t === 'mark' && isDay(op.d) && !markAllowed(op, meta, now)) { locked++; continue; }
      const c = cmdsFor(op);
      if (c) cmds.push(...c); else { skipped++; continue; }
      // keep the dates in step with lifecycle ops inside this same batch
      if (op.t === 'start') meta = { startDate: op.date, ended: '0' };
      else if (op.t === 'end') meta = { ...meta, ended: '1', endedAt: String(Number(op.endedAt) || now) };
      else if (op.t === 'reset') meta = {};
      else if (op.t === 'import') meta = { startDate: isDate(op.data.startDate) ? op.data.startDate : '', ended: op.data.ended ? '1' : '0', endedAt: String(op.data.endedAt || '') };
    }
    if (cmds.length) cmds.push(['INCR', V]);
    const out = await pipeline(cmds); // executed in order, one round trip
    return json({ ok: true, applied: ops.length - skipped - locked, skipped, locked, ver: cmds.length ? out[out.length - 1] : null });
  } catch (e) { return dbError(e); }
}

function dbError(e) {
  console.error(e);
  return json({ error: String(e && e.message).includes('not_configured') ? 'db_not_configured' : 'db_error' }, 500);
}
