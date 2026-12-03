import { actingSchool, schoolValid, verifyUnlock, json, SCHOOLS, schoolKeys } from '../lib/auth.js';
import { pipeline, writeBatchCmd } from '../lib/db.js';

/*
  Each school has its own keys (rf:s:<id>:…):
    c  HASH  contestantId -> JSON {id,name,age,createdAt}
    m  HASH  startDate, ended, endDay, endedAt, days
    a  HASH  contestantId -> "0110…"  (character n = day n; 1 = present)   ← compact: 5000 × 30 days ≈ 150 KB
    v  INT   version, +1 per change
    l  ZSET  change log (score = version) — phones download only what changed since their version
  A poll with nothing new costs 1 command. Absence is never stored: not present on a closed day = absent.
*/
const MAX_DAYS = 365;
const DEFAULT_DAYS = 30;
const MAX_CONTESTANTS = 10000;

const isId = (s) => typeof s === 'string' && /^[a-z0-9]{4,40}$/i.test(s);
const isDay = (d) => Number.isInteger(d) && d >= 1 && d <= MAX_DAYS;
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const META_FIELDS = ['startDate', 'ended', 'endDay', 'endedAt', 'fillDay', 'fillUntil'];
// a school that joins mid-competition (started on paper) gets 48 hours to enter the earlier days
const FILL_MS = 48 * 3600 * 1000;

