import { searchPois } from './pois.js';
import { $ } from './ui.js';

export function metres(distance) {
  return distance < 10 ? `${distance.toFixed(1)} m` : `${Math.round(distance)} m`;
}

/** The viewer URL for a scene opened with directions to one place; other query parameters are dropped. */
export function placeLink(href, sceneId, poiId) {
  const url = new URL(href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('scene', sceneId);
  url.searchParams.set('poi', poiId);
  return url.toString();
}

const newId = () => globalThis.crypto?.randomUUID?.() ?? `poi-${Date.now()}-${Math.random().toString(36).slice(2)}`;

export class NavigationUi {
  constructor(wayfinding, { suspend, resume, dismiss }) {
    this.wayfinding = wayfinding;
    this.store = wayfinding.store;
    this.suspend = suspend;
    this.resume = resume;
    this.dismiss = dismiss;
    this.dialog = $('place-dialog');
    this.query = $('place-query');
    this.resultsEl = $('place-results');
    this.select = $('poi-select');

    this.dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      this.close();
    });
    $('place-close').addEventListener('click', () => this.close());
    for (const id of ['open-search', 'pause-search']) $(id).addEventListener('click', () => this.openSearch());
    for (const id of ['open-editor', 'pause-editor']) $(id).addEventListener('click', () => this.openEditor());
    for (const [id, jump] of [['search-route', false], ['search-jump', true], ['poi-route', false], ['poi-jump', true]]) {
      $(id).addEventListener('click', () => this.go(this.mode === 'info' ? this.poi : this.results[this.selected]?.poi, jump));
    }
    $('poi-link').addEventListener('click', () => this.copyLink(this.poi));
    this.query.addEventListener('input', () => this.renderSearch());
    this.query.addEventListener('keydown', (e) => {
      if (e.isComposing || !this.results.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = this.selected + (e.key === 'ArrowDown' ? 1 : -1);
        this.selectResult(Math.max(0, Math.min(this.results.length - 1, next)), true);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        this.go(this.results[this.selected].poi, false);
      }
    });

    $('poi-new').addEventListener('click', () => this.editPoi({
      id: newId(), name: '', category: 'room', aliases: [], ...this.wayfinding.atFeet(),
    }, true));
    this.select.addEventListener('change', () => this.editPoi(this.store.list().find((p) => p.id === this.select.value)));
    $('poi-move').addEventListener('click', () => this.place(this.wayfinding.atFeet()));
    $('poi-aim-move').addEventListener('click', () => this.place(this.aim));
    $('poi-form').addEventListener('submit', (e) => {
      e.preventDefault();
      this.savePoi();
    });
    $('poi-delete').addEventListener('click', () => {
      if (!this.draft) return;
      this.store.remove(this.draft.id);
      this.refreshEditor();
      this.status('POI deleted.');
    });
    $('poi-add-names').addEventListener('click', () => this.pasteNames());
    $('poi-import').addEventListener('click', () => $('poi-file').click());
    $('poi-file').addEventListener('change', async (e) => {
      const [file] = e.target.files;
      e.target.value = '';
      if (!file) return;
      try {
        this.store.import(await file.text());
        this.refreshEditor();
        this.status('Imported places.');
      } catch {
        this.status('Could not import this file. Choose a valid pois.json with unique IDs.');
      }
    });
    $('poi-export').addEventListener('click', () => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([this.store.export()], { type: 'application/json' }));
      link.download = 'pois.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    });
  }

  get open() { return this.dialog.open; }

  show(mode, title) {
    this.mode = mode;
    $('place-title').textContent = title;
    for (const panel of ['search', 'info', 'edit']) $(`place-${panel}`).hidden = panel !== mode;
    this.status('');
    if (!this.open) {
      // Make the dialog active before exiting pointer lock.
      this.dialog.showModal();
      this.suspend();
    }
  }

  close(play = false) {
    if (!this.open) return;
    this.dialog.close();
    if (play) this.resume();
    else this.dismiss();
  }

  status(message) {
    $('place-status').textContent = message;
    $('place-status').hidden = !message;
  }

  openSearch() {
    this.show('search', 'Search places');
    this.query.value = '';
    this.renderSearch();
    this.query.focus();
  }

  openInfo(poi) {
    this.poi = poi;
    const player = this.wayfinding.player.pos;
    const [x, y, z] = poi.position;
    const distance = metres(Math.hypot(x - player.x, y - player.y, z - player.z));
    const floor = this.wayfinding.floorName(poi.floor);
    this.show('info', poi.name);
    $('place-meta').textContent = `${poi.category} · ${floor} · ${distance}`;
    const shareable = this.store.isPublished(poi.id);
    $('poi-link').disabled = !shareable;
    $('poi-link').title = shareable ? '' : 'Only published places can be shared. Export and publish pois.json first.';
    $('poi-route').focus();
  }

  /** Copy a link that opens this scene with directions to the place. */
  async copyLink(poi) {
    if (!poi) return;
    const url = placeLink(location.href, this.store.sceneId, poi.id);
    try {
      await navigator.clipboard.writeText(url);
      this.status('Link copied. It opens this place with directions from the entrance.');
    } catch {
      this.status(`Copy this link: ${url}`);
    }
  }

  renderSearch() {
    const { placed, floors, player } = this.wayfinding;
    this.results = searchPois(placed, this.query.value, floors, player.pos);
    this.resultsEl.replaceChildren(...this.results.map(({ poi, floor, distance }, i) => {
      const option = document.createElement('div');
      option.id = `place-result-${i}`;
      option.setAttribute('role', 'option');
      const name = document.createElement('strong');
      name.textContent = poi.name;
      const meta = document.createElement('small');
      meta.textContent = `${poi.category} · ${floor} · ${metres(distance)}`;
      option.append(name, meta);
      option.addEventListener('click', () => {
        this.selectResult(i);
        this.query.focus();
      });
      return option;
    }));
    $('place-empty').hidden = this.results.length > 0;
    $('search-route').disabled = $('search-jump').disabled = this.results.length === 0;
    this.selectResult(this.results.length ? 0 : -1);
    this.resultsEl.scrollTop = 0;
  }

  selectResult(index, scroll = false) {
    this.selected = index;
    for (const [i, row] of [...this.resultsEl.children].entries()) {
      row.setAttribute('aria-selected', String(i === index));
    }
    const row = this.resultsEl.children[index];
    if (row) this.query.setAttribute('aria-activedescendant', row.id);
    else this.query.removeAttribute('aria-activedescendant');
    if (scroll) row?.scrollIntoView({ block: 'nearest' });
  }

  go(poi, jump) {
    if (!poi) return;
    if (jump && !this.wayfinding.jump(poi)) {
      this.status('There is nowhere to stand near this place on its floor.');
      return;
    }
    this.close(true);
    if (!jump) this.wayfinding.directions(poi);
  }

  openEditor() {
    this.aim = this.wayfinding.crosshairFloor();
    $('poi-aim-move').disabled = !this.aim;
    $('poi-aim-move').title = this.aim ? '' : 'Look down at a nearby floor before opening Edit places';
    this.show('edit', 'Edit places');
    this.refreshEditor();
    $('poi-new').focus();
  }

  refreshEditor(id) {
    this.wayfinding.refreshPois();
    const items = this.store.list().sort((a, b) =>
      Number(Boolean(a.position)) - Number(Boolean(b.position)) || a.name.localeCompare(b.name));
    const options = items.map((p) => new Option(
      `${p.name} (${p.position ? this.wayfinding.floorName(p.floor) : 'Unplaced'})`, p.id));
    this.select.replaceChildren(new Option('Select a place', ''), ...options);
    this.editPoi(items.find((p) => p.id === id));
  }

  editPoi(poi, isNew = false) {
    this.status('');
    this.draft = poi ? { ...poi } : null;
    this.select.value = isNew ? '' : poi?.id ?? '';
    $('poi-form').hidden = !poi;
    $('poi-delete').hidden = isNew;
    if (!poi) return;
    $('poi-name').value = poi.name;
    $('poi-name').setCustomValidity('');
    $('poi-category').value = poi.category;
    $('poi-aliases').value = poi.aliases.join(', ');
    this.updateLocation();
    if (isNew) $('poi-name').focus();
  }

  place(at) {
    if (!at || !this.draft) return;
    Object.assign(this.draft, at);
    this.updateLocation();
    this.status('Save to keep this location.');
  }

  updateLocation() {
    const { position, floor } = this.draft;
    $('poi-location').textContent = position
      ? `${this.wayfinding.floorName(floor)} · ${position[0].toFixed(2)}, ${position[2].toFixed(2)} m`
      : 'Unplaced';
  }

  savePoi() {
    const name = $('poi-name').value.trim();
    if (!name) {
      this.status('Enter a place name.');
      $('poi-name').focus();
      return;
    }
    this.store.put({
      ...this.draft,
      name,
      category: $('poi-category').value,
      aliases: $('poi-aliases').value.split(',').map((a) => a.trim()).filter(Boolean),
    });
    this.refreshEditor(this.draft.id);
    this.status('POI saved.');
  }

  pasteNames() {
    const input = $('poi-names');
    const names = input.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!names.length) return;
    const pois = names.map((name) => ({ id: newId(), name, category: 'room', aliases: [], position: null, floor: null }));
    this.store.putAll(pois);
    input.value = '';
    this.refreshEditor(pois[0].id);
    this.status(`Added ${names.length} unplaced ${names.length === 1 ? 'name' : 'names'}.`);
  }
}
