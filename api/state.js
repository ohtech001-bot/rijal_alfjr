import { actingSchool, schoolValid, countryValid, verifyUnlock, json, SCHOOLS, COUNTRIES, schoolKeys } from '../lib/auth.js';
import { pipeline, writeBatchCmd } from '../lib/db.js';
import { isDay, isDate, parseHash, markAllowed, plan, schoolInfo, fullState, allKeys, UNLOCK_GRACE } from '../lib/school.js';

// a supervisor's session is also checked against its country account (one extra lookup, supervisors only)
const withCountry = (who, cmds) => (who.country ? [...cmds, ['HGET', COUNTRIES, who.country]] : cmds);
const allowed = (who, raw, craw) => schoolValid(raw && JSON.parse(raw), who) && (!who.country || countryValid(craw && JSON.parse(craw), who.crev));
// ending, restarting, restoring a backup, or starting over an existing start need the past-day password
const GUARDED = new Set(['end', 'reset', 'import']);

/*
  Each school has its own keys (rf:s:<id>:…):
    c  HASH  contestantId -> JSON {id,name,age,createdAt}
    m  HASH  startDate, ended, endDay, endedAt, days
    a  HASH  contestantId -> "0110…"  (character n = day n; 1 = present)   ← compact: 5000 × 30 days ≈ 150 KB
    v  INT   version, +1 per change
    l  ZSET  change log (score = version) — phones download only what changed since their version
    r  HASH  reviewId -> JSON {id,name,d,at}  names of a bulk attendance list not found in the school
    n  HASH  contestantId -> serial number (only schools with QR cards; a number is never changed or reused)
  A poll with nothing new costs 1 command. Absence is never stored: not present on a closed day = absent.
*/
export async function GET(req) {
  const who = actingSchool(req);
  if (!who) return json({ error: 'unauthorized' }, 401);
  const k = schoolKeys(who.sid);
  try {
    const since = new URL(req.url).searchParams.get('since');
    if (since !== null && /^\d+$/.test(since)) {
      const [ver] = await pipeline([['GET', k.v]]);
      if (String(ver || 0) === since) return json({ same: true, ver: Number(ver || 0) });   // 1 command
      const [entries, oldest, raw, craw] = await pipeline(withCountry(who, [
        ['ZRANGEBYSCORE', k.l, '(' + since, '+inf'], ['ZRANGE', k.l, 0, 0, 'WITHSCORES'], ['HGET', SCHOOLS, who.sid]]));
      if (!allowed(who, raw, craw)) return json({ error: 'unauthorized' }, 401);
      const school = schoolInfo(raw);
      const first = oldest && oldest.length ? Number(oldest[1]) : Infinity;
      const ops = (entries || []).map((e) => JSON.parse(e.slice(e.indexOf('|') + 1)));
      // too far behind (log trimmed) or a full replace happened → send everything
      if (first > Number(since) + 1 || ops.some((o) => o.t === 'full')) return json({ ...(await fullState(k, ver, school && school.askQr)), school });
      return json({ ver: Number(ver || 0), ops, school });
    }
    const [raw, craw] = await pipeline(withCountry(who, [['HGET', SCHOOLS, who.sid]]));
    if (!allowed(who, raw, craw)) return json({ error: 'unauthorized' }, 401);
    const school = schoolInfo(raw);
    return json({ ...(await fullState(k, 0, school && school.askQr)), school });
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
    const [raw, mh, craw] = await pipeline(withCountry(who, [['HGET', SCHOOLS, who.sid], ['HGETALL', k.m]]));
    const rec = raw && JSON.parse(raw);
    if (!allowed(who, raw, craw)) return json({ error: 'unauthorized' }, 401);
    const tz = rec.tz || 'Asia/Jerusalem';
    let meta = parseHash(mh);
    const now = Date.now();
    const planned = [];
    let skipped = 0, locked = 0;
    for (const op of ops) {
      if (op && op.t === 'mark' && isDay(op.d) && !markAllowed(op, meta, now, who.sid, tz)) { locked++; continue; }
      if (op && (GUARDED.has(op.t) || (op.t === 'start' && meta.startDate)) && !verifyUnlock(who.sid, op.u, UNLOCK_GRACE)) { locked++; continue; }
      // bulk: each day is checked like a single mark (same tap time / unlock for the whole paste)
      const cache = {};
      const dayOk = (d) => (cache[d] ??= markAllowed({ d, ts: op.ts, u: op.u }, meta, now, who.sid, tz));
      // bulk attendance / resolving a reviewed name: the day must be writable now (else nothing of it is saved)
      if (op && (op.t === 'roll' || op.t === 'rvNew' || op.t === 'rvFix') && isDay(op.d) && !dayOk(op.d)) { locked++; continue; }
      const p = plan(op, { now, tz, dayOk });
      if (op && op.t === 'bulk') for (const days of Object.values(op.att || {})) for (const k of Object.keys(days || {})) if (!dayOk(parseInt(k, 10))) locked++;
      if (!p) { skipped++; continue; }
      if (rec.askQr && p.add && p.add.length) p.cmds.push(['NUM', '#7', ...p.add]);   // a new contestant gets a serial number at once
      planned.push(p);
      // keep the dates in step with lifecycle changes inside this same batch
      if (op.t === 'start') meta = p.meta;
      else if (op.t === 'fillEnd') meta = { ...meta, fillUntil: '0' };
      else if (op.t === 'end') meta = { ...meta, ended: '1', endedAt: String(Number(op.endedAt) || now) };
      else if (op.t === 'reset') meta = {};
      else if (op.t === 'import') meta = { startDate: isDate(op.data.startDate) ? op.data.startDate : '', ended: op.data.ended ? '1' : '0', endedAt: String(op.data.endedAt || '') };
    }
    let ver = null;
    if (planned.length) [ver] = await pipeline([writeBatchCmd(allKeys(k), planned)]);
    return json({ ok: true, applied: planned.length, skipped, locked, ver });
  } catch (e) { return dbError(e); }
}

function dbError(e) {
  console.error(e);
  return json({ error: String(e && e.message).includes('not_configured') ? 'db_not_configured' : 'db_error' }, 500);
}