function cleanC(c) {
  if (!c || !isId(c.id)) return null;
  const name = String(c.name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  // age is optional: some schools register the name only
  const hasAge = c.age !== undefined && c.age !== null && c.age !== '';
  const age = hasAge ? parseInt(c.age, 10) : null;
  if (!name || (hasAge && !(age >= 1 && age <= 99))) return null;
  return { id: c.id, name, age, createdAt: Number(c.createdAt) || Date.now() };
}
const parseHash = (flat) => {
  const o = {};
  for (let i = 0; i < (flat || []).length; i += 2) o[flat[i]] = flat[i + 1];
  return o;
};
// backups may hold attendance as {day: [ids]} (older format) or {id: "0110"} (current)
function bitsFrom(d, ids) {
  const out = {};
  if (d.att && typeof d.att === 'object') {
    for (const [id, s] of Object.entries(d.att)) if (ids.has(id) && /^[01]{1,365}$/.test(s)) out[id] = s;
  } else if (d.attendance && typeof d.attendance === 'object') {
    for (const [day, list] of Object.entries(d.attendance)) {
      const n = parseInt(day, 10);
      if (!isDay(n) || !Array.isArray(list)) continue;
      for (const id of list) if (ids.has(id)) {
        let s = out[id] || '';
        if (s.length < n) s += '0'.repeat(n - s.length);
        out[id] = s.slice(0, n - 1) + '1' + s.slice(n);
      }
    }
  }
  return out;
}

/* ---- Past days are locked: changing them needs the school's past-day password (5 minutes) ---- */
const dateIn = (ms, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
const utc = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const dayNum = (start, ms, tz) => Math.round((utc(dateIn(ms, tz)) - utc(start)) / 864e5) + 1;
const UNLOCK_GRACE = 15 * 60 * 1000;   // an edit made while unlocked may arrive a bit late (weak network)

function markAllowed(op, meta, now, sid, tz) {
  if (!meta.startDate) return true;
  if (verifyUnlock(sid, op.u, UNLOCK_GRACE)) return true;
  // days before joining stay open (no password) during the entry period
  if (meta.ended !== '1' && Number(meta.fillUntil) > now && op.d <= Number(meta.fillDay || 0)) return true;
  const ts = Number(op.ts);
  const hasTs = ts > now - 3 * 864e5 && ts < now + 5 * 60e3;     // when the tap happened (offline queue)
  if (meta.ended === '1' && !(hasTs && ts < Number(meta.endedAt || 0))) return false;
  const today = dayNum(meta.startDate, now, tz);
  const madeOn = hasTs ? dayNum(meta.startDate, ts, tz) : today;
  return op.d >= Math.min(today, madeOn);
}

// translate one change into Redis commands ("#1".."#3" = this school's c / m / a keys) + its log entry
function plan(op, ctx) {
  switch (op && op.t) {
    case 'upsert': {
      const c = cleanC(op.c);
      return c && { cmds: [['HSET', '#1', c.id, JSON.stringify(c)]], log: { t: 'upsert', c } };
    }
    case 'del':
      return isId(op.id) && { cmds: [['HDEL', '#1', op.id], ['HDEL', '#3', op.id]], log: { t: 'del', id: op.id } };
    case 'mark':
      return isId(op.id) && isDay(op.d) && { cmds: [['BIT', '#3', op.id, op.d, op.v ? '1' : '0']], log: { t: 'mark', id: op.id, d: op.d, v: !!op.v } };
    case 'start': {
      if (!isDate(op.date)) return null;
      // a start date in the past = the school began on paper; those days get the entry period
      const back = dayNum(op.date, ctx.now, ctx.tz) - 1;
      if (back < 0 || back >= MAX_DAYS) return null;
      const fillUntil = back > 0 ? ctx.now + FILL_MS : 0;
      return { cmds: [['DEL', '#3'], ['HSET', '#2', 'startDate', op.date, 'ended', '0', 'endDay', '', 'endedAt', '', 'fillDay', back, 'fillUntil', fillUntil]],
        log: { t: 'full' }, meta: { startDate: op.date, ended: '0', fillDay: String(back), fillUntil: String(fillUntil) } };
    }
    case 'bulk': {   // many contestants (+ their attendance) at once — pasted from a paper/Excel sheet
      if (!Array.isArray(op.cs) || op.cs.length > 500) return null;
      const cs = op.cs.map(cleanC).filter(Boolean);
      const cmds = [];
      if (cs.length) cmds.push(['HSET', '#1', ...cs.flatMap((c) => [c.id, JSON.stringify(c)])]);
      const att = {};
      for (const [id, days] of Object.entries(op.att && typeof op.att === 'object' ? op.att : {})) {
        if (!isId(id) || !days || typeof days !== 'object') continue;
        for (const [k, v] of Object.entries(days)) {
          const d = parseInt(k, 10);
          if (!isDay(d) || !ctx.dayOk(d)) continue;          // locked days are dropped (counted as locked)
          cmds.push(['BIT', '#3', id, d, v ? '1' : '0']);
          (att[id] ||= {})[d] = v ? 1 : 0;
        }
      }
      return cmds.length ? { cmds, log: { t: 'bulk', cs, att } } : null;
    }
    case 'fillEnd':   // the school finished entering the paper days → lock them now
      return { cmds: [['HSET', '#2', 'fillUntil', '0']], log: { t: 'fillEnd' } };
    case 'end':
      if (!isDay(op.endDay)) return null;
      return { cmds: [['HSET', '#2', 'ended', '1', 'endDay', op.endDay, 'endedAt', Number(op.endedAt) || Date.now()]],
        log: { t: 'end', endDay: op.endDay, endedAt: Number(op.endedAt) || Date.now() } };
    case 'days':
      return isDay(op.n) && { cmds: [['HSET', '#2', 'days', op.n]], log: { t: 'days', n: op.n } };
    case 'reset':   // keeps the names and the chosen length
      return { cmds: [['DEL', '#3'], ['HDEL', '#2', ...META_FIELDS]], log: { t: 'full' } };
    case 'import': {
      const d = op.data;
      if (!d || !Array.isArray(d.contestants) || d.contestants.length > MAX_CONTESTANTS) return null;
      const cs = d.contestants.map(cleanC).filter(Boolean);
      const bits = bitsFrom(d, new Set(cs.map((c) => c.id)));
      const cmds = [['DEL', '#1', '#3'], ['HDEL', '#2', ...META_FIELDS]];
      if (cs.length) cmds.push(['HSET', '#1', ...cs.flatMap((c) => [c.id, JSON.stringify(c)])]);
      if (Object.keys(bits).length) cmds.push(['HSET', '#3', ...Object.entries(bits).flat()]);
      const nd = parseInt(d.days, 10);
      if (isDay(nd)) cmds.push(['HSET', '#2', 'days', nd]);
      if (isDate(d.startDate)) {
        const ed = parseInt(d.endDay, 10);
        cmds.push(['HSET', '#2', 'startDate', d.startDate, 'ended', d.ended ? '1' : '0',
          'endDay', isDay(ed) ? ed : '', 'endedAt', d.endedAt ? Number(d.endedAt) || '' : '']);
      }
      return { cmds, log: { t: 'full' } };
    }
  }
  return null;
}

// name + settings the owner may change; sent with every update so phones pick them up
const schoolInfo = (raw) => { try { const r = JSON.parse(raw); return { name: r.name, askAge: r.askAge !== false }; } catch { return null; } };

async function fullState(k, verFirst) {
  // version is read first: any change landing meanwhile is re-sent by the log (changes are idempotent)
  const [ver, ch, mh, ah] = await pipeline([['GET', k.v], ['HGETALL', k.c], ['HGETALL', k.m], ['HGETALL', k.a]]);
  const contestants = [];
  for (const v of Object.values(parseHash(ch))) { try { contestants.push(JSON.parse(v)); } catch {} }
  const m = parseHash(mh);
  return {
    full: true,
    ver: Number(ver || verFirst || 0),
    data: {
      contestants,
      days: Number(m.days) || DEFAULT_DAYS,
      startDate: m.startDate || null,
      ended: m.ended === '1',
      endDay: m.endDay ? Number(m.endDay) : null,
      endedAt: m.endedAt ? Number(m.endedAt) : null,
      fillDay: Number(m.fillDay) || 0,
      fillUntil: Number(m.fillUntil) || 0,
      att: parseHash(ah),
    },
  };
}

export async function GET(req) {
  const who = actingSchool(req);
  if (!who) return json({ error: 'unauthorized' }, 401);
  const k = schoolKeys(who.sid);
  try {
    const since = new URL(req.url).searchParams.get('since');
    if (since !== null && /^\d+$/.test(since)) {
      const [ver] = await pipeline([['GET', k.v]]);
      if (String(ver || 0) === since) return json({ same: true, ver: Number(ver || 0) });   // 1 command
      const [entries, oldest, raw] = await pipeline([
        ['ZRANGEBYSCORE', k.l, '(' + since, '+inf'], ['ZRANGE', k.l, 0, 0, 'WITHSCORES'], ['HGET', SCHOOLS, who.sid]]);
      if (!schoolValid(raw && JSON.parse(raw), who)) return json({ error: 'unauthorized' }, 401);
      const school = schoolInfo(raw);
      const first = oldest && oldest.length ? Number(oldest[1]) : Infinity;
      const ops = (entries || []).map((e) => JSON.parse(e.slice(e.indexOf('|') + 1)));
      // too far behind (log trimmed) or a full replace happened → send everything
      if (first > Number(since) + 1 || ops.some((o) => o.t === 'full')) return json({ ...(await fullState(k, ver)), school });
      return json({ ver: Number(ver || 0), ops, school });
    }
    const [raw] = await pipeline([['HGET', SCHOOLS, who.sid]]);
    if (!schoolValid(raw && JSON.parse(raw), who)) return json({ error: 'unauthorized' }, 401);
    return json({ ...(await fullState(k)), school: schoolInfo(raw) });
  } catch (e) { return dbError(e); }
}

export async function POST(req) {
  const who = actingSchool(req);
  if (!who) return json({ error: 'unauthorized' }, 401);
  let b;
  try { b = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
  const ops = Array.isArray(b && b.ops) ? b.ops : [];
  if (!ops.length || ops.length > 200) return json({ error: 'bad_ops' }, 400);
  const k = schoolKeys(who.sid);
  try {
    const [raw, mh] = await pipeline([['HGET', SCHOOLS, who.sid], ['HGETALL', k.m]]);
    const rec = raw && JSON.parse(raw);
    if (!schoolValid(rec, who)) return json({ error: 'unauthorized' }, 401);
    const tz = rec.tz || 'Asia/Jerusalem';
    let meta = parseHash(mh);
    const now = Date.now();
    const planned = [];
    let skipped = 0, locked = 0;
    for (const op of ops) {
      if (op && op.t === 'mark' && isDay(op.d) && !markAllowed(op, meta, now, who.sid, tz)) { locked++; continue; }
      // bulk: each day is checked like a single mark (same tap time / unlock for the whole paste)
      const cache = {};
      const dayOk = (d) => (cache[d] ??= markAllowed({ d, ts: op.ts, u: op.u }, meta, now, who.sid, tz));
      const p = plan(op, { now, tz, dayOk });
      if (op && op.t === 'bulk') for (const days of Object.values(op.att || {})) for (const k of Object.keys(days || {})) if (!dayOk(parseInt(k, 10))) locked++;
      if (!p) { skipped++; continue; }
      planned.push(p);
      // keep the dates in step with lifecycle changes inside this same batch
      if (op.t === 'start') meta = p.meta;
      else if (op.t === 'fillEnd') meta = { ...meta, fillUntil: '0' };
      else if (op.t === 'end') meta = { ...meta, ended: '1', endedAt: String(Number(op.endedAt) || now) };
      else if (op.t === 'reset') meta = {};
      else if (op.t === 'import') meta = { startDate: isDate(op.data.startDate) ? op.data.startDate : '', ended: op.data.ended ? '1' : '0', endedAt: String(op.data.endedAt || '') };
    }
    let ver = null;
    if (planned.length) [ver] = await pipeline([writeBatchCmd([k.c, k.m, k.a, k.v, k.l], planned)]);
    return json({ ok: true, applied: planned.length, skipped, locked, ver });
  } catch (e) { return dbError(e); }
}

function dbError(e) {
  console.error(e);
  return json({ error: String(e && e.message).includes('not_configured') ? 'db_not_configured' : 'db_error' }, 500);
}
