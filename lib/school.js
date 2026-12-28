import { verifyUnlock } from './auth.js';
import { pipeline, writeBatchCmd } from './db.js';

/* Shared rules for one school's data, used by /api/state (the school itself) and /api/country (all schools of a country). */
export const MAX_DAYS = 365;
export const DEFAULT_DAYS = 30;
export const MAX_CONTESTANTS = 10000;

export const isId = (s) => typeof s === 'string' && /^[a-z0-9]{4,40}$/i.test(s);
export const isDay = (d) => Number.isInteger(d) && d >= 1 && d <= MAX_DAYS;
export const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
export const META_FIELDS = ['startDate', 'ended', 'endDay', 'endedAt', 'fillDay', 'fillUntil'];
// a school that joins mid-competition (started on paper) gets 48 hours to enter the earlier days
export const FILL_MS = 48 * 3600 * 1000;

export function cleanC(c) {
  if (!c || !isId(c.id)) return null;
  const name = String(c.name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  // age is optional: some schools register the name only
  const hasAge = c.age !== undefined && c.age !== null && c.age !== '';
  const age = hasAge ? parseInt(c.age, 10) : null;
  if (!name || (hasAge && !(age >= 1 && age <= 99))) return null;
  // phone is optional too (schools that register a phone): digits and a leading + only, else left out
  const phone = String(c.phone || '').replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '');
  const out = { id: c.id, name, age, createdAt: Number(c.createdAt) || Date.now() };
  if (/^\+?\d{7,15}$/.test(phone)) out.phone = phone;
  return out;
}
// one name of a bulk attendance list waiting for review
export function cleanRv(r, d, now) {
  if (!r || !isId(r.id)) return null;
  const name = String(r.name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return name ? { id: r.id, name, d, at: Number(r.at) || now } : null;
}
export const parseHash = (flat) => {
  const o = {};
  for (let i = 0; i < (flat || []).length; i += 2) o[flat[i]] = flat[i + 1];
  return o;
};
// backups may hold attendance as {day: [ids]} (older format) or {id: "0110"} (current)
export function bitsFrom(d, ids) {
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
export const dateIn = (ms, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
export const utc = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
export const dayNum = (start, ms, tz) => Math.round((utc(dateIn(ms, tz)) - utc(start)) / 864e5) + 1;
export const UNLOCK_GRACE = 15 * 60 * 1000;   // an edit made while unlocked may arrive a bit late (weak network)

export function markAllowed(op, meta, now, sid, tz) {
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
// add = contestants this change may add (they get a serial number in schools with QR cards)
export function plan(op, ctx) {
  switch (op && op.t) {
    case 'upsert': {
      const c = cleanC(op.c);
      return c && { cmds: [['HSET', '#1', c.id, JSON.stringify(c)]], log: { t: 'upsert', c }, add: [c.id] };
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
      return cmds.length ? { cmds, log: { t: 'bulk', cs, att }, add: cs.map((c) => c.id) } : null;
    }
    /* ---- Bulk attendance ("#6" = this school's review list) ----
       roll : a pasted list of names for day d → the names found are marked present,
              the names not found wait in the review list (new student or a spelling mistake?) */
    case 'roll': {
      if (!isDay(op.d) || !Array.isArray(op.ids) || !Array.isArray(op.rv) || op.ids.length + op.rv.length > 600) return null;
      const ids = [...new Set(op.ids.filter(isId))];
      const rv = op.rv.map((r) => cleanRv(r, op.d, ctx.now)).filter(Boolean);
      if (!ids.length && !rv.length) return null;
      const cmds = ids.map((id) => ['BIT', '#3', id, op.d, '1']);
      if (rv.length) cmds.push(['HSET', '#6', ...rv.flatMap((r) => [r.id, JSON.stringify(r)])]);
      return { cmds, log: { t: 'roll', d: op.d, ids, rv } };
    }
    case 'rvNew': {   // reviewed: a new student → added to the school, present on the list's day (earlier days = absent)
      const c = cleanC(op.c);
      if (!c || !isId(op.rid) || !isDay(op.d)) return null;
      return { cmds: [['HSET', '#1', c.id, JSON.stringify(c)], ['BIT', '#3', c.id, op.d, '1'], ['HDEL', '#6', op.rid]],
        log: { t: 'rvNew', rid: op.rid, c, d: op.d }, add: [c.id] };
    }
    case 'rvFix':     // reviewed: a spelling mistake of an existing student → that student is present
      if (!isId(op.rid) || !isId(op.id) || !isDay(op.d)) return null;
      return { cmds: [['BIT', '#3', op.id, op.d, '1'], ['HDEL', '#6', op.rid]], log: { t: 'rvFix', rid: op.rid, id: op.id, d: op.d } };
    case 'rvDel':     // removed from the review list without recording anything
      return isId(op.rid) && { cmds: [['HDEL', '#6', op.rid]], log: { t: 'rvDel', rid: op.rid } };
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
      return { cmds, log: { t: 'full' }, add: cs.map((c) => c.id) };
    }
  }
  return null;
}

// name + settings the owner may change; sent with every update so phones pick them up
export const schoolInfo = (raw) => { try { const r = JSON.parse(raw); return { name: r.name, askAge: r.askAge !== false, askPhone: !!r.askPhone, askQr: !!r.askQr }; } catch { return null; } };

/* ---- Serial numbers (schools with QR cards) ----
   Kept in their own key (k.n): contestants, ages and attendance are never rewritten for them. */
export const allKeys = (k) => [k.c, k.m, k.a, k.v, k.l, k.r, k.n];
// number the contestants that have none yet, oldest first (numbers already given stay as they are)
export function numberCmd(k, contestants) {
  const ids = contestants.filter((c) => c && isId(c.id)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).map((c) => c.id);
  return writeBatchCmd(allKeys(k), [{ cmds: ids.length ? [['NUM', '#7', ...ids]] : [], log: { t: 'school' } }]);
}
async function serials(k, contestants) {
  const read = async () => parseHash((await pipeline([['HGETALL', k.n]]))[0]);
  let n = await read();
  const none = contestants.filter((c) => !n[c.id]);
  if (none.length) { await pipeline([numberCmd(k, none)]); n = await read(); }
  const out = {};
  for (const c of contestants) if (n[c.id]) out[c.id] = Number(n[c.id]);
  return out;
}

// qr = the school uses QR cards: the serial numbers are sent too
export async function fullState(k, verFirst, qr) {
  // version is read first: any change landing meanwhile is re-sent by the log (changes are idempotent)
  const [ver, ch, mh, ah, rh] = await pipeline([['GET', k.v], ['HGETALL', k.c], ['HGETALL', k.m], ['HGETALL', k.a], ['HGETALL', k.r]]);
  const contestants = [], review = [];
  for (const v of Object.values(parseHash(ch))) { try { contestants.push(JSON.parse(v)); } catch {} }
  for (const v of Object.values(parseHash(rh))) { try { review.push(JSON.parse(v)); } catch {} }
  const m = parseHash(mh);
  const nums = qr ? await serials(k, contestants) : {};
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
      review,
      nums,
    },
  };
}

