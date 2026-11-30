import * as THREE from 'three';
import * as Spark from '@sparkjsdev/spark';
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark';
import { Player } from './player.js';
import { Input } from './input.js';
import { Minimap } from './minimap.js';
import { FrameStats } from './stats.js';
import { PRESETS, ORDER, detectPreset, describeGpu, pixelRatio } from './quality.js';
import { loadSettings, saveSettings } from './settings.js';
import { ViewerError, resolveSceneId, loadSceneList, loadManifest, loadNav, fetchBytes } from './scene.js';
import { $, showScreen, setLoading, showError, toast, flashFloor, mb } from './ui.js';
import { PoiStore } from './pois.js';
import { NavigationUi } from './navigation-ui.js';
import { Wayfinding } from './wayfinding.js';

const params = new URLSearchParams(location.search);
const DEBUG = params.get('debug') === '1';
const EDIT = params.get('edit') === '1'; // place editing is for authors; visitors never see it
document.body.classList.toggle('can-edit', EDIT);
const NO_LOCK = params.get('lock') === '0'; // test hook: look by dragging, never capture the mouse
const TOUR = params.get('tour') === '1'; // hands-free walk along the filmed path (for recording the demo)
const TOUR_SPEED = 0.8; // m/s
const IS_TOUCH = matchMedia('(pointer: coarse)').matches && 'ontouchstart' in window;
const BASE_LOOK = 0.0022; // rad per mouse pixel at sensitivity 1
const FOV = 70;

/** 'loading' | 'menu' (loaded, waiting for click) | 'playing' | 'paused' | 'map' | 'error' */
let state = 'loading';
let renderer, camera, scene, spark, mesh, player, input, minimap, manifest, nav;
let meshes = []; // one per storey when the manifest has storeySplats; `mesh` is the visible one
let wayfinding, navigationUi;
let navigationUnlockPending = false;
const stats = new FrameStats();
const settings = loadSettings();
let quality = 'medium';
let qualityMode = settings.quality ?? 'auto'; // 'auto' steps down on slow frames; a named preset stays put
let sensitivity = settings.sensitivity ?? 1;
let lockEverWorked = false;
let mapLevel = 0;
let lastLevel = null;
let framesRendered = 0;
let tour = null;
let tourAt = 0; // index into tour.points, fractional
let walkway = []; // tour.json points [x, eyeY, z, yaw, pitch] along the filmed path
let stuckFor = 0; // seconds of movement input without movement
let linkedPlace = null; // ?poi=<id>: directions to it start when the visitor enters

boot().catch(fatal);
window.addEventListener('unhandledrejection', (e) => state === 'loading' && fatal(e.reason));
window.addEventListener('error', (e) => state === 'loading' && fatal(e.error ?? new Error(e.message)));
$('error-reload').addEventListener('click', () => location.reload());

function fatal(err) {
  console.error('[viewer]', err);
  state = 'error';
  renderer?.setAnimationLoop(null);
  if (navigationUi?.open) navigationUi.dialog.close();
  if (err instanceof ViewerError) showError(err.title, err.message);
  else showError('Something went wrong', 'The viewer hit an unexpected problem. Reloading usually fixes it.');
}

/* ------------------------------------------------------------------ boot */

