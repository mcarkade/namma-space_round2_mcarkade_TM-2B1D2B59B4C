import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NavGrid, nearestFloorIndex } from '../src/nav.js';
import { PoiStore } from '../src/pois.js';
import { Router } from '../src/route.js';

function checkPath(nav, points) {
  let height = points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [x, , z] = points[i - 1];
    const [endX, endY, endZ] = points[i];
    const dx = endX - x, dz = endZ - z;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dz) / (nav.cell / 8)));
    for (let step = 1; step <= steps; step++) {
      const at = step / steps;
      height = nav.stand(x + dx * at, z + dz * at, height);
      if (height === null) return { segment: i, reason: 'blocked by the walkable map' };
    }
    if (height !== endY) return { segment: i, reason: 'wrong surface height' };
  }
  return null;
}

const [scene] = process.argv.slice(2);
if (!scene) {
  console.error('Usage: node tools/check_routes.mjs <scene folder>');
  process.exit(2);
}

try {
  const read = (file) => readFileSync(resolve(scene, file));
  const manifest = JSON.parse(read('manifest.json'));
  const bytes = read(manifest.nav.file);
  const nav = new NavGrid(manifest.nav, new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2));
  const pois = new PoiStore(manifest.name, [], () => null);
  pois.import(read('pois.json'));
  const placed = pois.list().filter((poi) => poi.position);
  if (placed.length < 2) throw new Error('Place at least two destinations before checking routes.');

  for (const poi of placed) {
    const [x, y, z] = poi.position;
    if (poi.floor >= manifest.floors.length || nearestFloorIndex(manifest.floors, y) !== poi.floor ||
        nav.stand(x, z, y, 0, 0) !== y) {
      throw new Error(`Place "${poi.name}" on a walkable surface on its stated floor.`);
    }
  }

  const router = new Router(nav, manifest.floors);
  const report = {
    scene: manifest.name,
    placedPois: placed.length,
    pairs: placed.length * (placed.length - 1),
    crossFloorPairs: 0,
    reached: 0,
    blockedRoutes: 0,
    failures: [],
  };
  for (const from of placed) {
    for (const to of placed) {
      if (from === to) continue;
      if (from.floor !== to.floor) report.crossFloorPairs++;
      const route = router.find(from.position, to.position);
      const failure = checkPath(nav, route.points);
      if (failure) report.blockedRoutes++;
      if (route.exact && !failure) report.reached++;
      else report.failures.push({ from: from.id, to: to.id, ...(failure ?? { reason: 'destination unreachable' }) });
    }
  }
  console.log(JSON.stringify(report, null, 2));
  if (report.failures.length) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
