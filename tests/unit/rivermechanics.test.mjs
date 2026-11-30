// The four river mechanics (owner, 2026-11-28): wet beds, silt, river capture (crossings since 2026-11-30) and lake cascades.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateIsland } from '../../src/shared/terrain.js';
import { createWorld, rollIsland, addRiver, step, cellIndex, wetBed, siltCapacity, breach, runWaves, isRacing, crossShare, TUNE, TICK_HZ } from '../../src/shared/river.js';
import { createBot, botSteer } from '../../src/shared/bot.js';

const t5 = generateIsland(5);

// Two identical worlds; in one the ground ahead is a rival's freshly dug channel, in the other the same channel dried.
function wetRun(fresh) {
  const w = createWorld(t5);
  const a = addRiver(w, 'a'), b = addRiver(w, 'b', { x: a.x + 6000, z: a.z });
  const n = w.terrain.size, k0 = cellIndex(w.terrain, a.x, a.z), cx = k0 % n, cy = (k0 - cx) / n, R = 40;
  for (let y = cy - R; y <= cy + R; y++) for (let x = cx - R; x <= cx + R; x++) {
    const k = y * n + x;
    if (w.lakeOf[k] >= 0) continue;
    w.owner[k] = b.idx; w.carve[k] = 0.5 + TUNE.contactDepth; w.dugAt[k] = fresh ? 0 : -TUNE.wetTicks - 1;
  }
  const x0 = a.x, z0 = a.z;
  let wetSeen = 0;
  for (let i = 0; i < 40; i++) { step(w, new Map()); wetSeen = Math.max(wetSeen, a.wet ?? 0); }
  return { d: Math.hypot(a.x - x0, a.z - z0), wetSeen };
}

test('wet beds: a head in a rival\'s freshly dug channel runs faster than in the same channel once it has dried', () => {
  const fresh = wetRun(true), dry = wetRun(false);
  assert.ok(fresh.wetSeen > 0.5, `the fresh bed never read as wet (${fresh.wetSeen})`);
  assert.equal(dry.wetSeen, 0, 'a bed dug wetTicks ago still read as wet');
  assert.ok(fresh.d > dry.d * 1.04, `fresh bed ${fresh.d.toFixed(0)} m vs dry ${dry.d.toFixed(0)} m in 2 s`);
});

test('wet beds: only a rival\'s live channel is wet, never your own or bare ground', () => {
  const w = createWorld(t5);
  const a = addRiver(w, 'a'), b = addRiver(w, 'b', { x: a.x + 6000, z: a.z });
  const k = cellIndex(w.terrain, a.x, a.z);
  w.owner[k] = a.idx; w.carve[k] = 3; w.dugAt[k] = w.tick;
  assert.equal(wetBed(w, k, a.idx), 0, 'your own channel');
  w.owner[k] = b.idx;
  assert.ok(wetBed(w, k, a.idx) > 0.99, 'a rival\'s channel dug this tick');
  w.carve[k] = 0;
  assert.equal(wetBed(w, k, a.idx), 0, 'no channel');
});

test('silt: a river slowed below what it carries drops a bar behind its head; what settles is what it lost', () => {
  const w = createWorld(t5);
  const r = addRiver(w, 'a');
  for (let i = 0; i < 300; i++) step(w, new Map()); // off the summit's rock (rockBelow), where nothing settles
  const cell2 = w.terrain.cell ** 2, sum = () => w.silt.reduce((a, v) => a + v, 0) * cell2;
  // Fast and lightly loaded: nothing settles.
  r.load = siltCapacity(r) * 0.5;
  const s0 = sum();
  step(w, new Map());
  assert.equal(sum(), s0, 'a river carrying under its capacity dropped silt');
  // Heavily loaded: it settles, on its own channel behind the head, never above siltBar.
  r.load = siltCapacity(r) * 50 + 1e7;
  const load0 = r.load, before = sum();
  step(w, new Map());
  const settled = sum() - before;
  assert.ok(settled > 0, 'nothing settled');
  assert.ok(settled <= load0 - r.load + 1, `settled ${settled.toFixed(0)} m3 but the load fell only ${(load0 - r.load).toFixed(0)}`);
  assert.ok(w.silt.reduce((m, v) => Math.max(m, v), 0) <= TUNE.siltBar + 1e-6, 'a bar over siltBar');
  for (let k = 0; k < w.silt.length; k++) if (w.silt[k] > 0) assert.ok(w.lakeOf[k] < 0, 'silt settled in a lake');
  const head = r.path[r.path.length - 1], k = cellIndex(w.terrain, head.x, head.z);
  assert.equal(w.silt[k], 0, 'the bar is behind the head, not under it');
});

