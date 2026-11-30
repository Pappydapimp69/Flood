// Battle tuning: node tools/battle-tune.mjs ['JSON overrides' [ROOT]] -> metrics over ski seeds 1-8, 20 bots, no drop.
// Overrides: {"TUNE": {...}, "ISLAND": {...}, "FUNNEL": {...}}.
const [cfg = '{}', root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')] = process.argv.slice(2), o = JSON.parse(cfg);
const R = await import(`${root}/src/shared/river.js`), T = await import(`${root}/src/shared/terrain.js`);
const { createBot, botSteer } = await import(`${root}/src/shared/bot.js`);
Object.assign(R.TUNE, o.TUNE ?? {}); Object.assign(T.ISLAND, o.ISLAND ?? {}); if (T.FUNNEL) Object.assign(T.FUNNEL, o.FUNNEL ?? {});
const { rollIsland, addRiver, step, isRacing, TICK_HZ } = R;
const sum = { first: 0, median: 0, fin: 0, out: 0, near: 0, cross: 0, siph: 0, cuts: 0, n: 0 };
for (const seed of (process.env.SEEDS ?? "1,2,3,4,5,6,7,8").split(",").map(Number)) {
  const { world: w } = rollIsland(seed, 12, 40);
  const rivers = Array.from({ length: 20 }, (_, i) => addRiver(w, `b${String(i).padStart(2, '0')}`));
  const bots = rivers.map((r) => createBot(w, r));
  let first = -1, near = 0, samples = 0, cross = 0, siph = 0, cuts = 0;
  while (w.tick < 600 * TICK_HZ && rivers.some(isRacing) && (first < 0 || w.tick - first < 60 * TICK_HZ)) {
    step(w, new Map(bots.map((b) => [b.river.id, botSteer(w, b)])));
    for (const e of w.events) { if (e.type === 'junction') cross++; if (e.type === 'siphon') siph += e.amount; if (e.type === 'recapture') cuts++; }
    w.events.length = 0;
    if (first < 0 && rivers.some((r) => r.finished)) first = w.tick;
    if (w.tick % TICK_HZ) continue;
    const live = rivers.filter((r) => isRacing(r) && !r.dropping);
    for (const r of live) { let d = Infinity; for (const q of live) if (q !== r) d = Math.min(d, Math.hypot(q.x - r.x, q.z - r.z)); if (d < Infinity) { samples++; if (d < 400) near++; } }
  }
  const times = rivers.filter((r) => r.finished).map((r) => (r.finishTick - r.born) / TICK_HZ).sort((a, b) => a - b);
  sum.first += times[0] ?? 600; sum.median += times[times.length >> 1] ?? 600; sum.fin += times.length; sum.out += rivers.filter((r) => r.out).length;
  sum.near += near / Math.max(1, samples); sum.cross += cross; sum.siph += siph / (20 * R.TUNE.startVolume); sum.cuts += cuts; sum.n++;
}
const m = (k) => sum[k] / sum.n;
console.log(JSON.stringify({ cfg: o, first: +m('first').toFixed(0), median: +m('median').toFixed(0), finished: +m('fin').toFixed(1), out: +m('out').toFixed(1), near400: +m('near').toFixed(3), crossings: +m('cross').toFixed(1), siphoned: +m('siph').toFixed(3), cutbacks: +m('cuts').toFixed(1) }));
