import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { preview } from 'vite';

const [dist, out] = process.argv.slice(2).map((path) => resolve(path));
const count = 24;
const near = 0.05;
const server = await preview({
  configFile: false,
  root: fileURLToPath(new URL('../', import.meta.url)),
  build: { outDir: dist },
  preview: { host: '127.0.0.1', port: 0 },
});
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 800, height: 520 } });
  const { port } = server.httpServer.address();
  await page.goto('http://127.0.0.1:' + port + '/?debug=1&lock=0');
  await page.waitForFunction(() => window.__viewer?.state === 'menu', undefined, { timeout: 90_000 });
  await page.click('#start');
  await page.waitForFunction(() => window.__viewer?.state === 'playing');
  const points = await page.evaluate(async () => {
    const response = await fetch(window.__viewer.manifest.base + '/tour.json');
    if (!response.ok) throw new Error('Path views require tour.json.');
    return (await response.json()).points;
  });
  if (!points?.length) throw new Error('tour.json has no path points.');

  const views = [];
  for (let k = 0; k < count; k++) {
    const i = Math.round((k + 0.5) * (points.length - 1) / count);
    const view = await page.evaluate(async ([x, eyeY, z, yaw, pitch, near]) => {
      const { player, setLook, camera } = window.__viewer;
      camera.near = near;
      camera.updateProjectionMatrix();
      const ok = player.teleport(x, eyeY - player.eyeHeight, z);
      setLook(yaw, pitch);
      for (let frame = 0; frame < 4; frame++) {
        await new Promise((done) => requestAnimationFrame(done));
      }
      return { ok, pos: { ...player.pos } };
    }, [...points[i], near]);
    const name = 'p' + String(k).padStart(2, '0') + '_near' + near + '.png';
    await page.screenshot({ path: join(out, name) });
    views.push({ k, i, near, ...view, name });
  }
  await writeFile(join(out, 'log.json'), JSON.stringify(views, null, 2) + '\n');

  const sheet = await browser.newPage({ viewport: { width: 640, height: 400 } });
  for (let start = 0; start < views.length; start += 8) {
    const images = views.slice(start, start + 8).map(({ name }) =>
      '<figure><img src="' + name + '" alt=""><figcaption>' + name + '</figcaption></figure>');
    const html = '<!doctype html><title>Path views</title><style>body{background:#111;color:white;display:grid;grid-template-columns:1fr 1fr}figure{margin:4px}img{width:100%}</style>' + images.join('');
    const htmlPath = join(out, 'sheet' + (start / 8) + '.html');
    await writeFile(htmlPath, html);
    await sheet.goto(pathToFileURL(htmlPath).href);
    await sheet.screenshot({ path: join(out, 'sheet' + (start / 8) + '.jpg'), fullPage: true, quality: 80 });
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await new Promise((done) => server.httpServer.close(done));
  }
}
