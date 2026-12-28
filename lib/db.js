// Minimal Redis client over the Upstash REST API (no dependencies).
// Env vars are injected by the Upstash integration on Vercel.
// Locally (not on Vercel, no env vars) it falls back to an in-memory store for development.

// Works with any "Custom Prefix" chosen when connecting Upstash in Vercel
// (KV_REST_API_URL, STORAGE_KV_REST_API_URL, STORAGE_REST_API_URL, UPSTASH_REDIS_REST_URL, ...).
function findEnv(exact, suffix) {
  for (const k of exact) if (process.env[k]) return process.env[k];
  const k = Object.keys(process.env).find((k) => k.endsWith(suffix) && !k.includes('READ_ONLY') && process.env[k]);
  return k ? process.env[k] : undefined;
}
function cfg() {
  return {
    url: findEnv(['KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL'], 'REST_API_URL'),
    token: findEnv(['KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN'], 'REST_API_TOKEN'),
  };
}

export async function pipeline(cmds) {
  if (!cmds.length) return [];
  const { url, token } = cfg();
  if (url && token) {
    const r = await fetch(url.replace(/\/$/, '') + '/pipeline', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmds),
    });
    if (!r.ok) throw new Error('redis_http_' + r.status);
    const out = await r.json();
    return out.map((x) => {
      if (x.error) throw new Error('redis: ' + x.error);
      return x.result;
    });
  }
  if (process.env.VERCEL) throw new Error('db_not_configured');
  return cmds.map(memExec);
}

/* ---------- Atomic batch write ----------
   One script call applies a batch of changes, gives every change its own version number
   and appends it to the school's change log — all at once, so two judges writing at the
   same moment can never make a third judge miss a change.
   keys = [contestants, meta, attendance, version, log, review list, serial numbers] (the last two only when used)
   args = [nOps, then per op: nCmds, logJson, then per cmd: argc, ...args]
   "#n" inside args means keys[n]; the special command BIT (field, day, 1|0) flips one day
   in a contestant's attendance string ("0110…", position = day);
   the special command NUM (#7, ids…) gives each contestant without a serial number the next one.
   Numbers are never removed from that hash, so its size is the last number given: a number never
   changes and is never given to someone else. The new numbers get their own log entry ("nums"). */
export const LOG_KEEP = 3000;
const WRITE_LUA = `
local i = 1
local n = tonumber(ARGV[i]); i = i + 1
local ver = tonumber(redis.call('GET', KEYS[4]) or '0')
for o = 1, n do
  local nc = tonumber(ARGV[i]); local logm = ARGV[i + 1]; i = i + 2
  local nums = {}
  for c = 1, nc do
    local argc = tonumber(ARGV[i]); i = i + 1
    local a = {}
    for k = 1, argc do
      local v = ARGV[i]; i = i + 1
      if string.sub(v, 1, 1) == '#' then v = KEYS[tonumber(string.sub(v, 2))] end
      a[k] = v
    end
    if a[1] == 'BIT' then
      local cur = redis.call('HGET', a[2], a[3])
      if not cur then cur = '' end
      local d = tonumber(a[4])
      if string.len(cur) < d then cur = cur .. string.rep('0', d - string.len(cur)) end
      cur = string.sub(cur, 1, d - 1) .. a[5] .. string.sub(cur, d + 1)
      redis.call('HSET', a[2], a[3], cur)
    elseif a[1] == 'NUM' then
      local last = redis.call('HLEN', a[2])
      for k = 3, argc do
        if redis.call('HSETNX', a[2], a[k], last + 1) == 1 then
          last = last + 1
          nums[#nums + 1] = '"' .. a[k] .. '":' .. last
        end
      end
    else
      redis.call(unpack(a))
    end
  end
  ver = redis.call('INCR', KEYS[4])
  redis.call('ZADD', KEYS[5], ver, ver .. '|' .. logm)
  if #nums > 0 then
    ver = redis.call('INCR', KEYS[4])
    redis.call('ZADD', KEYS[5], ver, ver .. '|{"t":"nums","n":{' .. table.concat(nums, ',') .. '}}')
  end
end
redis.call('ZREMRANGEBYRANK', KEYS[5], 0, -${LOG_KEEP + 1})
return ver`;

export function writeBatchCmd(keys, ops) {
  // ops: [{ cmds: [[...args]], log: object }]
  const args = [String(ops.length)];
  for (const op of ops) {
    args.push(String(op.cmds.length), JSON.stringify(op.log));
    for (const c of op.cmds) args.push(String(c.length), ...c.map(String));
  }
  return ['EVAL', WRITE_LUA, String(keys.length), ...keys, ...args];
}

/* ---------- in-memory fallback (local development only) ---------- */
const mem = (globalThis.__rfmem ||= new Map());
const hash = (key, create) => {
  let h = mem.get(key);
  if (!(h instanceof Map) && create) { h = new Map(); mem.set(key, h); }
  return h instanceof Map ? h : null;
};
const zset = (key, create) => {
  let z = mem.get(key);
  if (!Array.isArray(z) && create) { z = []; mem.set(key, z); }
  return Array.isArray(z) ? z : null;   // [[score, member]] kept sorted
};

