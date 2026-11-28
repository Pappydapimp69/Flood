// First-run audit (docs/alpha.md): opens the game as a new player does (no test params but ?pilot&lite), leaves the
// splash and picks from the real menu, lets the autopilot fly and race to the results, and saves a screenshot every
// 15 s with page and console errors at the end. Read the images: this finds what the suites can't see.
// Usage: node tools/first-run.mjs OUT_DIR [desktop|phone] [solo|tutorial] [seconds]
// (The tutorial waits on Space at each lesson card, which the autopilot never presses.)
import { createRequire } from 'node:module';
import { serve } from './serve.mjs';
import { mkdirSync } from 'node:fs';
const { chromium } = createRequire(import.meta.url)('playwright');
const out = process.argv[2] ?? 'first-run', kind = process.argv[3] ?? 'desktop', mode = process.argv[4] ?? 'solo', budget = +(process.argv[5] ?? 420);
mkdirSync(out, { recursive: true });
const server = await serve(0);
const root = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'] });
const ctxOpts = kind === 'phone' ? { viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true } : { viewport: { width: 1280, height: 720 } };
const page = await (await browser.newContext(ctxOpts)).newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`); });
const t0 = Date.now(); const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
await page.goto(`${root}?pilot&lite`);
await page.waitForTimeout(4000);
await page.screenshot({ path: `${out}/${kind}-0-splash.png` });
if (kind === 'phone') await page.touchscreen.tap(400, 200); else await page.mouse.click(640, 360);
await page.waitForTimeout(1200);
await page.screenshot({ path: `${out}/${kind}-1-menu.png` });
const sel = mode === 'tutorial' ? '#play-tutorial' : '#play-solo';
if (kind === 'phone') await page.tap(sel); else await page.click(sel);
await page.waitForFunction(() => !!window.__flood?.world, null, { timeout: 120000 });
log('race started');
let shot = 0;
const end = Date.now() + budget * 1000;
while (Date.now() < end) {
  await page.waitForTimeout(15000);
  const s = await page.evaluate(() => { const w = __flood.world, r = __flood.river; const b = document.getElementById('banner');
    return { tick: w?.tick, dropping: r?.dropping, vol: Math.round(r?.volume ?? 0), finished: !!r?.finished, out: !!r?.out, frames: __flood.frames,
      results: b && !b.hidden ? b.innerText.split('\n')[0] : '', final: !!b && !b.hidden && !/Final results when/.test(b.innerText), err: __flood.error }; });
  log(JSON.stringify(s));
  await page.screenshot({ path: `${out}/${kind}-${mode}-${String(++shot).padStart(2, '0')}.png` });
  if (s.err || s.final) break; // the race is over for everyone: the results are final
}
const fps = await page.evaluate(async () => { const f0 = __flood.frames, t = performance.now(); await new Promise((r) => setTimeout(r, 3000)); return (__flood.frames - f0) / ((performance.now() - t) / 1000); });
log('fps (software render)', fps.toFixed(1));
console.log('ERRORS', errors.length); for (const e of [...new Set(errors)].slice(0, 30)) console.log('  ', e.slice(0, 300));
await browser.close(); server.close();
