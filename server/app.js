'use strict';
const path = require('path');
const express = require('express');
const { hashPassword, checkPassword, signToken, verifyToken } = require('./auth');
const { cleanPayload, merge } = require('./sync');

const USER_RE = /^[a-z0-9_.-]{3,30}$/;

// ---- Unsplash ----
const UNSPLASH = 'https://api.unsplash.com';
const UTM = 'utm_source=que_dibujo_hoy&utm_medium=referral';
const UNSPLASH_KEY_RE = /^[A-Za-z0-9_-]{10,100}$/;
const UNSPLASH_ID_RE = /^[A-Za-z0-9_-]{6,30}$/;
const CACHE_MS = 6 * 3600 * 1000;
const CACHE_MAX = 300;
const BAD_KEY = 'Unsplash no acepta esa clave. Copia la «Access Key» de tu app (no la «Secret key»).';

const addQuery = (u, q) => (u ? u + (u.includes('?') ? '&' : '?') + q : '');

// Convierte una foto de la API de Unsplash al formato que usa la web.
function unsplashPhoto(p) {
  return {
    id: 'un' + p.id,
    src: addQuery(p.urls?.raw, 'w=1600&fit=max&q=80&auto=format') || p.urls?.regular || '',
    thumb: p.urls?.small || p.urls?.thumb || '',
    title: p.alt_description || p.description || '',
    by: p.user?.name || '',
    byLink: addQuery(p.user?.links?.html, UTM),
    lic: 'Licencia Unsplash',
    link: addQuery(p.links?.html, UTM),
    from: 'Unsplash',
    w: p.width, h: p.height,
  };
}

class UnsplashError extends Error {
  constructor(status, message, invalidKey = false) { super(message); this.status = status; this.invalidKey = invalidKey; }
}

