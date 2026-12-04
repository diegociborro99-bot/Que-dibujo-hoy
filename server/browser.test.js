'use strict';
// Prueba de extremo a extremo en Chromium: la web y el servidor reales sobre Postgres, con Unsplash,
// Openverse y Wikimedia simulados (no sale nada a internet). Recorre la búsqueda de fotos, la clave de
// Unsplash en la cuenta y varios dispositivos, y provoca fallos: cortes de conexión, servidor lento,
// clave revocada, límites de las API…
// Necesita TEST_DATABASE_URL y Playwright con Chromium:
//   npm install --no-save playwright && npx playwright install chromium
// Si falta alguno, la prueba se salta.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { createApp } = require('./app');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch { /* sin Playwright: se salta */ }
const url = process.env.TEST_DATABASE_URL;
const skip = (!url && 'sin TEST_DATABASE_URL') || (!chromium && 'sin Playwright');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const UNSPLASH_IMG = /^https:\/\/images\.unsplash\.com\//;
const GOOD = /\/good\//; // las fotos simuladas que sí sirven llevan /good/ en la dirección

// Openverse simulado: mezcla de fotos buenas y de las que hay que descartar
function openverseFor(q) {
  const r = (id, title, extra = {}) => ({ id, title, tags: [], url: 'https://ov.example/' + (extra.good ? 'good' : 'bad') + '/' + id + '.jpg',
    thumbnail: 'https://ov.example/t/' + id + '.jpg', width: 2000, height: 1500, creator: 'Autor', license: 'by', license_version: '2.0',
    foreign_landing_url: 'https://ov.example/' + id, ...extra });
  return { results: [
    r('a1', 'Misty mountains', { tags: [{ name: 'fog' }] }),
    r('a2', 'Map of ' + q),
    r('a3', q + ' on a table', { good: true }),
    r('a4', 'Nice ' + q, { width: 200, height: 150 }),
    r('a5', 'IMG_2231', { tags: [{ name: q }], good: true, foreign_landing_url: 'javascript:alert(1)' }),
    r('a6', 'Painting of ' + q),
  ] };
}
// Wikimedia Commons simulado: una JPEG buena, un PNG (diagrama) y una JPEG ajena al tema
function commonsFor(q) {
  const p = (id, title, mime, good, extra = {}) => ({ pageid: id, index: id, title, imageinfo: [{ mime, width: 3000, height: 2000,
    url: 'https://upload.wikimedia.org/' + (good ? 'good' : 'bad') + '/' + id + '.jpg', thumburl: 'https://upload.wikimedia.org/' + (good ? 'good' : 'bad') + '/t' + id + '.jpg',
    descriptionurl: 'https://commons.wikimedia.org/wiki/' + id, extmetadata: { Artist: { value: '<a href="x">Bob</a>' }, LicenseShortName: { value: 'CC BY-SA 4.0' }, ...extra } }] });
  return { query: { pages: {
    1: p(1, 'File:' + q + ' close-up.jpg', 'image/jpeg', true),
    2: p(2, 'File:Diagram of ' + q + '.png', 'image/png', false),
    3: p(3, 'File:Old street 1920.jpg', 'image/jpeg', false, { ImageDescription: { value: 'A street' } }),
  } } };
}

