// Screenshot the game at a given sim time, for looking at changes by eye.
//   node tools/shot.mjs '?seed=4&bots=11&nointro&nohint' 40 out.png [portrait] [key]
// Waits on the sim's own tick (never wall-clock), then optionally presses a key (e.g. m
// for the map) and waits a few frames before the shot.
import { createRequire } from 'node:module';
import { serve } from './serve.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const [query = '?seed=1', seconds = '20', out = 'shot.png', layout = 'landscape', key] = process.argv.slice(2);
const server = await serve(0);
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'] });
try {
  const viewport = layout === 'portrait' ? { width: 450, height: 800 } : { width: 1200, height: 700 };
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/${query}`);
  const target = Number(seconds) * 20;
  await page.waitForFunction((t) => window.__flood?.error || (window.__flood?.world?.tick ?? 0) >= t, target, { timeout: 600000, polling: 200 });
  if (process.env.WATCH) await page.evaluate((id) => { __flood.focus = __flood.world.rivers.find((r) => r.id === id) ?? __flood.focus; }, process.env.WATCH);
  if (key) { await page.keyboard.press(key); const f = await page.evaluate(() => __flood.frames); await page.waitForFunction((f0) => __flood.frames > f0 + 20, f); }
  if (process.env.WATCH && !key) { const f = await page.evaluate(() => __flood.frames); await page.waitForFunction((f0) => __flood.frames > f0 + 30, f); }
  const state = await page.evaluate(() => ({ tick: __flood.world?.tick, error: __flood.error }));
  await page.screenshot({ path: out });
  console.log(JSON.stringify({ out, ...state, errors }));
} finally {
  await browser.close();
  server.close();
}
