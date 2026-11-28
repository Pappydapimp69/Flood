// Headless checks for what the orphan plan took from the concept video (docs/plan.md §1):
// drops are water columns with ground-pinned name tags, the map pulls up to a top-down
// island, the rank flashes on a change of place, and the finish sends a ring into the sea.
// Waits on game state, never wall time.
import { createRequire } from 'node:module';
import { serve } from '../tools/serve.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const server = await serve(0);
const root = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'] });

const fails = [];
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); } catch (e) { fails.push(name); console.error(`FAIL ${name}: ${e.message}`); }
  for (const ctx of browser.contexts()) await ctx.close().catch(() => {});
}
async function open(query, size = { width: 450, height: 800 }) {
  const page = await browser.newPage({ viewport: size });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(root + query);
  await page.waitForFunction(() => window.__flood?.error || (window.__flood?.ready && window.__flood.world), null, { timeout: 120000 });
  return { page, errors };
}
const frames = async (page, n) => { const f = await page.evaluate(() => __flood.frames); await page.waitForFunction((o) => __flood.frames > o.f + o.n, { f, n }, { timeout: 120000 }); };
const ticks = (page, t) => page.waitForFunction((t) => __flood.world.tick >= t, t, { timeout: 300000, polling: 100 });

await check('drop: rivals fall as long water columns; their tags are pinned to the ground', async () => {
  const { page, errors } = await open('?seed=4&bots=11&nointro&nohint&nocaptions');
  await ticks(page, 30);
  await frames(page, 3);
  const r = await page.evaluate(() => {
    const cols = __flood.scene.children.filter((c) => c.geometry?.type === 'CylinderGeometry' && c.geometry.parameters.radiusTop === 0.8 && c.visible);
    const lengths = cols.map((c) => c.scale.y).sort((a, b) => b - a);
    const tags = [...document.querySelectorAll('#tags div.drop')].filter((d) => !d.hidden).length;
    return { cols: cols.length, longest: lengths[0], shortest: lengths[lengths.length - 1], tags, dropping: __flood.river.dropping > 0 };
  });
  if (!r.dropping) throw new Error('not falling');
  if (r.cols < 11 || r.longest < 5000) throw new Error(`columns: ${JSON.stringify(r)}`);
  if (!(r.shortest < 2000)) throw new Error(`your own column should stop short of the camera: ${JSON.stringify(r)}`);
  if (r.tags < 1) throw new Error(`no pinned drop tags: ${JSON.stringify(r)}`);
  if (errors.length) throw new Error(errors.join(' | '));
});

await check('map: pulls up off the river into a top-down view of the whole island', async () => {
  const { page, errors } = await open('?seed=4&bots=5&nointro&nohint&nocaptions&nodrop');
  await ticks(page, 60);
  const before = await page.evaluate(() => __flood.camera.position.y);
  await page.keyboard.press('m');
  await page.waitForFunction((y0) => { const c = __flood.camera; const d = c.getWorldDirection(c.position.clone()); return c.position.y > y0 * 3 && d.y < -0.99; }, before, { timeout: 120000, polling: 100 });
  await frames(page, 5);
  // The whole island in view: the summit and the sea end both project inside the screen.
  const r = await page.evaluate(() => {
    const t = __flood.world.terrain, n = t.size, W = t.worldSize, c = __flood.camera, top = t.summits[1];
    const sx = ((top % n) / (n - 1) - 0.5) * W, sz = (Math.floor(top / n) / (n - 1) - 0.5) * W;
    const ex = t.axis.x * t.long * W * 0.5, ez = t.axis.y * t.long * W * 0.5;
    const v = (x, y, z) => { const p = c.position.clone().set(x, y, z).project(c); return [+p.x.toFixed(2), +p.y.toFixed(2)]; };
    return { summit: v(sx, t.height[top] * 2.4, sz), seaEnd: v(ex, 0, ez) };
  });
  for (const [k, [x, y]] of Object.entries(r)) if (Math.abs(x) > 1 || Math.abs(y) > 1) throw new Error(`${k} off screen: ${JSON.stringify(r)}`);
  if (errors.length) throw new Error(errors.join(' | '));
});

await check('hud: the rank flashes pink when a place is lost', async () => {
  const { page, errors } = await open('?seed=4&bots=11&nointro&nohint&nocaptions&nodrop');
  await ticks(page, 140);
  // Put the player back at its own start, far behind: its place drops.
  await page.evaluate(() => { const me = __flood.river, p = me.path[0]; Object.assign(me, { x: p.x, z: p.z }); });
  await page.waitForFunction(() => document.getElementById('rank').className === 'lost', null, { timeout: 60000, polling: 30 });
  if (errors.length) throw new Error(errors.join(' | '));
});

await check('finish: reaching the sea sends a white ring out from the mouth', async () => {
  const { page, errors } = await open('?seed=4&bots=11&nointro&nohint&nocaptions&nodrop');
  await ticks(page, 140);
  await page.evaluate(() => {
    const w = __flood.world, t = w.terrain, n = t.size, me = __flood.river;
    let best = -1;
    for (let k = 0; k < n * n; k++) if (t.filled[k] > 0 && w.reach[k] > 250 && w.reach[k] < 600 && (best < 0 || Math.abs(w.reach[k] - 400) < Math.abs(w.reach[best] - 400))) best = k;
    Object.assign(me, { x: ((best % n) / (n - 1) - 0.5) * t.worldSize, z: (Math.floor(best / n) / (n - 1) - 0.5) * t.worldSize, low: t.filled[best] + 2 });
  });
  await page.waitForFunction(() => __flood.river.finished, null, { timeout: 120000, polling: 30 });
  const ring = await page.evaluate(() => { const m = __flood.scene.children.find((c) => c.geometry?.type === 'RingGeometry' && c.renderOrder === 5); return m && { vis: m.visible, near: Math.hypot(m.position.x - __flood.river.x, m.position.z - __flood.river.z) }; });
  if (!ring?.vis || ring.near > 400) throw new Error(`ring: ${JSON.stringify(ring)}`);
  if (errors.length) throw new Error(errors.join(' | '));
});

await browser.close();
server.close();
if (fails.length) { console.error(`trailer FAILED: ${fails.join(', ')}`); process.exit(1); }
console.log('trailer ok');
