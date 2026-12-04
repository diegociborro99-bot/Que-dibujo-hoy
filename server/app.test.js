'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { Pool } = require('pg');
const { createApp } = require('./app');
const { merge, cleanPayload } = require('./sync');

const dr = (id, d, extra = {}) => ({ id, d, cat: 'objeto', es: 'Una taza', en: 'cup', m: 'lapiz', img: null, ...extra });

test('merge: unión por id y respeta clearedAt', () => {
  const a = { drawings: [dr('aaaaaa', 100), dr('bbbbbb', 200)], clearedAt: 0, idx: 1, idxAt: 5 };
  const b = { drawings: [dr('bbbbbb', 200), dr('cccccc', 300)], clearedAt: 150, idx: 2, idxAt: 9 };
  const m = merge(a, b);
  assert.deepStrictEqual(m.drawings.map((x) => x.id), ['bbbbbb', 'cccccc']);
  assert.strictEqual(m.clearedAt, 150);
  assert.strictEqual(m.idx, 2);
});

test('cleanPayload: descarta dibujos inválidos y urls no http', () => {
  const p = cleanPayload({ drawings: [dr('x', 1), dr('okokok', 5, { img: { src: 'javascript:alert(1)' } }), null], idx: 99 });
  assert.strictEqual(p.drawings.length, 1);
  assert.strictEqual(p.drawings[0].img, null);
  assert.strictEqual(p.idx, 6);
});

const url = process.env.TEST_DATABASE_URL;
const skip = !url && 'sin TEST_DATABASE_URL';

// Base de datos limpia + servidor en un puerto libre. Devuelve un cliente HTTP sencillo.
async function startApp(t, opts = {}) {
  const pool = new Pool({ connectionString: url });
  await pool.query('DROP TABLE IF EXISTS drawings, sync_state, users CASCADE');
  await pool.query(fs.readFileSync(__dirname + '/schema.sql', 'utf8'));
  const app = createApp({ pool, secret: 'x'.repeat(32), allowedOrigin: 'https://ok.example', ...opts });
  const srv = app.listen(0);
  const base = 'http://127.0.0.1:' + srv.address().port;
  t.after(async () => { srv.close(); await pool.end(); });
  const call = async (path, body, token) => {
    const r = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = {};
    try { json = JSON.parse(text); } catch { /* respuesta vacía o no JSON */ }
    return { status: r.status, body: json, text, headers: r.headers };
  };
  return { call, base, pool };
}