function memEval(keys, argv) {
  // same algorithm as WRITE_LUA
  let i = 0;
  const n = +argv[i++];
  let ver = +(memExec(['GET', keys[3]]) || 0);
  for (let o = 0; o < n; o++) {
    const nc = +argv[i]; const logm = argv[i + 1]; i += 2;
    const nums = [];
    for (let c = 0; c < nc; c++) {
      const argc = +argv[i++];
      const a = argv.slice(i, i + argc).map((v) => (String(v)[0] === '#' ? keys[+String(v).slice(1) - 1] : v));
      i += argc;
      if (a[0] === 'BIT') {
        let cur = memExec(['HGET', a[1], a[2]]) || '';
        const d = +a[3];
        if (cur.length < d) cur += '0'.repeat(d - cur.length);
        cur = cur.slice(0, d - 1) + a[4] + cur.slice(d);
        memExec(['HSET', a[1], a[2], cur]);
      } else if (a[0] === 'NUM') {
        let last = memExec(['HLEN', a[1]]);
        for (const id of a.slice(2)) if (memExec(['HSETNX', a[1], id, last + 1]) === 1) nums.push(`"${id}":${++last}`);
      } else memExec(a);
    }
    ver = memExec(['INCR', keys[3]]);
    memExec(['ZADD', keys[4], ver, ver + '|' + logm]);
    if (nums.length) {
      ver = memExec(['INCR', keys[3]]);
      memExec(['ZADD', keys[4], ver, `${ver}|{"t":"nums","n":{${nums.join(',')}}}`]);
    }
  }
  memExec(['ZREMRANGEBYRANK', keys[4], 0, -(LOG_KEEP + 1)]);
  return ver;
}

function memExec([cmd, key, ...args]) {
  switch (String(cmd).toUpperCase()) {
    case 'EVAL': {
      const nk = +args[0];
      return memEval(args.slice(1, 1 + nk), args.slice(1 + nk));
    }
    case 'HSET': {
      const h = hash(key, true);
      let n = 0;
      for (let i = 0; i < args.length; i += 2) { if (!h.has(args[i])) n++; h.set(String(args[i]), String(args[i + 1])); }
      return n;
    }
    case 'HSETNX': {
      const h = hash(key, true);
      if (h.has(String(args[0]))) return 0;
      h.set(String(args[0]), String(args[1]));
      return 1;
    }
    case 'HGET': { const h = hash(key); return h && h.has(String(args[0])) ? h.get(String(args[0])) : null; }
    case 'HGETALL': { const h = hash(key); return h ? [...h].flat() : []; }
    case 'HLEN': { const h = hash(key); return h ? h.size : 0; }
    case 'HMGET': { const h = hash(key); return args.map((f) => (h && h.has(String(f)) ? h.get(String(f)) : null)); }
    case 'HDEL': {
      const h = hash(key);
      let n = 0;
      if (h) for (const f of args) if (h.delete(String(f))) n++;
      return n;
    }
    case 'GET': {
      const v = mem.get(key);
      return v === undefined || typeof v === 'object' ? null : String(v);
    }
    case 'SET': {
      mem.set(key, String(args[0]));
      const ex = args.findIndex((a) => String(a).toUpperCase() === 'EX');
      if (ex >= 0) setTimeout(() => mem.delete(key), +args[ex + 1] * 1000).unref?.();
      return 'OK';
    }
    case 'INCR': {
      const n = (parseInt(mem.get(key), 10) || 0) + 1;
      mem.set(key, String(n));
      return n;
    }
    case 'EXPIRE': { if (mem.has(key)) setTimeout(() => mem.delete(key), +args[0] * 1000).unref?.(); return 1; }
    case 'DEL': {
      let n = 0;
      for (const k of [key, ...args]) if (mem.delete(k)) n++;
      return n;
    }
    case 'ZADD': {
      const z = zset(key, true);
      z.push([+args[0], String(args[1])]);
      z.sort((a, b) => a[0] - b[0]);
      return 1;
    }
    case 'ZRANGEBYSCORE': {
      const z = zset(key) || [];
      const lo = String(args[0]), excl = lo[0] === '(';
      const min = lo === '-inf' ? -Infinity : +(excl ? lo.slice(1) : lo);
      return z.filter(([s]) => (excl ? s > min : s >= min)).map(([, m]) => m);
    }
    case 'ZRANGE': {   // only "0 0 WITHSCORES" is used
      const z = zset(key) || [];
      return z.length ? [z[0][1], String(z[0][0])] : [];
    }
    case 'ZREMRANGEBYRANK': {
      const z = zset(key);
      if (!z) return 0;
      const stop = +args[1], keep = stop < 0 ? -stop - 1 : 0;
      const drop = Math.max(0, z.length - keep);
      z.splice(0, drop);
      return drop;
    }
  }
  throw new Error('unsupported command ' + cmd);
}
