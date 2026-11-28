// Plan P1 / GPTBS T184: compare the designed noise island with the stream-power eroded one.
// Per seed and per variant: generation time, Flint concavity (theta from median channel
// slope at 1 km^2 vs 100-400 km^2), and a 12-bot race (winner time, finishers, mean head
// speed high up vs low down). Loops end on race end or a tick budget, never the clock.
//   node tools/erosion-bench.mjs [seeds=1,2,3,4,5,6] [rivers=12]
import { generateIsland, SEA_LEVEL, downhill } from '../src/shared/terrain.js';
import { createWorld, addForest, addRiver, step, isRacing, TICK_HZ, seats, rollIsland } from '../src/shared/river.js';
import { createBot, botSteer } from '../src/shared/bot.js';

const seeds = (process.argv[2] ?? '1,2,3,4,5,6').split(',').map(Number);
const RIVERS = Number(process.argv[3] ?? 12);
const MAX_TICKS = TICK_HZ * 900;
const median = (a) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

function concavity(t) {
  const n = t.size, N = n * n, cellA = t.cell * t.cell, f = t.filled;
  const recv = new Int32Array(N).fill(-1), area = new Float64Array(N).fill(cellA);
  const idx = [];
  for (let i = 0; i < N; i++) if (f[i] > SEA_LEVEL) { recv[i] = downhill(t, i); idx.push(i); }
  idx.sort((a, b) => f[b] - f[a]); // high to low: donors before receivers
  for (const i of idx) if (recv[i] >= 0) area[recv[i]] += area[i];
  const bins = { a1: [], a100: [] };
  for (const i of idx) {
    const r = recv[i];
    if (r < 0 || t.filled[i] - t.height[i] > 2) continue; // skip lakes
    const dx = Math.abs((i % n) - (r % n)), dy = Math.abs(Math.floor(i / n) - Math.floor(r / n));
    const s = (f[i] - f[r]) / (t.cell * (dx && dy ? Math.SQRT2 : 1));
    const km2 = area[i] / 1e6;
    if (km2 >= 0.7 && km2 < 1.5) bins.a1.push(s);
    else if (km2 >= 100 && km2 < 400) bins.a100.push(s);
  }
  const s1 = median(bins.a1), s100 = median(bins.a100);
  // theta = -dlog S / dlog A between the bins' typical areas (1 and ~200 km^2).
  return { s1, s100, theta: -Math.log(s100 / s1) / Math.log(200 / 1), n1: bins.a1.length, n100: bins.a100.length };
}

function race(t, count = RIVERS) {
  const w = addForest(createWorld(t, { forest: false }));
  const ids = Array.from({ length: count }, (_, i) => `b${String(i).padStart(2, '0')}`);
  const bots = ids.map((id) => createBot(w, addRiver(w, id, undefined, { drop: true })));
  const hi = [], lo = [], top = Math.max(...t.summits.map((k) => t.height[k]));
  let k = 0;
  for (; k < MAX_TICKS && w.rivers.some(isRacing); k++) {
    const inp = new Map();
    for (const b of bots) inp.set(b.river?.id ?? b.id, botSteer(w, b));
    step(w, inp);
    if (k % 10) continue;
    for (const r of w.rivers) {
      if (!isRacing(r) || r.dropping) continue;
      const g = r.speed; if (!(g > 0)) continue;
      const cx = Math.round((r.x / t.worldSize + 0.5) * (t.size - 1)), cz = Math.round((r.z / t.worldSize + 0.5) * (t.size - 1));
      const h = t.filled[cz * t.size + cx];
      if (h > top * 0.5) hi.push(g); else if (h < top * 0.2) lo.push(g);
    }
  }
  const fins = w.rivers.filter((r) => r.finished).map((r) => r.finishTick / TICK_HZ).sort((a, b) => a - b);
  return { ticks: k, end: w.rivers.some(isRacing) ? 'budget' : 'all done', winner: fins[0] ?? NaN, medianFinish: median(fins),
    finishers: fins.length, out: w.rivers.filter((r) => r.out).length, speedHigh: median(hi), speedLow: median(lo) };
}

const rows = [];
const done = new Set();
for (const want of seeds) {
  // The game rerolls until the summit ring seats everyone; do the same on the noise island,
  // then race both variants of that seed with as many rivers as both can seat.
  const seed = rollIsland(want, RIVERS).seed;
  if (done.has(seed)) continue;
  done.add(seed);
  const made = [false, true].map((erode) => { const t0 = performance.now(); const t = generateIsland(seed, { erode }); return { erode, t, genMs: performance.now() - t0 }; });
  const field = Math.min(RIVERS, ...made.map((m) => seats(createWorld(m.t, { forest: false }))));
  for (const { erode, t, genMs } of made) {
    const c = concavity(t);
    const row = { seed, erode, rivers: field, genMs: Math.round(genMs), theta: +c.theta.toFixed(3), s1: +c.s1.toFixed(4), s100: +c.s100.toFixed(4), ...race(t, field) };
    rows.push(row);
    console.log(JSON.stringify(row));
  }
}
const pick = (e, key) => median(rows.filter((r) => r.erode === e && Number.isFinite(r[key])).map((r) => r[key]));
console.log('SUMMARY', JSON.stringify(Object.fromEntries(['genMs', 'theta', 'winner', 'medianFinish', 'finishers', 'out', 'speedHigh', 'speedLow']
  .map((k) => [k, { noise: pick(false, k), eroded: pick(true, k) }]))));
