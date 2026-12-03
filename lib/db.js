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

/* ---------- in-memory fallback (local development only) ---------- */
const mem = (globalThis.__rfmem ||= new Map());

function memExec([cmd, key, ...args]) {
  switch (String(cmd).toUpperCase()) {
    case 'HSET': {
      let h = mem.get(key);
      if (!(h instanceof Map)) { h = new Map(); mem.set(key, h); }
      let n = 0;
      for (let i = 0; i < args.length; i += 2) { if (!h.has(args[i])) n++; h.set(args[i], String(args[i + 1])); }
      return n;
    }
    case 'HGETALL': {
      const h = mem.get(key);
      return h instanceof Map ? [...h].flat() : [];
    }
    case 'HDEL': {
      const h = mem.get(key);
      let n = 0;
      if (h instanceof Map) for (const f of args) if (h.delete(f)) n++;
      return n;
    }
    case 'SADD': {
      let s = mem.get(key);
      if (!(s instanceof Set)) { s = new Set(); mem.set(key, s); }
      let n = 0;
      for (const m of args) if (!s.has(m)) { s.add(m); n++; }
      return n;
    }
    case 'SREM': {
      const s = mem.get(key);
      let n = 0;
      if (s instanceof Set) for (const m of args) if (s.delete(m)) n++;
      return n;
    }
    case 'SMEMBERS': {
      const s = mem.get(key);
      return s instanceof Set ? [...s] : [];
    }
    case 'GET': {
      const v = mem.get(key);
      return v === undefined || v instanceof Map || v instanceof Set ? null : String(v);
    }
    case 'INCR': {
      const n = (parseInt(mem.get(key), 10) || 0) + 1;
      mem.set(key, String(n));
      return n;
    }
    case 'DEL': {
      let n = 0;
      for (const k of [key, ...args]) if (mem.delete(k)) n++;
      return n;
    }
  }
  throw new Error('unsupported command ' + cmd);
}