test('navegador: fotos que coinciden con el tema, Unsplash en la cuenta y varios dispositivos', { skip, timeout: 240000 }, async (t) => {
  const results = [];
  const chk = (ok, msg) => results.push([!!ok, msg.trim()]);

  // Controles para provocar fallos
  const knobs = { imagesDown: false, photosDelay: 0, photosFailOnce: false, openverseDelay: 0, openverse429: false, ovCalls: 0, wmCalls: 0, photosCalls: 0 };
  const validKeys = new Set(['buena-clave-unsplash']);
  // Unsplash simulado (lo usa el servidor)
  const unCalls = [];
  const fetchFn = async (u, opts = {}) => {
    const auth = (opts.headers || {}).Authorization || '';
    unCalls.push(String(u));
    const res = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (!validKeys.has(auth.replace('Client-ID ', ''))) return res(401, { errors: ['invalid'] });
    if (String(u).includes('/download')) return res(200, {});
    const q = new URL(u).searchParams.get('query');
    return res(200, { results: [1, 2, 3, 4, 5, 6, 7].map((n) => ({
      id: 'u' + n + 'abcdef', width: 4000, height: 3000, alt_description: q + ' photo ' + n,
      urls: { raw: 'https://images.unsplash.com/photo-' + n + '?ixid=x', small: 'https://images.unsplash.com/photo-' + n + '?w=400' },
      links: { html: 'https://unsplash.com/photos/u' + n }, user: { name: 'Ana', links: { html: 'https://unsplash.com/@ana' } },
    })) });
  };

  const pool = new Pool({ connectionString: url });
  let browser, srv;
  try {
    await pool.query('DROP TABLE IF EXISTS drawings, sync_state, users CASCADE');
    await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
    srv = createApp({ pool, secret: 'x'.repeat(32), allowedOrigin: 'https://ok.example', fetchFn }).listen(0);
    const base = 'http://localhost:' + srv.address().port;
    browser = await chromium.launch();
    const errors = [], loadFails = [];

    // Un «dispositivo»: navegador aparte, con sesión o estado guardados opcionales
    async function device(storedAuth, storedState) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await ctx.addInitScript(([o, a, st]) => {
        if (sessionStorage.getItem('init')) return;
        sessionStorage.setItem('init', '1'); localStorage.setItem('quedibujo.api', o);
        if (a) localStorage.setItem('quedibujo.auth', a);
        if (st) localStorage.setItem('quedibujo.v1', st);
      }, [base, storedAuth ? JSON.stringify(storedAuth) : '', storedState ? JSON.stringify(storedState) : '']);
      await ctx.route('https://fonts.googleapis.com/**', (r) => r.abort());
      await ctx.route('https://fonts.gstatic.com/**', (r) => r.abort());
      await ctx.route('https://api.openverse.org/**', async (r) => {
        knobs.ovCalls++;
        if (knobs.openverse429) return r.fulfill({ status: 429, json: { detail: 'throttled' } });
        if (knobs.openverseDelay) await new Promise((x) => setTimeout(x, knobs.openverseDelay));
        r.fulfill({ json: openverseFor(new URL(r.request().url()).searchParams.get('q')) });
      });
      await ctx.route('https://commons.wikimedia.org/**', (r) => {
        knobs.wmCalls++;
        r.fulfill({ json: commonsFor(new URL(r.request().url()).searchParams.get('gsrsearch').replace('filetype:bitmap ', '')) });
      });
      await ctx.route((u) => u.pathname === '/photos', async (r) => {
        knobs.photosCalls++;
        if (knobs.photosFailOnce) { knobs.photosFailOnce = false; return r.fulfill({ status: 503, json: { error: 'límite' } }); }
        if (knobs.photosDelay) await new Promise((x) => setTimeout(x, knobs.photosDelay));
        r.continue().catch(() => {});
      });
      for (const h of ['https://ov.example/**', 'https://upload.wikimedia.org/**', 'https://images.unsplash.com/**'])
        await ctx.route(h, (r) => (knobs.imagesDown ? r.abort() : r.fulfill({ body: PNG, contentType: 'image/png', headers: { 'Cache-Control': 'no-store' } })));
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error') loadFails.push(m.text() + ' ← ' + m.location().url); });
      await page.goto(base + '/');
      return page;
    }
    const src = (page) => page.evaluate(() => document.querySelector('#photo img:not(.loading)')?.src || '');
    const waitSrc = (page, re, timeout = 5000) => page.waitForFunction((r) => new RegExp(r).test(document.querySelector('#photo img:not(.loading)')?.src || ''),
      re.source, { timeout }).then(() => true, () => false);
    const waitFail = (page) => page.waitForFunction(() => /No he podido/.test(document.querySelector('#state')?.textContent || ''),
      null, { timeout: 8000 }).then(() => true, () => false);
    const openCalls = () => knobs.ovCalls + knobs.wmCalls;

    // 1) Sin sesión: solo fuentes abiertas, y solo fotos que nombran el tema
    const A = await device();
    chk(await waitSrc(A, GOOD), 'sin sesión se muestra una foto que coincide con el tema');
    const callsAfterFirst = openCalls();
    const badPhotos = [], badLinks = [];
    for (let i = 0; i < 6; i++) {
      await A.click('#otherPhoto');
      await A.waitForSelector('#photo img:not(.loading)', { timeout: 5000 });
      if (!GOOD.test(await src(A))) badPhotos.push(await src(A));
      for (const h of await A.$$eval('#credit a', (as) => as.map((a) => a.getAttribute('href')))) if (!/^(https?:\/\/|#$)/.test(h)) badLinks.push(h);
    }
    chk(!badLinks.length, 'el crédito nunca enlaza a direcciones que no sean http(s) ' + badLinks.join(' '));
    chk(!badPhotos.length, '«Otra foto» nunca enseña mapas, cuadros, diagramas, fotos pequeñas ni ajenas al tema ' + badPhotos.join(' '));
    chk(openCalls() === callsAfterFirst, '«Otra foto» reutiliza la búsqueda (sin pedir más a Openverse/Wikimedia)');
    const before = await src(A);
    await A.click('#medium button[data-m="acuarela"]'); await A.waitForTimeout(300);
    chk(openCalls() === callsAfterFirst && (await src(A)) === before, 'cambiar de técnica no cambia la foto');
    await A.click('#unBox summary');
    chk(await A.isVisible('#unHint') && await A.isDisabled('#unKey'), 'sin sesión, el bloque de Unsplash pide entrar primero');
    chk(!(await A.isVisible('#unDel')), 'sin clave no se ve «Quitar»');
    await A.click('#syncBox summary');
    chk(await A.isVisible('#syLogin') && !(await A.isVisible('#syOut')), 'sin sesión se ve «Entrar» y no «Cerrar sesión»');

    // 2) Crear usuario y guardar la clave
    await A.fill('#syUser', 'diego'); await A.fill('#syPass', 'contraseña-larga');
    await A.click('#syReg');
    await A.waitForFunction(() => document.querySelector('#syncSum').textContent.includes('diego'));
    chk(!(await A.isVisible('#unHint')) && !(await A.isDisabled('#unKey')), 'con sesión se puede pegar la clave');
    chk(await A.isVisible('#syOut') && !(await A.isVisible('#syUser')), 'con sesión se ve «Cerrar sesión» y no el formulario de entrada');
    await A.fill('#unKey', 'otra-clave-que-no-es'); await A.click('#unSave');
    await A.waitForFunction(() => document.querySelector('#unMsg').classList.contains('err'));
    chk(/Access Key/.test(await A.textContent('#unMsg')), 'clave mala: mensaje claro en rojo');
    await A.fill('#unKey', 'buena-clave-unsplash'); await A.click('#unSave');
    chk(await waitSrc(A, UNSPLASH_IMG), 'tras guardar la clave, la foto viene de Unsplash');
    chk(/Guardada/.test(await A.textContent('#unMsg')) && (await A.textContent('#unSum')).includes('activadas'), 'mensaje de guardado y estado «activadas»');
    chk(await A.isVisible('#unDel'), 'con clave guardada se ve «Quitar»');
    const credit = await A.innerHTML('#credit');
    chk(credit.includes('https://unsplash.com/@ana?utm_source=que_dibujo_hoy') && credit.includes('Ver original en Unsplash'), 'crédito con enlace al autor y a Unsplash');

    // 3) Dibujarla avisa a Unsplash
    const downloads = () => unCalls.filter((u) => u.includes('/download')).length;
    const dl = downloads();
    await A.click('#done'); await A.waitForTimeout(600);
    chk(downloads() === dl + 1, '«¡Lo he dibujado!» avisa a Unsplash del uso');
    chk(await waitSrc(A, UNSPLASH_IMG), 'el siguiente tema también usa Unsplash');

    // 4) Otro dispositivo: entra y ya tiene Unsplash, sin pegar nada
    const B = await device();
    await waitSrc(B, GOOD);
    await B.click('#syncBox summary');
    await B.fill('#syUser', 'diego'); await B.fill('#syPass', 'contraseña-larga');
    await B.click('#syLogin');
    await B.waitForFunction(() => document.querySelector('#unSum').textContent.includes('activadas'), null, { timeout: 5000 }).catch(() => {});
    chk((await B.textContent('#unSum')).includes('activadas'), 'el otro dispositivo ve la clave activada');
    await B.waitForFunction(() => /Sincronizado \d/.test(document.querySelector('#syMsg').textContent), null, { timeout: 5000 }).catch(() => {});
    chk((await B.locator('.h').count()) === 1, 'y el historial sincronizado');
    await B.click('#otherTopic');
    chk(await waitSrc(B, UNSPLASH_IMG), 'el otro dispositivo busca en Unsplash');

    // 5) Quitar la clave en B; A se entera en su siguiente búsqueda
    await B.click('#unBox summary'); await B.click('#unDel');
    await B.waitForFunction(() => /quitada/.test(document.querySelector('#unMsg').textContent));
    chk(await waitSrc(B, GOOD), 'sin clave vuelve a Openverse/Wikimedia filtradas');
    await A.click('#otherTopic');
    chk(await waitSrc(A, GOOD), 'el primer dispositivo deja de usar Unsplash');
    chk(!(await A.textContent('#unSum')).includes('activadas'), 'y lo refleja en el bloque de Unsplash');

    // 6) Doble clic en «Guardar»: una sola comprobación con Unsplash
    const keyChecks = () => unCalls.filter((u) => u.includes('per_page=1&')).length;
    const c0 = keyChecks();
    await A.fill('#unKey', 'buena-clave-unsplash'); await A.dblclick('#unSave');
    await A.waitForFunction(() => /Guardada/.test(document.querySelector('#unMsg').textContent));
    chk(keyChecks() === c0 + 1, 'doble clic en «Guardar» comprueba la clave una sola vez');
    chk(await waitSrc(A, UNSPLASH_IMG), 'con la clave de nuevo, Unsplash');

    // 7) Unsplash deja de aceptar la clave: se avisa en rojo y se vuelve a las fuentes abiertas.
    // Cada escenario cambia a una categoría aún no buscada para forzar una búsqueda nueva.
    validKeys.delete('buena-clave-unsplash');
    await A.click('.chip[data-i="3"]');
    chk(await waitSrc(A, GOOD), 'clave revocada: la foto viene de Openverse/Wikimedia');
    chk(/ya no acepta/.test(await A.textContent('#unMsg')) && await A.$eval('#unMsg', (e) => e.classList.contains('err')), 'y se avisa en rojo');
    chk(!(await A.textContent('#unSum')).includes('activadas'), 'el bloque deja de decir «activadas»');
    validKeys.add('buena-clave-unsplash');
    await A.fill('#unKey', 'buena-clave-unsplash'); await A.click('#unSave');
    await waitSrc(A, UNSPLASH_IMG);

    // 8) Un fallo pasajero de Unsplash: se usa la alternativa unos minutos y luego se reintenta
    knobs.photosFailOnce = true;
    await A.click('.chip[data-i="4"]');
    chk(await waitSrc(A, GOOD), 'Unsplash falla un momento: se usa la alternativa');
    const pc = knobs.photosCalls;
    await A.click('#otherPhoto');
    chk(await waitSrc(A, GOOD) && knobs.photosCalls === pc, 'durante unos minutos «Otra foto» reutiliza la alternativa sin volver a esperar al servidor');
    await A.evaluate(() => { const real = Date.now; Date.now = () => real() + 4 * 60 * 1000; });
    await A.click('#otherPhoto');
    chk(await waitSrc(A, UNSPLASH_IMG), 'pasados unos minutos vuelve a intentarlo con Unsplash');

    // 9) Servidor lento: no se queda «Buscando…» indefinidamente
    knobs.photosDelay = 9000;
    await A.click('.chip[data-i="5"]');
    chk(await waitSrc(A, GOOD, 8000), 'servidor lento: en pocos segundos aparece una foto de las fuentes abiertas');
    knobs.photosDelay = 0;

    // 10) Dispositivo con la sesión guardada de antes de activar la clave: la descubre y la usa.
    // Empieza ya en la categoría que toca (planta) para que sincronizar no cambie de tema.
    const login = await fetch(base + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'diego', password: 'contraseña-larga' }) });
    const { token } = await login.json();
    knobs.openverseDelay = 800;
    const C = await device({ token, username: 'diego', unsplash: false }, { idx: 1, view: 1 });
    chk(await waitSrc(C, UNSPLASH_IMG), 'al descubrir la clave al cargar, cambia a Unsplash aunque la otra búsqueda acabe después');
    knobs.openverseDelay = 0;
    await C.click('#otherPhoto');
    chk(await waitSrc(C, UNSPLASH_IMG), 'y «Otra foto» sigue en Unsplash');

    // 11) Cerrar sesión con una búsqueda de Unsplash en marcha
    knobs.photosDelay = 1500;
    await C.click('#syncBox summary');
    await C.click('#otherTopic');
    await C.waitForTimeout(200);
    await C.click('#syOut');
    await C.waitForTimeout(2000);
    knobs.photosDelay = 0;
    await C.click('#otherPhoto');
    chk(await waitSrc(C, GOOD), 'tras cerrar sesión, «Otra foto» ya no usa resultados de Unsplash');

    // 12) Corte de las imágenes y recuperación
    knobs.imagesDown = true;
    await C.click('#otherPhoto');
    chk(await waitFail(C), 'sin imágenes, avisa de que no ha podido cargar una foto');
    knobs.imagesDown = false;
    await C.click('#otherPhoto');
    chk(await waitSrc(C, GOOD), 'al volver la conexión, «Otra foto» funciona otra vez');

    // 13) Openverse limitado y fotos que no cargan: una sola búsqueda por fuente, no una por foto rota
    knobs.openverse429 = true; knobs.imagesDown = true;
    const ov0 = knobs.ovCalls, wm0 = knobs.wmCalls;
    await C.click('#otherTopic');
    await waitFail(C);
    chk(knobs.ovCalls - ov0 === 1 && knobs.wmCalls - wm0 === 1,
      `Openverse limitado y fotos rotas: una búsqueda por fuente (Openverse ${knobs.ovCalls - ov0}, Wikimedia ${knobs.wmCalls - wm0})`);
    knobs.openverse429 = false; knobs.imagesDown = false;

    chk(!errors.length, 'sin errores de JavaScript ' + errors.join(' | '));
    const expected = [/fonts\.googleapis/, /400.*\/me\/unsplash/, /503.*\/photos/, /429.*api\.openverse/, /ERR_FAILED.*(ov\.example|upload\.wikimedia|images\.unsplash)/];
    const unexpected = loadFails.filter((m) => !expected.some((re) => re.test(m)));
    chk(!unexpected.length, 'solo fallan las cargas que la prueba provoca a propósito ' + unexpected.join(' | '));
  } finally {
    await browser?.close();
    srv?.close();
    await pool.end();
    for (const [ok, msg] of results) await t.test(msg, () => assert.ok(ok, msg));
  }
});