test('API de extremo a extremo', { skip }, async (t) => {
  const { call, base } = await startApp(t);

  assert.strictEqual((await call('/auth/register', { username: 'a', password: '12345678' })).status, 400);
  assert.strictEqual((await call('/auth/register', { username: 'diego', password: 'corta' })).status, 400);
  const reg = await call('/auth/register', { username: 'Diego', password: 'contraseña-larga' });
  assert.strictEqual(reg.status, 201);
  assert.strictEqual((await call('/auth/register', { username: 'diego', password: 'contraseña-larga' })).status, 409);
  assert.strictEqual((await call('/auth/login', { username: 'diego', password: 'mala-mala' })).status, 401);
  assert.strictEqual((await call('/auth/login', { username: 'nadie', password: 'mala-mala' })).status, 401);
  const login = await call('/auth/login', { username: 'diego', password: 'contraseña-larga' });
  assert.strictEqual(login.status, 200);

  assert.strictEqual((await call('/sync')).status, 401);
  assert.strictEqual((await call('/sync', null, 'basura')).status, 401);

  // Dispositivo A sube dos dibujos
  const A = reg.body.token, B = login.body.token;
  let r = await call('/sync', { drawings: [dr('aaaaaa', 100), dr('bbbbbb', 200)], idx: 2, idxAt: 10 }, A);
  assert.strictEqual(r.body.drawings.length, 2);
  // Dispositivo B sube uno distinto y recibe los tres
  r = await call('/sync', { drawings: [dr('cccccc', 300)], idx: 0, idxAt: 5 }, B);
  assert.deepStrictEqual(r.body.drawings.map((x) => x.id), ['aaaaaa', 'bbbbbb', 'cccccc']);
  assert.strictEqual(r.body.idx, 2, 'gana el cambio de idx más reciente');
  // Borrar historial desde A: B no lo resucita al sincronizar con datos viejos
  r = await call('/sync', { drawings: [], clearedAt: 400, idx: 3, idxAt: 20 }, A);
  assert.strictEqual(r.body.drawings.length, 0);
  r = await call('/sync', { drawings: [dr('aaaaaa', 100)], idx: 3, idxAt: 20 }, B);
  assert.strictEqual(r.body.drawings.length, 0);
  assert.strictEqual((await call('/sync', null, B)).body.clearedAt, 400);

  // Otro usuario no ve nada ajeno
  const o = await call('/auth/register', { username: 'otra', password: 'otra-contraseña' });
  await call('/sync', { drawings: [dr('dddddd', 500)] }, o.body.token);
  assert.deepStrictEqual((await call('/sync', null, A)).body.drawings, []);

  // La web se sirve en la raíz
  const home = await fetch(base + '/');
  assert.strictEqual(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  assert.match(await home.text(), /¿Qué dibujo hoy\?/);

  // CORS
  const pre = await fetch(base + '/sync', { method: 'OPTIONS', headers: { Origin: 'https://ok.example' } });
  assert.strictEqual(pre.headers.get('access-control-allow-origin'), 'https://ok.example');
  const bad = await fetch(base + '/health', { headers: { Origin: 'https://evil.example' } });
  assert.strictEqual(bad.headers.get('access-control-allow-origin'), null);
});

// Unsplash simulado: las claves de `valid` funcionan, 'limite-de-unsplash' da 403 por límite, el resto 401.
function fakeUnsplash() {
  const calls = [];
  const valid = new Set(['buena-clave-unsplash']);
  const hooks = { beforeSearch: null }; // permite simular cambios mientras Unsplash responde
  const photo = (n) => ({
    id: 'ph' + n + 'abcdef', width: 4000, height: 3000, alt_description: 'white ceramic cup', description: null,
    urls: {
      raw: 'https://images.unsplash.com/photo-' + n + '?ixid=abc',
      regular: 'https://images.unsplash.com/photo-' + n + '?w=1080',
      small: 'https://images.unsplash.com/photo-' + n + '?w=400',
    },
    links: { html: 'https://unsplash.com/photos/ph' + n, download_location: 'https://api.unsplash.com/photos/ph' + n + 'abcdef/download?ixid=abc' },
    user: { name: 'Ana Pérez', links: { html: 'https://unsplash.com/@ana' } },
  });
  const fetchFn = async (u, opts = {}) => {
    const auth = (opts.headers || {}).Authorization || '';
    calls.push({ url: String(u), auth });
    const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    if (hooks.beforeSearch && String(u).includes('/search/')) await hooks.beforeSearch(new URL(u).searchParams.get('query'));
    if (auth === 'Client-ID limite-de-unsplash') return res(403, 'Rate Limit Exceeded');
    if (!valid.has(auth.replace('Client-ID ', ''))) return res(401, { errors: ['OAuth error: The access token is invalid'] });
    if (String(u).includes('/download')) return res(200, { url: 'https://images.unsplash.com/x' });
    return res(200, { total: 2, results: [photo(1), photo(2)] });
  };
  return { calls, fetchFn, valid, hooks };
}

test('schema.sql añade la columna de Unsplash a una base ya existente', { skip }, async () => {
  const pool = new Pool({ connectionString: url });
  try {
    await pool.query('DROP TABLE IF EXISTS drawings, sync_state, users CASCADE');
    await pool.query(`CREATE TABLE users (id BIGSERIAL PRIMARY KEY, username TEXT NOT NULL UNIQUE,
      pass_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await pool.query(fs.readFileSync(__dirname + '/schema.sql', 'utf8'));
    const r = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='unsplash_key'`);
    assert.strictEqual(r.rows.length, 1);
  } finally { await pool.end(); }
});

test('Unsplash: clave guardada en la cuenta y búsqueda a través del servidor', { skip }, async (t) => {
  const un = fakeUnsplash();
  const { call, pool } = await startApp(t, { fetchFn: un.fetchFn });
  const creds = { username: 'diego', password: 'contraseña-larga' };
  const A = (await call('/auth/register', creds)).body.token;
  const B = (await call('/auth/login', creds)).body.token;

  // /me
  assert.strictEqual((await call('/me')).status, 401);
  let r = await call('/me', null, A);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { username: 'diego', unsplash: false });

  // Sin clave: /photos responde vacío sin llamar a Unsplash; sin sesión, 401
  assert.strictEqual((await call('/photos?q=cup')).status, 401);
  r = await call('/photos?q=cup', null, A);
  assert.deepStrictEqual(r.body, { unsplash: false, photos: [] });
  assert.strictEqual(un.calls.length, 0);

  // Claves que no valen
  r = await call('/me/unsplash', { key: 'mala' }, A);
  assert.strictEqual(r.status, 400, 'formato imposible: ni se pregunta a Unsplash');
  assert.strictEqual(un.calls.length, 0);
  r = await call('/me/unsplash', { key: 'otra-clave-que-no-es' }, A);
  assert.strictEqual(r.status, 400);
  assert.match(r.body.error, /Access Key/);
  r = await call('/me/unsplash', { key: 'limite-de-unsplash' }, A);
  assert.strictEqual(r.status, 503);
  assert.match(r.body.error, /límite/);
  assert.strictEqual((await call('/me', null, A)).body.unsplash, false);

  // Clave buena, pegada con espacios y con el prefijo «Client-ID»
  r = await call('/me/unsplash', { key: '  Client-ID buena-clave-unsplash ' }, A);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { unsplash: true });

  // El otro dispositivo del mismo usuario ya la tiene, y la clave nunca se devuelve
  r = await call('/me', null, B);
  assert.strictEqual(r.body.unsplash, true);
  assert.doesNotMatch(r.text, /buena-clave/);

  // Búsqueda
  const before = un.calls.length;
  r = await call('/photos?q=' + encodeURIComponent('coffee cup'), null, B);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.unsplash, true);
  assert.strictEqual(r.body.photos.length, 2);
  const last = un.calls[un.calls.length - 1];
  assert.strictEqual(un.calls.length, before + 1);
  assert.strictEqual(last.auth, 'Client-ID buena-clave-unsplash');
  assert.match(last.url, /^https:\/\/api\.unsplash\.com\/search\/photos\?/);
  assert.match(last.url, /query=coffee%20cup/);
  assert.match(last.url, /content_filter=high/);
  const p = r.body.photos[0];
  assert.strictEqual(p.id, 'unph1abcdef');
  assert.strictEqual(p.from, 'Unsplash');
  assert.strictEqual(p.by, 'Ana Pérez');
  assert.strictEqual(p.title, 'white ceramic cup');
  assert.strictEqual(p.lic, 'Licencia Unsplash');
  assert.strictEqual(p.w, 4000);
  assert.strictEqual(p.h, 3000);
  assert.match(p.src, /^https:\/\/images\.unsplash\.com\/photo-1\?ixid=abc&.*w=1600/);
  assert.strictEqual(p.thumb, 'https://images.unsplash.com/photo-1?w=400');
  assert.strictEqual(p.link, 'https://unsplash.com/photos/ph1?utm_source=que_dibujo_hoy&utm_medium=referral');
  assert.strictEqual(p.byLink, 'https://unsplash.com/@ana?utm_source=que_dibujo_hoy&utm_medium=referral');

  // Caché: la misma consulta (aunque cambien mayúsculas) no vuelve a gastar cupo
  await call('/photos?q=' + encodeURIComponent('Coffee  Cup'), null, A);
  assert.strictEqual(un.calls.length, before + 1);
  assert.strictEqual((await call('/photos?q=', null, A)).status, 400);

  // Aviso de uso a Unsplash cuando se dibuja una de sus fotos
  r = await call('/photos/used', { id: 'unph1abcdef' }, A);
  assert.strictEqual(r.status, 204);
  assert.strictEqual(un.calls[un.calls.length - 1].url, 'https://api.unsplash.com/photos/ph1abcdef/download?ixid=abc',
    'usa el download_location que dio Unsplash (con ixid)');
  r = await call('/photos/used', { id: 'unzzzzzzzz' }, A);
  assert.strictEqual(r.status, 204);
  assert.strictEqual(un.calls[un.calls.length - 1].url, 'https://api.unsplash.com/photos/zzzzzzzz/download',
    'si no lo conoce, construye la dirección desde el id');
  assert.strictEqual((await call('/photos/used', { id: 'https://evil.example/x' }, A)).status, 400);

  // Otro usuario no usa la clave de diego
  const o = (await call('/auth/register', { username: 'otra', password: 'otra-contraseña' })).body.token;
  assert.deepStrictEqual((await call('/photos?q=tea', null, o)).body, { unsplash: false, photos: [] });

  // Si mientras se busca con la clave vieja otro dispositivo guarda una nueva, la nueva no se da por revocada
  un.hooks.beforeSearch = async (q) => {
    if (q !== 'race case') return;
    await pool.query(`UPDATE users SET unsplash_key='nueva-clave-unsplash' WHERE username='diego'`);
    un.valid.delete('buena-clave-unsplash'); un.valid.add('nueva-clave-unsplash');
  };
  r = await call('/photos?q=' + encodeURIComponent('race case'), null, A);
  assert.deepStrictEqual(r.body, { unsplash: true, photos: [] });
  assert.strictEqual((await call('/me', null, B)).body.unsplash, true);
  un.hooks.beforeSearch = null;
  un.valid.add('buena-clave-unsplash');
  assert.deepStrictEqual((await call('/me/unsplash', { key: 'buena-clave-unsplash' }, A)).body, { unsplash: true });

  // Si Unsplash deja de aceptar la clave guardada, se quita de la cuenta y se avisa
  un.valid.delete('buena-clave-unsplash');
  r = await call('/photos?q=teapot', null, A);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { unsplash: false, revoked: true, photos: [] });
  assert.strictEqual((await call('/me', null, B)).body.unsplash, false, 'todos los dispositivos se enteran');
  un.valid.add('buena-clave-unsplash');
  assert.deepStrictEqual((await call('/me/unsplash', { key: 'buena-clave-unsplash' }, A)).body, { unsplash: true });

  // Quitar la clave
  r = await call('/me/unsplash', { key: '' }, A);
  assert.deepStrictEqual(r.body, { unsplash: false });
  assert.strictEqual((await call('/me', null, B)).body.unsplash, false);
});
