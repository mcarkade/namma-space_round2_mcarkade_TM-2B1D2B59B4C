import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PoiStore, searchPois } from '../src/pois.js';

const shipped = JSON.parse(readFileSync(new URL('../public/scenes/test-house/pois.json', import.meta.url)));
const floors = [{ name: 'Ground floor' }, { name: 'First floor' }];
const from = { x: 2.5, y: 0, z: 2 };
const copy = (p, fields) => ({ ...p, ...fields });
const draft = { id: 'draft', name: 'Draft', category: 'room', aliases: [], position: null, floor: null };

test('search ranks exact names and matches aliases, case, and a typo for every sample POI', () => {
  for (const poi of shipped) {
    assert.equal(searchPois(shipped, poi.name.toUpperCase(), floors, from)[0].poi.id, poi.id);
    assert.equal(searchPois(shipped, poi.aliases[0], floors, from)[0].poi.id, poi.id);
    assert.ok(searchPois(shipped, 'X' + poi.name.slice(1), floors, from).some((r) => r.poi.id === poi.id));
  }
  assert.equal(searchPois(shipped, 'raeding room', floors, from)[0].poi.id, 'reading-room');
  assert.equal(searchPois(shipped, 'redign room', floors, from)[0].poi.id, 'reading-room');
  assert.equal(searchPois(shipped, 'facility', floors, from)[0].poi.category, 'facility');
  assert.equal(searchPois(shipped, 'first floor', floors, from)[0].poi.floor, 1);
});

test('duplicate names appear on both floors with their floor labels', () => {
  const name = 'Help desk';
  const list = [copy(shipped[0], { name }), copy(shipped.at(-1), { name })];
  assert.deepEqual(searchPois(list, name, floors, from).map((r) => r.floor), ['Ground floor', 'First floor']);
  assert.equal(searchPois(list, 'Help desk first', floors, from)[0].poi.floor, 1);
});

test('local POI edits, drafts and deletions persist by scene without replacing new shipped POIs', () => {
  const data = new Map();
  const storage = () => ({ getItem: (k) => data.get(k), setItem: (k, v) => data.set(k, v) });
  const initial = new PoiStore('house', shipped, storage);
  const moved = copy(shipped[0], { name: 'New name', position: [1, 0, 3] });
  initial.put(moved);
  initial.put(draft);
  initial.remove(shipped[1].id);
  const added = copy(shipped[0], { id: 'new' });
  const restored = new PoiStore('house', [...shipped, added], storage).list();
  assert.deepEqual(restored.find((p) => p.id === moved.id), moved);
  assert.deepEqual(restored.find((p) => p.id === draft.id), draft);
  assert.deepEqual(restored.find((p) => p.id === added.id), added);
  assert.ok(!restored.some((p) => p.id === shipped[1].id));
  assert.deepEqual(new PoiStore('other', shipped, storage).list(), shipped);
});

test('export/import round-trips removals, Unicode, and unplaced names', () => {
  const src = new PoiStore('house', shipped, () => null);
  src.remove(shipped[0].id);
  src.put(copy(draft, { name: 'ಕನ್ನಡ' }));
  const dst = new PoiStore('copy', shipped, () => null);
  dst.import(src.export());
  assert.deepEqual(dst.list(), src.list());
  assert.throws(() => dst.import('[{}]'));
  assert.deepEqual(dst.list(), src.list());
});

test('blocked storage getter, reads and writes leave working in-memory edits', () => {
  const deny = () => { throw new Error('denied'); };
  for (const storage of [deny, () => ({ getItem: deny, setItem: deny })]) {
    const store = new PoiStore('house', shipped, storage);
    store.put(draft);
    assert.ok(store.list().some((p) => p.id === draft.id));
    store.remove(draft.id);
    assert.ok(!store.list().some((p) => p.id === draft.id));
    store.import(JSON.stringify([draft]));
    assert.deepEqual(store.list(), [draft]);
  }
});
