// Plan P5 / GPTBS e0626bf2 (T159): early eliminations against players per km^2 of the
// spawnable area (the start rings' fair cells), at several lobby sizes. Bots drop as in an
// online race. Each run ends when all rivers are done or at a tick budget, never on the clock.
//   node tools/density-bench.mjs [sizes=12,16,40,80] [seeds=4,8,10,16]
import { createWorld, rollIsland, addRiver, step, isRacing, spawnBand, seats, TICK_HZ } from '../src/shared/river.js';
import { createBot, botSteer } from '../src/shared/bot.js';

const sizes = (process.argv[2] ?? '12,16,40,80').split(',').map(Number);
const seeds = (process.argv[3] ?? '4,8,10,16').split(',').map(Number);
const WINDOW = TICK_HZ * 60; // watch the first minute after each river lands
const median = (a) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

const rows = [];
for (const N of sizes) {
  for (const want of seeds) {
    const { seed, world: w } = rollIsland(want, N);
    const band = spawnBand(w), t = w.terrain;
    const bandKm2 = (band.cells.length * t.cell * t.cell) / 1e6, ringKm2 = (band.ring.length * t.cell * t.cell) / 1e6;
    const seated = seats(w);
    const ids = Array.from({ length: N }, (_, i) => `b${String(i).padStart(3, '0')}`);
    const bots = ids.map((id) => createBot(w, addRiver(w, id, undefined, { drop: true })));
    const landed = new Map();
    let k = 0;
    for (; k < TICK_HZ * 300 && w.rivers.some(isRacing); k++) {
      const inp = new Map();
      for (const b of bots) inp.set(b.river.id, botSteer(w, b));
      step(w, inp);
      for (const r of w.rivers) if (!r.dropping && !landed.has(r.id)) landed.set(r.id, w.tick);
      if (landed.size === N && w.tick > Math.max(...landed.values()) + WINDOW) break;
    }
    const outIn = (secs) => w.rivers.filter((r) => r.out && r.out.tick - (landed.get(r.id) ?? 0) <= secs * TICK_HZ).length;

    const row = { N, seed, seated, bandKm2: +bandKm2.toFixed(2), ringKm2: +ringKm2.toFixed(2), perKm2: +(N / bandKm2).toFixed(1),
      out10: outIn(10), out30: outIn(30), out60: outIn(60), ticks: k, end: w.rivers.some(isRacing) ? 'window' : 'all done' };
    rows.push(row);
    console.log(JSON.stringify(row));
  }
}
for (const N of sizes) {
  const r = rows.filter((x) => x.N === N);
  console.log('SUMMARY', JSON.stringify({ N, perKm2: median(r.map((x) => x.perKm2)), seatedMin: Math.min(...r.map((x) => x.seated)),
    out10: median(r.map((x) => x.out10)), out30: median(r.map((x) => x.out30)), out60: median(r.map((x) => x.out60)),
    out60share: +(median(r.map((x) => x.out60)) / N).toFixed(3) }));
}
