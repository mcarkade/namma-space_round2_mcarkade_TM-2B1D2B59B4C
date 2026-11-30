export const CATEGORIES = ['room', 'zone', 'item', 'facility'];

function validPoi(value) {
  const p = value?.position;
  const placed = Array.isArray(p) && p.length === 3 && p.every(Number.isFinite) &&
    Number.isInteger(value.floor) && value.floor >= 0;
  return typeof value?.id === 'string' && value.id.length > 0 &&
    typeof value.name === 'string' && value.name.trim().length > 0 &&
    CATEGORIES.includes(value.category) && Array.isArray(value.aliases) &&
    value.aliases.every((alias) => typeof alias === 'string') &&
    (placed || (p === null && value.floor === null));
}

export class PoiStore {
  constructor(sceneId, shipped, storage = () => globalThis.localStorage) {
    this.sceneId = sceneId;
    this.key = `namma-space:pois:${sceneId}`;
    this.shipped = new Map(shipped.filter(validPoi).map((p) => [p.id, p]));
    this.edits = new Map();
    this.storage = storage;
    try {
      const edits = JSON.parse(this.storage()?.getItem(this.key) ?? '[]');
      for (const [id, value] of edits) {
        if (typeof id === 'string' && (value === null || (validPoi(value) && value.id === id))) {
          this.edits.set(id, value);
        }
      }
    } catch {
      // Local editing is still available for this visit.
    }
  }

  /** A place others can open by link: it is in the published pois.json, not only in this browser. */
  isPublished(id) {
    return this.shipped.has(id) && this.edits.get(id) !== null;
  }

  list() {
    return [...new Map([...this.shipped, ...this.edits]).values()].filter(Boolean);
  }

  save() {
    try {
      this.storage()?.setItem(this.key, JSON.stringify([...this.edits]));
    } catch {
      // Keep the in-memory edits so they can still be exported.
    }
  }

  put(poi) {
    this.putAll([poi]);
  }

  putAll(pois) {
    if (!pois.every(validPoi)) throw new Error('Enter a name and a valid category.');
    for (const poi of pois) this.edits.set(poi.id, poi);
    this.save();
  }

  remove(id) {
    if (this.shipped.has(id)) this.edits.set(id, null);
    else this.edits.delete(id);
    this.save();
  }

  export() {
    return JSON.stringify(this.list(), null, 2) + '\n';
  }

  import(json) {
    const list = JSON.parse(json);
    if (!Array.isArray(list) || !list.every(validPoi) || new Set(list.map((p) => p.id)).size !== list.length) {
      throw new Error('Choose a pois.json file with valid POIs and unique IDs.');
    }
    const edits = new Map(list.map((poi) => [poi.id, poi]));
    for (const id of this.shipped.keys()) if (!edits.has(id)) edits.set(id, null);
    this.edits = edits;
    this.save();
  }
}

function normalize(value) {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();
}

// Optimal string alignment (adjacent transpositions count as one edit).
function editDistance(a, b) {
  let older, prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] !== b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j], older[j - 2] + 1);
      }
    }
    older = prev;
    prev = row;
  }
  return prev[b.length];
}

const words = (s) => s.match(/[\p{L}\p{N}]+/gu) ?? [];

function wordScore(query, word) {
  if (word === query) return 0;
  if (word.startsWith(query)) return 1;
  if (word.includes(query)) return 2;
  const tolerance = query.length >= 6 ? 2 : query.length >= 3 ? 1 : 0;
  if (!tolerance || Math.abs(word.length - query.length) > tolerance) return Infinity;
  const distance = editDistance(query, word);
  return distance <= tolerance ? 2 + distance : Infinity;
}

export function searchPois(list, query, floors, from) {
  const q = normalize(query);
  const tokens = words(q);
  const matches = [];
  for (const poi of list) {
    if (!poi.position) continue;
    const floor = floors[poi.floor]?.name ?? `Floor ${poi.floor + 1}`;
    const fields = [poi.name, ...poi.aliases, poi.category, floor].map(normalize);
    let score = Infinity;
    if (!q) score = 0;
    else if (fields[0] === q) score = 0;
    else if (fields.includes(q)) score = 1;
    else if (fields.some((f) => f.startsWith(q))) score = 2;
    else if (fields.some((f) => f.includes(q))) score = 3;
    else if (tokens.length) {
      const candidates = fields.flatMap(words);
      score = 4 + tokens.reduce((sum, token) => sum + Math.min(...candidates.map((w) => wordScore(token, w))), 0);
    }
    if (!Number.isFinite(score)) continue;
    const [x, y, z] = poi.position;
    matches.push({ poi, floor, score, distance: Math.hypot(x - from.x, y - from.y, z - from.z) });
  }
  return matches.sort((a, b) => a.score - b.score || a.distance - b.distance || a.poi.name.localeCompare(b.poi.name));
}