// Limitador sencillo en memoria para registro y login: máx. 20 intentos / 10 min por IP.
function limiter(max = 20, windowMs = 10 * 60 * 1000) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now(), k = req.ip;
    const arr = (hits.get(k) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.' });
    arr.push(now); hits.set(k, arr);
    if (hits.size > 5000) for (const [key, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(key);
    next();
  };
}

function createApp({ pool, secret, allowedOrigin, fetchFn = fetch }) {
  if (!secret || secret.length < 16) throw new Error('JWT_SECRET demasiado corto');
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.use((req, res, next) => {
    const o = req.headers.origin;
    const ok = allowedOrigin === '*' || (o && allowedOrigin.split(',').map((s) => s.trim()).includes(o));
    if (ok) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin === '*' ? '*' : o);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.get('/health', (req, res) => res.json({ ok: true }));

  const authLimit = limiter();
  const creds = (req) => {
    const u = String(req.body?.username || '').trim().toLowerCase();
    const p = String(req.body?.password || '');
    return { u, p };
  };

  app.post('/auth/register', authLimit, async (req, res, next) => {
    try {
      const { u, p } = creds(req);
      if (!USER_RE.test(u)) return res.status(400).json({ error: 'El usuario debe tener de 3 a 30 caracteres: letras, números, punto, guion o guion bajo.' });
      if (p.length < 8 || p.length > 200) return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres.' });
      const r = await pool.query(
        'INSERT INTO users (username, pass_hash) VALUES ($1,$2) ON CONFLICT (username) DO NOTHING RETURNING id',
        [u, hashPassword(p)]);
      if (!r.rows.length) return res.status(409).json({ error: 'Ese usuario ya existe.' });
      res.status(201).json({ token: signToken(r.rows[0].id, secret), username: u });
    } catch (e) { next(e); }
  });

  app.post('/auth/login', authLimit, async (req, res, next) => {
    try {
      const { u, p } = creds(req);
      const r = await pool.query('SELECT id, pass_hash FROM users WHERE username=$1', [u]);
      // Se hace el hash aunque el usuario no exista para no revelar su existencia por tiempo.
      const ok = r.rows.length ? checkPassword(p, r.rows[0].pass_hash) : (checkPassword(p, hashPassword('x')), false);
      if (!ok) return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
      res.json({ token: signToken(r.rows[0].id, secret), username: u });
    } catch (e) { next(e); }
  });

  const requireAuth = (req, res, next) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    const uid = m && verifyToken(m[1], secret);
    if (!uid) return res.status(401).json({ error: 'Sesión caducada.' });
    req.uid = uid; next();
  };

  // Lee el estado guardado del usuario dentro de una transacción ya abierta.
  async function load(c, uid) {
    const s = await c.query('SELECT idx, idx_at, cleared_at FROM sync_state WHERE user_id=$1', [uid]);
    const d = await c.query('SELECT data FROM drawings WHERE user_id=$1', [uid]);
    const row = s.rows[0] || {};
    return {
      drawings: d.rows.map((r) => r.data),
      clearedAt: Number(row.cleared_at || 0), idx: row.idx || 0, idxAt: Number(row.idx_at || 0),
    };
  }

  async function syncTx(uid, incoming) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // Serializa las sincronizaciones del mismo usuario.
      await c.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [uid]);
      const stored = await load(c, uid);
      const out = incoming ? merge(stored, incoming) : stored;
      if (incoming) {
        await c.query(
          `INSERT INTO sync_state (user_id, idx, idx_at, cleared_at) VALUES ($1,$2,$3,$4)
           ON CONFLICT (user_id) DO UPDATE SET idx=$2, idx_at=$3, cleared_at=$4`,
          [uid, out.idx, out.idxAt, out.clearedAt]);
        await c.query('DELETE FROM drawings WHERE user_id=$1 AND (d <= $2 OR NOT (id = ANY($3)))',
          [uid, out.clearedAt, out.drawings.map((x) => x.id)]);
        for (const x of out.drawings) {
          await c.query(
            `INSERT INTO drawings (user_id, id, d, data) VALUES ($1,$2,$3,$4)
             ON CONFLICT (user_id, id) DO UPDATE SET d=$3, data=$4`,
            [uid, x.id, x.d, x]);
        }
      }
      await c.query('COMMIT');
      return out;
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  }

  // ---- Unsplash: la clave vive en la cuenta y las búsquedas pasan por aquí ----
  async function unsplash(key, path) {
    let r;
    try {
      r = await fetchFn(UNSPLASH + path, {
        headers: { Authorization: 'Client-ID ' + key, 'Accept-Version': 'v1' },
        signal: AbortSignal.timeout(8000),
      });
    } catch { throw new UnsplashError(502, 'No se pudo contactar con Unsplash. Inténtalo más tarde.'); }
    if (r.status === 401) throw new UnsplashError(400, BAD_KEY, true);
    if (r.status === 403 || r.status === 429) throw new UnsplashError(503, 'Unsplash ha llegado a su límite de búsquedas por hora. Prueba dentro de un rato.');
    if (!r.ok) throw new UnsplashError(502, 'Unsplash no responde bien ahora mismo. Inténtalo más tarde.');
    return r.json();
  }
  const searchPath = (q, n) => '/search/photos?per_page=' + n + '&content_filter=high&query=' + encodeURIComponent(q);
  const userKey = async (uid) =>
    (await pool.query('SELECT unsplash_key FROM users WHERE id=$1', [uid])).rows[0]?.unsplash_key || null;
  const sendError = (res, next, e) => (e instanceof UnsplashError ? res.status(e.status).json({ error: e.message }) : next(e));

  app.get('/me', requireAuth, async (req, res, next) => {
    try {
      const r = await pool.query('SELECT username, unsplash_key IS NOT NULL AS unsplash FROM users WHERE id=$1', [req.uid]);
      if (!r.rows.length) return res.status(401).json({ error: 'Sesión caducada.' });
      res.json({ username: r.rows[0].username, unsplash: r.rows[0].unsplash });
    } catch (e) { next(e); }
  });

  const keyLimit = limiter();
  app.post('/me/unsplash', requireAuth, keyLimit, async (req, res, next) => {
    try {
      const key = String(req.body?.key || '').trim().replace(/^Client-ID\s+/i, '');
      if (key && !UNSPLASH_KEY_RE.test(key)) return res.status(400).json({ error: BAD_KEY });
      if (key) await unsplash(key, searchPath('cup', 1)); // comprueba que Unsplash la acepta
      await pool.query('UPDATE users SET unsplash_key=$2 WHERE id=$1', [req.uid, key || null]);
      res.json({ unsplash: !!key });
    } catch (e) { sendError(res, next, e); }
  });

  // Los resultados no dependen de la clave: se guardan en caché por consulta para ahorrar cupo.
  const photoCache = new Map();
  // id de foto → download_location que dio Unsplash (con su ixid), para avisar del uso.
  const downloads = new Map();
  const DOWNLOAD_RE = /^https:\/\/api\.unsplash\.com\/photos\//;
  const photoLimit = limiter(300);
  app.get('/photos', requireAuth, photoLimit, async (req, res, next) => {
    try {
      const q = String(req.query.q || '').trim().replace(/\s+/g, ' ').slice(0, 100);
      if (!q) return res.status(400).json({ error: 'Falta la búsqueda.' });
      const key = await userKey(req.uid);
      if (!key) return res.json({ unsplash: false, photos: [] });
      const k = q.toLowerCase();
      const hit = photoCache.get(k);
      if (hit && Date.now() - hit.t < CACHE_MS) return res.json({ unsplash: true, photos: hit.photos });
      let j;
      try { j = await unsplash(key, searchPath(q, 30)); } catch (e) {
        if (!e.invalidKey) throw e;
        // Unsplash ya no acepta la clave guardada: se quita y se avisa. Si entretanto se guardó otra, esa sigue.
        const u = await pool.query('UPDATE users SET unsplash_key=NULL WHERE id=$1 AND unsplash_key=$2', [req.uid, key]);
        return res.json(u.rowCount ? { unsplash: false, revoked: true, photos: [] } : { unsplash: true, photos: [] });
      }
      for (const p of j.results || []) {
        if (DOWNLOAD_RE.test(p.links?.download_location || '')) downloads.set(p.id, p.links.download_location);
      }
      while (downloads.size > 5000) downloads.delete(downloads.keys().next().value);
      const photos = (j.results || []).map(unsplashPhoto).filter((f) => /^https:\/\//.test(f.src));
      photoCache.delete(k);
      photoCache.set(k, { t: Date.now(), photos });
      if (photoCache.size > CACHE_MAX) photoCache.delete(photoCache.keys().next().value);
      res.json({ unsplash: true, photos });
    } catch (e) { sendError(res, next, e); }
  });

  // Unsplash pide avisar cuando se usa una de sus fotos (aquí: cuando se marca como dibujada).
  app.post('/photos/used', requireAuth, photoLimit, async (req, res, next) => {
    try {
      const id = String(req.body?.id || '').replace(/^un/, '');
      if (!UNSPLASH_ID_RE.test(id)) return res.status(400).json({ error: 'Foto no válida.' });
      const key = await userKey(req.uid);
      const known = downloads.get(id);
      if (key) await unsplash(key, known ? known.slice(UNSPLASH.length) : '/photos/' + id + '/download');
      res.sendStatus(204);
    } catch (e) { sendError(res, next, e); }
  });

  app.get('/sync', requireAuth, async (req, res, next) => {
    try { res.json(await syncTx(req.uid, null)); } catch (e) { next(e); }
  });
  app.post('/sync', requireAuth, async (req, res, next) => {
    try { res.json(await syncTx(req.uid, cleanPayload(req.body))); } catch (e) { next(e); }
  });

  // La web (una sola página) se sirve desde la misma dirección que la API.
  app.use(express.static(path.join(__dirname, 'public')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Demasiados datos.' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON no válido.' });
    console.error(err);
    res.status(500).json({ error: 'Error del servidor.' });
  });
  return app;
}

module.exports = { createApp };