test('lake cascades: a gouged lake sends half its water down as a wave; riders take some, the rest reaches the next lake or the sea, none made or lost', () => {
  const w = createWorld(t5);
  const r = addRiver(w, 'a');
  const lake = w.lakes.map((l) => l.id).find((l) => w.lakeOutlet[l] >= 0 && w.lakeVol[l] > 0);
  assert.ok(lake >= 0, 'no lake with an outlet on this island');
  const total = () => w.lakeVol.reduce((a, v) => a + v, 0) + w.rivers.reduce((a, o) => a + o.volume, 0) + (w.water?.sea ?? 0) + w.waves.reduce((a, o) => a + o.water, 0);
  const t0 = total(), v0 = w.lakeVol[lake];
  breach(w, lake, r, 0);
  assert.equal(w.waves.length, 1, 'no wave');
  assert.ok(Math.abs(w.lakeVol[lake] - v0 * (1 - TUNE.breachShare)) < 1, 'the lake did not give breachShare');
  // A river on the wave's path rides it.
  const n = w.terrain.size, mid = w.waves[0].path[Math.floor(w.waves[0].path.length / 2)];
  r.x = ((mid % n) / (n - 1) - 0.5) * w.terrain.worldSize; r.z = (Math.floor(mid / n) / (n - 1) - 0.5) * w.terrain.worldSize;
  let rode = false;
  for (let i = 0; i < 5000 && w.waves.length; i++) { runWaves(w); rode ||= w.events.some((e) => e.type === 'wave-ride' && e.river === r.idx); }
  assert.equal(w.waves.length, 0, 'the wave never arrived');
  assert.ok(rode, 'a river on the path did not ride the wave');
  assert.ok(r.surgeT >= 0, 'the ride did not carry the river');
  assert.ok(Math.abs(total() - t0) < 1, `water made or lost: ${(total() - t0).toFixed(1)} L`);
  // Each lake breaks once a race.
  breach(w, lake, r, 0);
  assert.equal(w.waves.length, 0, 'a lake broke twice');
});

test('crossings: in a whole bot race a cut makes a live crossing whose share follows the depth lead (owner, 2026-11-30)', () => {
  const { world: w } = rollIsland(3, 20);
  const rivers = Array.from({ length: 20 }, (_, i) => addRiver(w, `r${i}`, undefined, { drop: true }));
  const bots = rivers.map((r) => createBot(w, r, 0.8));
  let j = null;
  while (!j && w.tick < 200 * TICK_HZ && rivers.some(isRacing)) {
    step(w, new Map(bots.map((b, i) => [rivers[i].id, botSteer(w, b)])));
    j = [...w.junctions.values()].find((x) => x.live);
    w.events.length = 0;
  }
  assert.ok(j, 'no live crossing in 200 s');
  assert.ok(j.share > 0 && j.share <= TUNE.crossMax, `share ${j.share}`);
  assert.equal(j.until, Infinity, 'a crossing has no timer');
  assert.equal(crossShare(0), 0, 'level takes nothing');
  assert.ok(Math.abs(crossShare(0.1) - TUNE.crossMax * 0.1 / (0.1 + TUNE.crossK)) < 1e-9 && crossShare(10) < TUNE.crossMax, 'the curve');
});