async function boot() {
  setLoading({ text: 'Starting…', fraction: null, ready: false });
  createRenderer();

  const id = await resolveSceneId(params);
  manifest = await loadManifest(id);
  loadSceneList().then((list) => showSceneList(list, id));
  const poisRequest = fetch(`${manifest.base}/pois.json`)
    .then((r) => r.ok ? r.json() : [])
    .then((data) => Array.isArray(data) ? data : [])
    .catch(() => []);
  setLoading({ name: manifest.name, text: 'Downloading…', fraction: 0 });

  const progress = manifest.splats.map(() => [0, 0]);
  const [loadedNav, ...bytes] = await Promise.all([loadNav(manifest), ...manifest.splats.map((s, i) =>
    fetchBytes(s.url, `The scene file (${s.name})`, (loaded, total) => {
      progress[i] = [loaded, total];
      const sum = progress.reduce((a, [l]) => a + l, 0);
      const all = progress.every(([, t]) => t) ? progress.reduce((a, [, t]) => a + t, 0) : 0;
      setLoading({
        text: all ? `${mb(sum)} of ${mb(all)} MB` : `${mb(sum)} MB`,
        fraction: all ? Math.min(sum / all, 1) : null,
      });
    }))]);
  nav = loadedNav;
  // The filmed path: the walkway line on the floor, where a boxed-in walker is put back, and the hands-free tour.
  const walked = await fetch(`${manifest.base}/tour.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  walkway = Array.isArray(walked?.points) ? walked.points : [];
  if (TOUR && walkway.length > 1) tour = walked;

  setLoading({ text: 'Preparing scene…', fraction: null });
  buildScene(bytes);
  player = new Player({ nav, eyeHeight: manifest.eyeHeight, spawn: manifest.spawn });
  input = new Input({
    isActive: () => state === 'playing' && !navigationUi?.open,
    onLook: (dx, dy) => player.look(dx, dy, BASE_LOOK * sensitivity),
  });
  minimap = new Minimap(nav, manifest.floors, { small: $('mini-canvas'), big: $('map-canvas') });
  if (!tour) {
    wayfinding = new Wayfinding({
      player, minimap, camera, scene, store: new PoiStore(id, await poisRequest),
      walkway, notices: manifest.notices,
      redrawMap: () => state === 'map' && minimap.drawBig(player, mapLevel),
      onPin: (poi) => state === 'playing' && navigationUi.openInfo(poi),
    });
    navigationUi = new NavigationUi(wayfinding, {
      suspend: () => {
        input.reset();
        player.stop();
        $('touch').hidden = true;
        if (document.pointerLockElement) {
          navigationUnlockPending = true;
          document.exitPointerLock();
        }
      },
      resume: enterPlay,
      dismiss: () => state === 'playing' && enterPlay(),
    });
  } else {
    $('wayfinding-hint').hidden = $('wayfinding-hint-e').hidden = $('wayfinding-start-hint').hidden = true;
  }
  buildMapTabs();
  setupUi();
  applyQuality(qualityMode === 'auto' ? detectPreset(renderer.getContext()) : qualityMode);

  player.applyTo(camera);
  startLoop();
  await Promise.all(meshes.map((m) => m.initialized)); // throws on a corrupt or unsupported splat file
  await waitFrames(10); // let shaders compile and the first sort land before the click
  // Storey meshes: wait (up to 10 s) until each has its splats, so a swap on the stairs never shows an empty scene.
  for (let i = 0; i < 600 && meshes.some((m) => !m.numSplats); i++) await waitFrames(1);
  state = 'menu';
  const wanted = params.get('poi');
  linkedPlace = wanted ? wayfinding?.placed.find((p) => p.id === wanted) ?? null : null;
  const ready = !wanted ? 'Ready to explore'
    : linkedPlace ? `Ready. Directions to ${linkedPlace.name} start when you enter.`
      : 'Ready to explore. The linked place is not in this scene.';
  setLoading({ text: ready, fraction: 1, ready: true });
  if (DEBUG) exposeDebug();
}

/** Links to the other published scenes on the start and pause screens; hidden with only one. */
function showSceneList(list, current) {
  if (list.length < 2) return;
  for (const nav of [$('scene-list'), $('pause-scene-list')]) {
    const label = document.createElement('span');
    label.className = 'muted';
    label.textContent = 'Places';
    nav.replaceChildren(label, ...list.map(({ id, name }) => {
      const link = document.createElement('a');
      link.href = `?scene=${encodeURIComponent(id)}`;
      link.textContent = name;
      if (id === current) link.setAttribute('aria-current', 'page');
      return link;
    }));
    nav.hidden = false;
  }
}

function createRenderer() {
  if (!window.WebGL2RenderingContext) throw new ViewerError('WebGL 2 required', 'This browser does not support WebGL 2. Try the latest Chrome, Edge, Firefox or Safari.');
  try {
    renderer = new THREE.WebGLRenderer({ canvas: $('view'), antialias: false, alpha: false, powerPreference: params.get('power') === 'low' ? 'low-power' : 'high-performance' });
  } catch {
    throw new ViewerError('WebGL 2 unavailable', 'Your browser could not start 3D graphics. Check that hardware acceleration is enabled, then reload.');
  }
  renderer.setClearColor(0x0b0d11, 1);
  renderer.domElement.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    fatal(new ViewerError('Graphics reset', 'The browser reset the graphics card. Reload the page to continue.'));
  });
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(FOV, innerWidth / innerHeight, 0.05, 500);
  spark = new SparkRenderer({ renderer }); // antialias stays off: it only costs fill rate for splats
  scene.add(spark);
  window.addEventListener('resize', onResize);
}

function buildScene(bytesList) {
  const q = manifest.splatQuaternion;
  const lodParam = params.get('lod');
  const useLod = lodParam === null ? true : lodParam !== '0';
  meshes = bytesList.map((bytes, i) => {
    let m;
    try {
      m = new SplatMesh({
        fileBytes: bytes,
        fileName: manifest.splats[i].name,
        lod: useLod,
        lodAbove: 1_000_000, // small scenes render faster without the LoD tree
      });
    } catch {
      throw new ViewerError('Could not read the scene', `${manifest.splats[i].name} is not a supported splat file.`);
    }
    m.quaternion.set(q[0], q[1], q[2], q[3]);
    scene.add(m); // all visible while loading: Spark prepares a mesh only once it is shown
    return m;
  });
  mesh = meshes[0];
}

/** With one splat per storey, show only the walker's storey. */
function showStorey() {
  if (meshes.length < 2 || state === 'loading') return;
  const li = minimap.playerLevel(player.pos.y);
  mesh = meshes[li];
  for (const m of meshes) m.visible = m === mesh;
}

/* ------------------------------------------------------------------ quality */

function applyQuality(name) {
  quality = name;
  const p = PRESETS[name];
  renderer.setPixelRatio(pixelRatio(name));
  renderer.setSize(innerWidth, innerHeight, false);
  spark.maxStdDev = p.maxStdDev;
  spark.lodSplatScale = p.lodScale;
  spark.lodRenderScale = p.lodRender;
  stats.reset();
}

function onResize() {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(pixelRatio(quality));
  renderer.setSize(innerWidth, innerHeight, false);
  if (state === 'map') minimap.drawBig(player, mapLevel);
}

// Auto mode: if the first seconds of play run slow, step the preset down once per window.
let slowSince = 0;
function autoAdapt(now) {
  if (state !== 'playing' || qualityMode !== 'auto') return (slowSince = 0);
  const s = stats.summary(60);
  if (s.frames < 60 || s.avg < 23) return (slowSince = 0);
  slowSince ||= now;
  if (now - slowSince < 3000) return;
  slowSince = 0;
  const i = ORDER.indexOf(quality);
  if (i > 0) {
    applyQuality(ORDER[i - 1]);
  }
}

/* ------------------------------------------------------------------ loop */

let last = 0;
function startLoop() {
  last = performance.now();
  renderer.setAnimationLoop(frame);
  document.addEventListener('visibilitychange', () => {
    if (state === 'error') return;
    if (document.hidden) renderer.setAnimationLoop(null);
    else {
      last = performance.now();
      stats.reset();
      renderer.setAnimationLoop(frame);
    }
  });
}

let debugAt = 0;
function frame(now) {
  const t0 = performance.now();
  const dt = (now - last) / 1000;
  last = now;
  if (state === 'playing' && tour) {
    tourStep(dt);
    updateHud();
  } else if (state === 'playing' && !navigationUi?.open) {
    const before = player.pos, axes = input.axes();
    player.update(dt, axes);
    freeIfBoxedIn(dt, axes, before);
    updateHud();
    wayfinding?.updateRoute(now);
  }
  player.applyTo(camera);
  if (wayfinding) {
    const active = state === 'playing' && !navigationUi.open;
    wayfinding.setViewActive(active);
    wayfinding.updateView(minimap.playerLevel(player.pos.y), Boolean(document.pointerLockElement));
  }
  showStorey();
  renderer.render(scene, camera);
  framesRendered++;
  // intervals over 250 ms are tab switches / stalls, not rendering cost
  if (dt < 0.25) stats.push(dt * 1000, performance.now() - t0);
  autoAdapt(now);
  if (DEBUG && now - debugAt > 250) {
    debugAt = now;
    updateDebug();
  }
}

/** Move along the tour at walking pace, interpolating position and view between path points. */
function tourStep(dt) {
  if (!(dt > 0)) return; // the first frame after a click can carry a negative interval
  const pts = tour.points;
  tourAt = Math.min(tourAt + (TOUR_SPEED * Math.min(dt, 0.1)) / tour.step, pts.length - 1);
  const i = Math.min(Math.floor(tourAt), pts.length - 2);
  const f = tourAt - i;
  const [x, , z, yaw, pitch] = pts[i].map((v, k) => v + (pts[i + 1][k] - v) * f);
  const dx = x - player.pos.x, dz = z - player.pos.z;
  const step = Math.min(1, TOUR_SPEED * Math.min(dt, 0.1) / Math.max(Math.hypot(dx, dz), 1e-6));
  const p = nav.move(player.pos.x, player.pos.y, player.pos.z, dx * step, dz * step);
  player.pos = { x: p.x, y: p.y, z: p.z };
  player.eyeY = p.y + player.eyeHeight;
  player.yaw = yaw;
  player.pitch = pitch;
}

/**
 * A walker who keeps trying to move but cannot go anywhere (a map jump onto a small patch of floor,
 * a gap between furniture) is put back on the nearest point of the filmed path on the same floor.
 * Pressing into one wall does not count: some direction must still be open for that.
 */
function freeIfBoxedIn(dt, axes, before) {
  const trying = Math.abs(axes.fwd) + Math.abs(axes.right) > 0.1;
  const moved = Math.hypot(player.pos.x - before.x, player.pos.z - before.z);
  stuckFor = trying && moved < 0.003 ? stuckFor + dt : 0;
  if (stuckFor < 0.7) return;
  stuckFor = 0;
  const { x, y, z } = player.pos;
  for (let k = 0; k < 16; k++) {
    const m = nav.move(x, y, z, Math.cos(k * Math.PI / 8) * 0.15, Math.sin(k * Math.PI / 8) * 0.15);
    if (Math.hypot(m.x - x, m.z - z) > 0.08) return;
  }
  const floor = minimap.playerLevel(y);
  let best = null, bestD = Infinity;
  for (const [px, eyeY, pz] of walkway) {
    const footY = eyeY - player.eyeHeight;
    if (minimap.playerLevel(footY) !== floor) continue;
    const d = Math.hypot(px - x, pz - z);
    if (d > 0.3 && d < bestD) { bestD = d; best = [px, footY, pz]; }
  }
  const to = best ?? manifest.spawn.position;
  if (player.teleport(...to)) toast('Moved you back to open floor');
}

function waitFrames(n) {
  const target = framesRendered + n;
  return new Promise((resolve) => {
    const tick = () => (framesRendered >= target ? resolve() : setTimeout(tick, 16));
    tick();
  });
}

function updateHud() {
  if (!minimap) return;
  const li = minimap.drawSmall(player);
  if (li !== lastLevel) {
    const name = minimap.levels[li].name;
    $('mini-label').textContent = name;
    if (lastLevel !== null && minimap.levels.length > 1) flashFloor(name);
    lastLevel = li;
  }
}

function updateDebug() {
  const s = stats.summary(60);
  const p = player.pos;
  const surfaces = nav ? nav.surfacesAt(p.x, p.z) : [];
  const surf = nav ? surfaces.map((h) => (h === null ? '-' : h.toFixed(2))).join(' / ') : 'n/a';
  let layer = -1; // the layer whose surface is nearest the feet
  surfaces.forEach((h, i) => {
    if (h !== null && (layer < 0 || Math.abs(h - p.y) < Math.abs(surfaces[layer] - p.y))) layer = i;
  });
  $('debug').textContent =
    `${s.fps.toFixed(0)} fps  ${s.avg.toFixed(1)} ms (p95 ${s.p95.toFixed(1)}, max ${s.max.toFixed(1)})  cpu ${s.cpu.toFixed(1)} ms\n` +
    `pos ${p.x.toFixed(2)} ${p.y.toFixed(2)} ${p.z.toFixed(2)}  yaw ${((player.yaw * 180) / Math.PI).toFixed(0)}°\n` +
    `layer ${layer}  surfaces ${surf}\n` +
    `floor ${minimap ? minimap.levels[minimap.playerLevel(p.y)].name : '-'}  state ${state}${meshes.length > 1 ? `  storey splat ${meshes.indexOf(mesh) + 1}` : ''}\n` +
    `quality ${quality} (${qualityMode})  dpr ${renderer.getPixelRatio().toFixed(2)}  ${renderer.domElement.width}x${renderer.domElement.height}\n` +
    `splats ${(mesh?.packedSplats?.numSplats || mesh?.numSplats || 0).toLocaleString('en')}  active ${spark.activeSplats?.toLocaleString?.('en') ?? '?'}`;
}

/* ------------------------------------------------------------------ states */

async function requestLock() {
  const el = renderer.domElement;
  try {
    await el.requestPointerLock({ unadjustedMovement: true });
    return true;
  } catch {
    /* raw input unsupported or refused: try the plain request */
  }
  try {
    await el.requestPointerLock();
    return true;
  } catch {
    return false;
  }
}

async function enterPlay(allowDragFallback = false) {
  input.reset();
  player.stop();
  state = 'playing';
  showScreen(null);
  $('hud').hidden = false;
  $('touch').hidden = !IS_TOUCH;
  last = performance.now();
  if (linkedPlace) {
    wayfinding.directions(linkedPlace);
    linkedPlace = null;
  }
  if (IS_TOUCH) return;
  if (NO_LOCK) return void (input.dragLook = true);
  if (document.pointerLockElement === renderer.domElement) return;
  const ok = await requestLock();
  if (ok) {
    lockEverWorked = true;
    input.dragLook = false;
    return;
  }
  if (state !== 'playing' || document.pointerLockElement || navigationUi?.open) return;
  if (!lockEverWorked || allowDragFallback) {
    // Escape is not a user activation, so Chrome may require a click after unlocking.
    input.dragLook = true;
    toast(lockEverWorked ? 'Click the scene to capture the mouse again.' : 'Drag with the left button to look around.', 5000);
  } else {
    pause();
    toast('Give it a second, then press Resume again.');
  }
}

function pause() {
  if (state !== 'playing' || navigationUi?.open) return;
  state = 'paused';
  input.reset();
  player.stop();
  $('touch').hidden = true;
  showScreen('pause');
  if (document.pointerLockElement) document.exitPointerLock();
}

function openMap() {
  if (state !== 'playing' || !minimap) return;
  state = 'map';
  input.reset();
  player.stop();
  $('touch').hidden = true;
  if (document.pointerLockElement) document.exitPointerLock();
  mapLevel = minimap.playerLevel(player.pos.y);
  showScreen('map');
  renderMapTabs();
  minimap.resetZoom();
  minimap.drawBig(player, mapLevel);
}

function closeMap(resume) {
  if (state !== 'map') return;
  if (resume) enterPlay();
  else {
    state = 'playing';
    pause();
  }
}

function buildMapTabs() {
  const tabs = $('map-tabs');
  tabs.hidden = minimap.levels.length < 2;
  tabs.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    mapLevel = Number(b.dataset.i);
    renderMapTabs();
    minimap.drawBig(player, mapLevel);
  });
}

function renderMapTabs() {
  if (minimap.levels.length < 2) return;
  const buttons = minimap.levels.map((l, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.role = 'tab';
    b.dataset.i = String(i);
    b.setAttribute('aria-selected', String(i === mapLevel));
    b.textContent = l.name;
    return b;
  });
  $('map-tabs').replaceChildren(...buttons);
}

function setupUi() {
  $('start').addEventListener('click', () => state === 'menu' && enterPlay());
  $('resume').addEventListener('click', () => state === 'paused' && enterPlay());
  renderer.domElement.addEventListener('click', async () => {
    if (state !== 'playing' || navigationUi?.open) return;
    if (document.pointerLockElement === renderer.domElement && wayfinding?.aimed) {
      navigationUi.openInfo(wayfinding.aimed);
    } else if (!NO_LOCK && lockEverWorked && input.dragLook) {
      if (await requestLock()) input.dragLook = false;
    }
  });

  const sens = $('sens');
  sens.value = String(sensitivity);
  const showSens = () => ($('sens-out').textContent = `${Number(sens.value).toFixed(1)}×`);
  showSens();
  sens.addEventListener('input', () => {
    sensitivity = Number(sens.value);
    showSens();
    saveSettings({ sensitivity });
  });

  // Graphics: Auto keeps stepping down on slow frames; a named preset is held.
  const qualityPick = $('quality-pick');
  const showQuality = () => {
    for (const b of qualityPick.querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.q === qualityMode));
  };
  showQuality();
  qualityPick.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    qualityMode = b.dataset.q;
    applyQuality(qualityMode === 'auto' ? detectPreset(renderer.getContext()) : qualityMode);
    saveSettings({ quality: qualityMode });
    showQuality();
  });

  // Place names on the walls and the maps, and the corner map itself.
  const labels = $('opt-labels');
  const mini = $('opt-mini');
  const walk = $('opt-walkway');
  const hint = $('opt-hint');
  const showOptions = () => {
    document.body.classList.toggle('no-labels', !labels.checked);
    document.body.classList.toggle('no-mini', !mini.checked);
    document.body.classList.toggle('no-hint', !hint.checked);
    minimap.labels = labels.checked;
    minimap.lastKey = '';
    if (wayfinding) wayfinding.showWalkway = walk.checked;
  };
  labels.checked = settings.labels ?? true;
  mini.checked = settings.mini ?? true;
  walk.checked = settings.walkway ?? true;
  hint.checked = settings.hint ?? true;
  showOptions();
  labels.addEventListener('change', () => (showOptions(), saveSettings({ labels: labels.checked })));
  mini.addEventListener('change', () => (showOptions(), saveSettings({ mini: mini.checked })));
  walk.addEventListener('change', () => (showOptions(), saveSettings({ walkway: walk.checked })));
  hint.addEventListener('change', () => (showOptions(), saveSettings({ hint: hint.checked })));
  // Without a filmed path (or without wayfinding) there is no line to show or explain.
  if (!wayfinding || !walkway.length) $('opt-walkway').closest('label').hidden = $('loading').querySelector('.walk-note').hidden = true;
  window.addEventListener('blur', pause);
  document.addEventListener('visibilitychange', () => document.hidden && pause());
  document.addEventListener('pointerlockchange', () => {
    if (document.pointerLockElement) {
      if (navigationUi?.open) {
        navigationUnlockPending = true;
        document.exitPointerLock();
      } else {
        // The browser can deliver the unlock event after a fast relock.
        navigationUnlockPending = false;
      }
      return;
    }
    if (navigationUnlockPending) {
      navigationUnlockPending = false;
      return;
    }
    if (state === 'playing' && !input.dragLook && !navigationUi?.open) {
      pause();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.repeat || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || navigationUi?.open) return;
    if (e.code === 'Escape') {
      if (state === 'paused') {
        e.preventDefault();
        enterPlay(true);
      } else if (state === 'map' || (state === 'playing' && (input.dragLook || IS_TOUCH))) {
        e.preventDefault();
        if (state === 'map') closeMap(false);
        else pause();
      }
      return;
    }
    if (e.target instanceof HTMLElement && e.target.matches('input, textarea, select, [contenteditable]')) return;
    const canOpenNavigation = navigationUi && (state === 'playing' || state === 'paused' || state === 'map');
    if (canOpenNavigation && e.key === '/') {
      e.preventDefault();
      navigationUi.openSearch();
    } else if (state === 'playing' && e.code === 'KeyX' && wayfinding?.clear()) {
      e.preventDefault();
    } else if (canOpenNavigation && EDIT && e.code === 'KeyT') {
      e.preventDefault();
      navigationUi.openEditor();
    } else if (state === 'playing' && e.code === 'KeyE' && document.pointerLockElement && wayfinding?.aimed) {
      navigationUi.openInfo(wayfinding.aimed);
    } else if (e.code === 'KeyM') {
      if (state === 'playing') openMap();
      else if (state === 'map') closeMap(true);
    }
  });

  const big = $('map-canvas');
  // Zoom like a photo: the wheel (or a trackpad pinch) zooms about the pointer, a drag moves the
  // zoomed map. A drag never counts as a click, so it cannot set a waypoint by accident.
  let drag = null;
  big.addEventListener('wheel', (e) => {
    e.preventDefault();
    minimap.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
    minimap.drawBig(player, mapLevel);
  }, { passive: false });
  big.addEventListener('pointerdown', (e) => {
    if (e.button === 0) drag = { x: e.clientX, y: e.clientY, moved: false };
  });
  big.addEventListener('pointermove', (e) => {
    if (!drag || !(e.buttons & 1)) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
    if (!drag.moved) big.setPointerCapture?.(e.pointerId);
    drag.moved = true;
    minimap.panBy(e.clientX - drag.x, e.clientY - drag.y);
    drag.x = e.clientX;
    drag.y = e.clientY;
    minimap.drawBig(player, mapLevel);
  });
  big.addEventListener('mousemove', (e) => big.classList.toggle('pick', Boolean(minimap.pickPoi(e) || minimap.pick(e))));
  big.addEventListener('click', (e) => {
    if (drag?.moved) return void (drag = null);
    drag = null;
    if (!wayfinding || state !== 'map') return;
    const poi = minimap.pickPoi(e);
    if (poi) return navigationUi.openInfo(poi);
    const hit = minimap.pick(e);
    if (!hit) return;
    wayfinding.directions({ name: 'Map waypoint', floor: mapLevel, position: [hit.x, hit.y, hit.z] });
  });
  if (navigationUi) {
    const small = $('mini-canvas');
    small.classList.add('wayfinding-map');
    small.addEventListener('click', (e) => {
      if (state !== 'playing') return;
      const poi = minimap.pickPoi(e, true);
      if (poi) navigationUi.openInfo(poi);
    });
    small.addEventListener('mousemove', (e) => small.classList.toggle('pick', Boolean(minimap.pickPoi(e, true))));
  }
  // clicking the dim backdrop (not the map or tabs) closes the map
  $('map').addEventListener('click', (e) => e.target === $('map') && closeMap(true));

  $('map-close').addEventListener('click', () => closeMap(true));

  if (IS_TOUCH) {
    input.enableTouch($('touch-left'), $('touch-right'), $('stick'), $('knob'));
    $('touch-menu').addEventListener('click', () => pause());
    $('touch-map').addEventListener('click', () => openMap());
    $('hint').hidden = true;
  }
}

/* ------------------------------------------------------------------ debug hooks */

function exposeDebug() {
  $('debug').hidden = false;
  window.__viewer = {
    Spark, THREE, renderer, camera, scene, spark, mesh, meshes, player, nav, minimap, input, stats, manifest, wayfinding,
    gpu: describeGpu(renderer.getContext()),
    get state() { return state; },
    get quality() { return quality; },
    applyQuality,
    setLook(yaw, pitch = 0) { player.yaw = yaw; player.pitch = pitch; },
  };
}
