'use strict';
// Prueba las funciones de la web que eligen la foto de referencia.
// Se extraen tal cual del bloque /* fotos:inicio */ … /* fotos:fin */ de public/index.html.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

function loadPhotoLogic() {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const m = /\/\* fotos:inicio \*\/([\s\S]*?)\/\* fotos:fin \*\//.exec(html);
  assert.ok(m, 'falta el bloque /* fotos:inicio */ … /* fotos:fin */ en index.html');
  return new Function(m[1] + '\nreturn { words, relevance, usable, rankPhotos, choosePhoto };')();
}

const ov = (title, extra = {}) => ({ id: 'ov' + title, title, text: '', from: 'Openverse', w: 2000, h: 1500, ...extra });
const un = (id, extra = {}) => ({ id, title: 'a photo', from: 'Unsplash', w: 4000, h: 3000, ...extra });

test('words: palabras útiles de la búsqueda', () => {
  const { words } = loadPhotoLogic();
  assert.deepStrictEqual(words('coffee cup'), ['coffee', 'cup']);
  assert.deepStrictEqual(words('Person from Behind'), ['person', 'behind']);
});

test('relevance: cuántas palabras del tema aparecen', () => {
  const { words, relevance } = loadPhotoLogic();
  const q = words('coffee cup');
  assert.strictEqual(relevance('A cup of coffee on a wooden table', q), 1);
  assert.strictEqual(relevance('Coffee beans', q), 0.5);
  assert.strictEqual(relevance('Misty mountains', q), 0);
  assert.strictEqual(relevance('Two CUPS', ['cup']), 1, 'plural y mayúsculas');
  assert.strictEqual(relevance('Café con leche', ['cafe']), 1, 'acentos');
  assert.strictEqual(relevance('Catedral, category list', ['cat']), 0, 'palabra entera, no prefijo');
  assert.strictEqual(relevance('Autumn leaves', words('autumn leaf')), 1, 'plural irregular');
  assert.strictEqual(relevance('Portrait of two women', words('woman portrait')), 1, 'plural irregular');
  assert.strictEqual(relevance('Two glasses', words('glass')), 1, 'plural de palabras en -ss');
  assert.strictEqual(relevance('Cactuses in the sun', words('cactus')), 1, 'plural de palabras en -us');
});

test('usable: descarta lo que no sirve como referencia', () => {
  const { words, usable } = loadPhotoLogic();
  const q = words('teapot');
  assert.strictEqual(usable(ov('Blue teapot'), q), true);
  assert.strictEqual(usable(ov('Map of the tea routes'), q), false, 'mapas');
  assert.strictEqual(usable(ov('Painting of a teapot'), q), false, 'cuadros');
  assert.strictEqual(usable(ov('Teapot', { text: 'scanned page from a catalog' }), q), false, 'escaneos (también en etiquetas)');
  assert.strictEqual(usable(ov('Old map'), words('old map')), true, 'si el tema lo pide, se permite');
  assert.strictEqual(usable(ov('Teapot', { w: 300, h: 200 }), q), false, 'demasiado pequeña');
  assert.strictEqual(usable(ov('Teapot', { w: 6000, h: 1000 }), q), false, 'panorámica extrema');
  assert.strictEqual(usable(ov('Teapot', { w: undefined, h: undefined }), q), true, 'tamaño desconocido');
  assert.strictEqual(usable(ov('Planes at the airport'), words('airport')), true, '«planes» no es un plano');
  assert.strictEqual(usable(ov('Coat of arms of Spain'), words('coat of arms')), true, 'excepción con palabras vacías');
  assert.strictEqual(usable(un('u1', { title: 'a painting on a wall' }), words('wall')), true, 'a Unsplash no se le aplican las palabras vetadas');
  assert.strictEqual(usable(un('u2', { w: 300, h: 200 }), words('wall')), false, 'pero sí el tamaño mínimo');
});

test('rankPhotos: Unsplash primero y de las fuentes abiertas solo lo que nombra el tema', () => {
  const { rankPhotos } = loadPhotoLogic();
  const list = [
    ov('Misty mountains'),
    ov('Teapot on a table'),
    { id: 'wm1', title: 'Blue', text: 'Category: Teapots', from: 'Wikimedia Commons', w: 3000, h: 2000 },
    un('un1'),
    ov('Painting of a teapot'),
  ];
  assert.deepStrictEqual(rankPhotos(list, 'teapot').map((f) => f.id), ['un1', 'ovTeapot on a table', 'wm1']);
});

test('rankPhotos: solo recurre a coincidencias parciales si hay pocas completas', () => {
  const { rankPhotos } = loadPhotoLogic();
  const few = [ov('Coffee beans'), ov('Misty hill'), ov('Coffee cup')];
  assert.deepStrictEqual(rankPhotos(few, 'coffee cup').map((f) => f.title), ['Coffee cup', 'Coffee beans']);
  const many = [ov('Coffee beans'), ov('Coffee cup'), ov('Cup of coffee'), ov('White coffee cup')];
  assert.deepStrictEqual(rankPhotos(many, 'coffee cup').map((f) => f.title), ['Coffee cup', 'Cup of coffee', 'White coffee cup']);
});

test('choosePhoto: elige entre las mejores que aún no se han visto', () => {
  const { choosePhoto } = loadPhotoLogic();
  const ranked = Array.from({ length: 10 }, (_, i) => ({ id: 'p' + i }));
  const seen = ranked.slice(0, 9).map((f) => f.id);
  assert.strictEqual(choosePhoto(ranked, seen).id, 'p9');
  for (let i = 0; i < 50; i++) {
    const f = choosePhoto(ranked, ranked.map((x) => x.id));
    assert.ok(ranked.slice(0, 8).includes(f), 'si ya se vieron todas, repite entre las 8 primeras');
  }
  assert.strictEqual(choosePhoto([], []), undefined);
  for (let i = 0; i < 30; i++) {
    assert.strictEqual(choosePhoto([{ id: 'a' }, { id: 'b' }], ['a', 'b'], 'a').id, 'b', '«Otra foto» no repite la que está en pantalla');
  }
  assert.strictEqual(choosePhoto([{ id: 'a' }], ['a'], 'a').id, 'a', 'salvo que sea la única');
});
