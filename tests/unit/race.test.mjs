import test from 'node:test';
import assert from 'node:assert/strict';
import { generateIsland } from '../../src/shared/terrain.js';
import { createWorld, rollIsland, addRiver, step, standings, isRacing, knockoutFloor, behindLine, startLine, cellIndex, descentLane, spawnPoint, surfaceAt, TUNE, TICK_HZ } from '../../src/shared/river.js';
import { createBot, botSteer } from '../../src/shared/bot.js';

const islands = new Map([1, 2, 42].map((s) => [s, generateIsland(s)]));
// Islands whose summit ring seats a full race, as the game rolls them.
const rolled = (seed) => rollIsland(seed, 12).world.terrain;
const ids = Array.from({ length: 12 }, (_, i) => `r${String(i).padStart(2, '0')}`);
const PASSIVE = new Set(['r00', 'r03', 'r06', 'r09']); // never steer

function race(seed, order = ids, spawns) {
  const w = createWorld(islands.get(seed));
  const bots = new Map();
  for (const id of order) {
    const r = addRiver(w, id, spawns?.get(id));
    if (!PASSIVE.has(id)) bots.set(id, createBot(w, r));
  }
  for (let k = 0; k < TICK_HZ * 600 && w.rivers.some(isRacing); k++) {
    const inp = new Map();
    for (const [id, b] of bots) inp.set(id, botSteer(w, b));
    step(w, inp);
  }
  return w;
}

const summary = (w) => Object.fromEntries(w.rivers.map((r) => [r.id, {
  x: Math.round(r.x * 100), z: Math.round(r.z * 100), v: Math.round(r.volume), fin: r.finishTick, out: r.out?.tick ?? -1, by: r.out?.by ?? '',
}]));

test('a race is deterministic', () => {
  assert.deepEqual(summary(race(42)), summary(race(42)));
});

// Same spawns, rivers added in reverse: every river must end the same way.
test('outcome does not depend on the order rivers were added', () => {
  const first = race(2);
  const spawns = new Map(first.rivers.map((r) => [r.id, { x: r.path[0].x, z: r.path[0].z }]));
  assert.deepEqual(summary(race(2, [...ids].reverse(), spawns)), summary(race(2, ids, spawns)));
});

// Two rivers after the spawn grace; depth comes from size and speed, so the
// tests set volume and copy state rather than poking depth directly.
function duel() {
  const w = createWorld(islands.get(1));
  const a = addRiver(w, 'a'), b = addRiver(w, 'b', { x: a.x + 3000, z: a.z });
  const grace = TUNE.graceTicks + TUNE.gracePerRiver * w.rivers.length;
  for (let k = 0; k < grace; k++) step(w, new Map());
  assert.ok(!w.events.some((e) => e.type === 'siphon'), 'water moved during the spawn grace');
  // Park b exactly on a: same place, heading and speed, so only volume differs.
  const park = () => Object.assign(b, { x: a.x, z: a.z, dx: a.dx, dz: a.dz, speed: a.speed, mass: a.mass, low: a.low, guided: a.guided, stall: a.stall, filling: a.filling });
  return { w, a, b, park };
}

test('contact: touching heads bounce apart, the deeper keeps its line, and no water moves', () => {
  // Owner, 2026-11-16 (docs/collisions.md): a deeper head touching yours knocked you out in a second; heads now collide.
  const { w, a, b, park } = duel();
  a.volume = TUNE.startVolume * 16; a.size = 2; // the deeper one
  park();
  const a0 = a.volume, b0 = b.volume;
  step(w, new Map());
  const bump = w.events.find((e) => e.type === 'bump' && e.landed);
  assert.ok(bump, 'no bounce');
  assert.equal(bump.hitter, a.idx, 'the deeper head should keep its line');
  assert.ok(!w.events.some((e) => e.type === 'siphon' && e.how === 'head'), 'heads should not drain each other');
  assert.ok(Math.hypot(b.kx ?? 0, b.kz ?? 0) > 2 * Math.hypot(a.kx ?? 0, a.kz ?? 0), 'the shallower should be knocked off its line, the deeper barely');
  // Holding them together never knocks anyone out: knockouts come only through channels.
  for (let k = 0; k < 200; k++) { park(); step(w, new Map()); }
  assert.ok(!a.out && !b.out);
  assert.ok(b.volume > b0 * 0.5 && a.volume > a0 * 0.5);
});

test('contact: equal depths move nothing', () => {
  const { w, a, b, park } = duel();
  // Fresh ground, away from both channels, so only the heads touch.
  const p = spawnPoint(w, 'fresh');
  Object.assign(a, { x: p.x, z: p.z, low: Infinity });
  park();
  b.volume = a.volume; b.size = a.size;
  step(w, new Map());
  assert.equal(a.depth, b.depth);
  assert.ok(!w.events.some((e) => e.type === 'siphon'));
  assert.ok(!a.out && !b.out);
});

test('a live rival channel costs water to cross but never traps', () => {
  const { w, a } = duel();
  // Live rival water is not felt as terrain; the same cells read as ground for its owner too.
  const k = w.owner.findIndex((o, i) => o === a.idx && w.carve[i] > 2);
  assert.ok(k >= 0);
  const n = w.terrain.size, t = w.terrain;
  const x = ((k % n) / (n - 1) - 0.5) * t.worldSize, z = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize;
  const other = w.rivers.find((r) => r !== a).idx;
  assert.ok(Math.abs(surfaceAt(w, x, z, other) - t.filled[k]) < 1e-3, 'live rival channel dented the surface');
  assert.ok(surfaceAt(w, x, z) < t.filled[k] - 2, 'rendered surface should show the channel');
});

test('spawns keep their distance', () => {
  const w = createWorld(rolled(42));
  for (const id of ids) addRiver(w, id);
  const ps = w.rivers.map((r) => r.path[0]);
  let close = 0;
  for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) {
    if (Math.hypot(ps[i].x - ps[j].x, ps[i].z - ps[j].z) < TUNE.spawnGap) close++;
  }
  assert.ok(close <= 2, `${close} spawn pairs closer than ${TUNE.spawnGap} m`);
});

test('standings are complete and ordered: finishers, then racers, then the drained', () => {
  for (const seed of islands.keys()) {
    const w = race(seed);
    const st = standings(w);
    assert.equal(st.length, 12);
    assert.ok(st[0].finished, `seed ${seed}: nobody reached the sea`);
    const kinds = st.map((r) => (r.finished ? 0 : r.out ? 2 : 1));
    assert.deepEqual(kinds, [...kinds].sort((a, b) => a - b), `seed ${seed}: ${kinds}`);
  }
});

// Doing nothing should not win: water flows downhill on its own, but steering
// well (as the bots do) should place clearly better on average.
// Bot skill, measured cleanly: each river alone on the map from the same
// start, bot-steered or never steered, so other rivers' fights and where the
// drops land can't decide it (in a full race those swamp a 12-river average).
test('bots reach the sea faster than rivers that never steer, from the same start', async () => {
  const { spawnBand } = await import('../../src/shared/river.js');
  let wins = 0, runs = 0, botT = 0, passiveT = 0;
  for (const seed of [11, 222, 3333]) {
    const { world: base } = rollIsland(seed, ids.length);
    const cells = spawnBand(base).cells, N = base.terrain.size, W = base.terrain.worldSize;
    for (let s = 0; s < 4; s++) {
      const c = cells[Math.floor(((s + 0.5) * cells.length) / 4)];
      const at = { x: ((c % N) / (N - 1) - 0.5) * W, z: (Math.floor(c / N) / (N - 1) - 0.5) * W };
      const time = (steered) => {
        const w = createWorld(base.terrain), r = addRiver(w, 'a', at), b = createBot(w, r, 0.9);
        for (let k = 0; k < TICK_HZ * 400 && !r.finished; k++) step(w, new Map([['a', steered ? botSteer(w, b) : 0]]));
        return r.finished ? r.finishTick / TICK_HZ : 400;
      };
      const tb = time(true), tp = time(false);
      runs++; botT += tb; passiveT += tp;
      if (tb < tp) wins++;
    }
  }
  assert.ok(wins >= runs * 0.65 && botT < passiveT, `bots faster in ${wins}/${runs}, mean ${(botT / runs) | 0} s vs ${(passiveT / runs) | 0} s`);
});

test('drop: a drop lands right where it crosses the start line: no jump, steering moves it, the line is fair', async () => {
  const { startLine, pastLine, cellIndex } = await import('../../src/shared/river.js');
  const w = createWorld(rolled(2));
  const random = TUNE.dropRandom; TUNE.dropRandom = null; // fixed starts: this compares landings against each other
  for (const id of ['a', 'b', 'c']) addRiver(w, id, undefined, { drop: true });
  TUNE.dropRandom = random;
  const line = startLine(w), at = {}, jump = {};
  for (let k = 0; k < TUNE.dropTicks * 3 && w.rivers.some((r) => r.dropping); k++) {
    const before = w.rivers.map((r) => [r.x, r.z]);
    step(w, new Map([['a', { s: k < 40 ? -1 : 0, f: 1 }], ['b', { s: 0, f: -1 }]]));
    for (const e of w.events.splice(0)) if (e.type === 'land') {
      const r = w.rivers[e.river];
      at[r.id] = { x: r.x, z: r.z, born: r.born, tick: e.tick };
      jump[r.id] = Math.hypot(r.x - before[e.river][0], r.z - before[e.river][1]);
    }
  }
  for (const r of w.rivers) {
    assert.equal(r.dropping, 0, `${r.id} never landed`);
    assert.ok(jump[r.id] <= TUNE.glideSpeed * 1.8 / 20 + 1, `${r.id} jumped ${jump[r.id]} m at touchdown`);
    assert.ok(pastLine(w, at[r.id].x, at[r.id].z), `${r.id} landed short of the line`);
    assert.equal(at[r.id].born, at[r.id].tick, 'grace should count from touchdown');
    const reach = w.toBeach[cellIndex(w.terrain, at[r.id].x, at[r.id].z)];
    assert.ok(Math.abs(reach - line.L) <= line.L * 0.01, `${r.id} landed ${(reach - line.L) | 0} m off the line's distance`);
  }
  // Down is Dash (it was float): dashing (b) lands sooner than steady (c). Steering moves the landing.
  assert.ok(at.b.tick < at.c.tick - 10, `dashing ${at.b.tick} vs steady ${at.c.tick}`);
  assert.ok(Math.hypot(at.a.x - at.c.x, at.a.z - at.c.z) > 1000, 'steering barely moved the landing');
});

test('drop: a rain cloud drains equally into every river inside, and shrinks', async () => {
  const { skyClouds } = await import('../../src/shared/river.js');
  const w = createWorld(rolled(2));
  const a = addRiver(w, 'a', undefined, { drop: true }), b = addRiver(w, 'b', undefined, { drop: true });
  const c = skyClouds(w)[0];
  for (const r of [a, b]) Object.assign(r, { x: c.x, z: c.z, alt: c.alt + 5 });
  const va = a.volume, vb = b.volume, water = c.water, r0 = c.radius, alt = c.alt;
  step(w, new Map());
  const ga = a.volume - va, gb = b.volume - vb;
  assert.ok(ga > 0 && Math.abs(ga - gb) < 1, `shares ${ga} and ${gb}`);
  assert.ok(Math.abs(water - c.water - ga - gb) < 1, 'the water did not add up');
  assert.ok(c.radius < r0 && c.alt >= alt, 'did not shrink (or sank)');
});

test('drop: with bots, every drop reaches the line within the course and nobody is dragged', async () => {
  const { createBot, botSteer } = await import('../../src/shared/bot.js');
  const { pastLine } = await import('../../src/shared/river.js');
  const w = createWorld(islands.get(1));
  for (let i = 0; i < 12; i++) addRiver(w, `b${String(i).padStart(2, '0')}`, undefined, { drop: true });
  const bots = w.rivers.map((r) => createBot(w, r));
  let worst = 0;
  for (let k = 0; k < TUNE.dropTicks * 3 && w.rivers.some((r) => r.dropping); k++) {
    const before = w.rivers.map((r) => ({ x: r.x, z: r.z, dropping: r.dropping, k: Math.hypot(r.kx ?? 0, r.kz ?? 0), dash: r.dashT > 0 }));
    step(w, new Map(bots.map((b, i) => [b.river.id, i % 3 ? botSteer(w, b) : { s: 1, f: 1 }])));
    // A dash doubles the glide on top of everything else (it sits outside the 2.2x cap), so a dashing drop's move
    // is measured against twice the limit: a dash inside a bump's burst is fast, not dragged.
    w.rivers.forEach((r, i) => { if (before[i].dropping) worst = Math.max(worst, (Math.hypot(r.x - before[i].x, r.z - before[i].z) - before[i].k / 20) / (before[i].dash || r.dashT > 0 ? 1 + TUNE.dashBoost : 1)); });
  }
  assert.ok(w.rivers.every((r) => !r.dropping), 'someone never landed');
  assert.ok(w.rivers.every((r) => pastLine(w, r.path[0].x, r.path[0].z)), 'a drop landed off the line');
  // (A full dive glides at up to 2.2x, a slipstream adds draftBoost, a drop just hit darts bumpBurst faster;
  // sliding down a narrowing lane wall moves diagonally on top: allow 40% more.)
  assert.ok(worst <= (TUNE.glideSpeed * 2.2 * (1 + TUNE.draftBoost) * (1 + TUNE.bumpBurst) / 20) * 1.4 + 1, `a drop moved ${worst.toFixed(0)} m in a tick: dragged`);
});

test('drop: a ram (a dash into another drop) goes to whoever hits with more momentum: the loser spills ramTake of its water, the winner soaks most of it up', async () => {
  const { rollIsland } = await import('../../src/shared/river.js');
  const w = rollIsland(5, 2).world;
  const a = addRiver(w, 'a', undefined, { drop: true }), b = addRiver(w, 'b', undefined, { drop: true });
  Object.assign(a, { dx: 1, dz: 0 });
  Object.assign(b, { x: a.x + 500, z: a.z, alt: a.alt, dx: 0, dz: 1 }); // a rams b, which crosses slowly
  a.fallT = b.fallT = TUNE.dropCalm; // past the opening shot
  const va = a.volume, vb = b.volume, sky = w.sky ?? 0;
  let bumped = null;
  for (let k = 0; k < 60 && !bumped; k++) {
    step(w, new Map([['a', { s: 0, f: k % 20 ? 0 : -1, g: 1 }], ['b', { s: 0, f: 0, g: -1 }]])); // a dashes (down) into b
    bumped = w.events.splice(0).find((e) => e.type === 'bump');
  }
  assert.ok(bumped, 'no bump');
  assert.ok(Math.abs((vb - b.volume) / vb - TUNE.ramTake) < 0.02, `the rammed lost ${((vb - b.volume) / vb).toFixed(3)} of its water, want ${TUNE.ramTake}`);
  assert.ok(a.volume > va && b.volume < vb, `rammer ${a.volume - va}, rammed ${b.volume - vb}`);
  const spilled = (va + vb) - (a.volume + b.volume);
  assert.ok(Math.abs((w.sky - sky) - spilled) < 1e-6 * va, 'what was spilled did not go to the sky');
  assert.ok(Math.hypot(b.kx, b.kz) > 0, 'not knocked');
});

test('drop: a ram never takes a drop below ramFloor of the starting water, and the knockout floor counts from landing', async () => {
  const { rollIsland, knockoutFloor } = await import('../../src/shared/river.js');
  const w = rollIsland(5, 2).world;
  const a = addRiver(w, 'a', undefined, { drop: true }), b = addRiver(w, 'b', undefined, { drop: true });
  Object.assign(a, { dx: 1, dz: 0 });
  Object.assign(b, { x: a.x + 500, z: a.z, alt: a.alt, dx: 0, dz: 1 });
  a.fallT = b.fallT = TUNE.dropCalm;
  const floor = TUNE.ramFloor * TUNE.startVolume;
  b.volume = floor * 1.05; b.peak = TUNE.startVolume * 1.6; // b caught a cloud, then lost most of it to rams
  let bumped = null;
  for (let k = 0; k < 60 && !bumped; k++) {
    step(w, new Map([['a', { s: 0, f: k % 20 ? 0 : -1, g: 1 }], ['b', { s: 0, f: 0, g: -1 }]]));
    bumped = w.events.splice(0).find((e) => e.type === 'bump');
  }
  assert.ok(bumped, 'no bump');
  assert.ok(b.volume >= floor - 1, `rammed to ${Math.round(b.volume)} L, under the ram floor ${floor} L`);
  assert.ok(b.volume < floor * 1.05, 'the ram took nothing at all above the floor');
  b.peak = TUNE.startVolume * 1.6;
  for (let k = 0; k < 4000 && b.dropping; k++) step(w, new Map([['a', { s: 0, f: 0, g: 1 }], ['b', { s: 0, f: 0, g: 1 }]]));
  assert.ok(!b.dropping, 'b never landed');
  assert.ok(b.volume >= knockoutFloor(b), `landed under its own knockout floor: ${Math.round(b.volume)} < ${Math.round(knockoutFloor(b))}`);
});

test('drop: a dive trades height for speed, and letting go bleeds the speed back into some height (a bird\'s dive)', () => {
  const make = () => { const w = rollIsland(5, 2).world; const r = addRiver(w, 'a', undefined, { drop: true }); r.fallT = TUNE.dropCalm; return { w, r }; };
  const a = make(), b = make();
  for (let k = 0; k < 40; k++) { step(a.w, new Map([['a', { s: 0, f: 1, g: 1 }]])); step(b.w, new Map([['a', { s: 0, f: 0, g: 1 }]])); }
  assert.ok(a.r.diveV > 20, `diving should add speed: ${a.r.diveV}`);
  assert.ok(a.r.glideV > b.r.glideV * 1.15, `diver ${a.r.glideV.toFixed(0)} m/s vs glider ${b.r.glideV.toFixed(0)} m/s`);
  assert.ok(a.r.alt < b.r.alt, 'the diver should be lower');
  const v0 = a.r.diveV, alt0 = a.r.alt, steady = TUNE.dropAlt / TUNE.dropTicks;
  for (let k = 0; k < 20; k++) step(a.w, new Map([['a', { s: 0, f: 0, g: 1 }]]));
  // The bleed is TUNE.diveBleed a tick (eased for the swoop, ea8b20c): 20 ticks keep at most that share, with slack.
  assert.ok(a.r.diveV < v0 * Math.pow(1 - TUNE.diveBleed, 20) * 1.02, `the dive speed should bleed off once released: ${a.r.diveV.toFixed(1)} of ${v0.toFixed(1)}`);
  assert.ok(a.r.alt > alt0 - 20 * steady, 'the pull-out should give some height back');
});

test('drop: a drop flying close behind another at its height glides faster (slipstream), one beside it does not', () => {
  const lane0 = TUNE.laneEntry; TUNE.laneEntry = 1.25; // a wide lane: this tests the slipstream, not the cone's walls
  const w = rollIsland(5, 2).world;
  const a = addRiver(w, 'a', undefined, { drop: true }), b = addRiver(w, 'b', undefined, { drop: true });
  const c = addRiver(w, 'c', undefined, { drop: true });
  TUNE.laneEntry = lane0;
  Object.assign(a, { dx: 1, dz: 0 });
  Object.assign(b, { x: a.x + 300, z: a.z, alt: a.alt, dx: 1, dz: 0 }); // b is 300 m ahead of a
  Object.assign(c, { x: a.x, z: a.z + 2000, alt: a.alt, dx: 1, dz: 0 }); // c flies alone, off to the side
  const ax0 = a.x, cx0 = c.x;
  const inp = () => new Map([['a', { s: 0, f: 0, g: 1 }], ['b', { s: 0, f: 0, g: 1 }], ['c', { s: 0, f: 0, g: 1 }]]);
  step(w, inp());
  const firstGain = (a.x - ax0) / (c.x - cx0);
  assert.ok(firstGain < 1 + TUNE.draftBoost / 2, `the slipstream should build, not switch on (first tick x${firstGain.toFixed(3)})`);
  for (let k = 1; k < 60; k++) step(w, inp());
  assert.ok(a.draft && !c.draft, 'slipstream flags wrong');
  assert.ok(a.x - ax0 > (c.x - cx0) * 1.05, `drafting ${(a.x - ax0).toFixed(0)} m vs alone ${(c.x - cx0).toFixed(0)} m`);
});

test('drop: no bumps during the opening shot (TUNE.dropCalm), then bumps as usual', () => {
  const w = rollIsland(5, 2).world;
  const a = addRiver(w, 'a', undefined, { drop: true }), b = addRiver(w, 'b', undefined, { drop: true });
  Object.assign(a, { dx: 1, dz: 0 });
  Object.assign(b, { x: a.x + 200, z: a.z, alt: a.alt, dx: -1, dz: 0 }); // head-on, already touching
  const go = new Map([['a', { s: 0, f: -1, g: 1 }], ['b', { s: 0, f: 0, g: 1 }]]); // a dashes: a ram
  step(w, go);
  assert.ok(!w.events.some((e) => e.type === 'bump'), 'bumped during the opening shot');
  for (const r of [a, b]) r.fallT = TUNE.dropCalm;
  // Crossing without a dash is no bump (TUNE.ramOnly, owner 2026-11-17: bumping should be a choice, not an accident).
  Object.assign(b, { x: a.x + 200, z: a.z, alt: a.alt, dx: -1, dz: 0 });
  a.dashT = 0; w.events.length = 0; step(w, new Map([['a', { s: 0, f: 0, g: 1 }], ['b', { s: 0, f: 0, g: 1 }]]));
  assert.ok(!w.events.some((e) => e.type === 'bump'), 'drops that only crossed bumped');
  Object.assign(b, { x: a.x + 200, z: a.z, alt: a.alt, dx: -1, dz: 0 });
  a.dashAt = 0; w.events.length = 0; step(w, go);
  assert.ok(w.events.some((e) => e.type === 'bump'), 'no ram after the opening shot');
});

test('drop: after a bump the drop hit darts away and the hitter is checked', () => {
  const w = rollIsland(5, 2).world;
  const a = addRiver(w, 'a', undefined, { drop: true }), b = addRiver(w, 'b', undefined, { drop: true });
  const ax = w.terrain.axis.x, az = w.terrain.axis.y; // fly along the slope: headings over 60 deg off it are turned back
  Object.assign(a, { dx: ax, dz: az, fallT: TUNE.dropCalm });
  Object.assign(b, { x: a.x + ax * 300, z: a.z + az * 300, alt: a.alt, dx: ax, dz: az, fallT: TUNE.dropCalm }); // a rams b from behind: b throttles right back
  let bump = null;
  for (let k = 0; k < 20 && !bump; k++) { step(w, new Map([['a', { s: 0, f: k ? 0 : -1, g: 1 }], ['b', { s: 0, f: 0, g: -1 }]])); bump = w.events.splice(0).find((e) => e.type === 'bump'); } // a dashes into b
  assert.ok(bump, 'no bump');
  assert.equal(bump.hitter, a.idx, 'the rammer is the hitter');
  assert.ok(a.recoilT > 0 && b.burstT > 0, 'no recoil or burst');
  assert.equal(b.hitBy.id, 'a');
});

// Owner, 2026-11-09: no river may travel behind the start line. Aim every
// river straight up the slope at full speed with Gouge's boost and steer it
// uphill for 20 s: none ever stands behind the line.
test('no river goes back behind the start line, even aimed uphill with a boost', () => {
  const { world: w } = rollIsland(7, 12);
  const line = startLine(w), n = w.terrain.size, ws = w.terrain.worldSize;
  for (let i = 0; i < 12; i++) {
    const c = line.cells[Math.floor((i + 0.5) * line.cells.length / 12)];
    addRiver(w, `u${i}`, { x: ((c % n) / (n - 1) - 0.5) * ws, z: (Math.floor(c / n) / (n - 1) - 0.5) * ws });
  }
  const ax = w.terrain.axis.x, az = w.terrain.axis.y;
  for (let k = 0; k < 20 * TICK_HZ; k++) {
    for (const r of w.rivers) Object.assign(r, { dx: -ax, dz: -az, speed: TUNE.maxSpeed, volume: Math.max(r.volume, 4e6), gougeAt: 0, surgeAt: 0 });
    step(w, new Map(w.rivers.map((r) => [r.id, { s: 0, k: 1, u: k % 2 }])));
    for (const r of w.rivers) if (isRacing(r)) assert.ok(!behindLine(w, r.x, r.z), `${r.id} behind the line at tick ${w.tick}`);
  }
});

// Far behind the leader, Surge unlocks whatever the river's size (TUNE.tailUnlock).
test('Surge unlocks at volume only: a river far behind the leader does not get it early', () => {
  // Owner, 2026-11-16: the same threshold for every river; no catch-up or landing unlock.
  const { world: w } = rollIsland(7, 2);
  const line = startLine(w), n = w.terrain.size, ws = w.terrain.worldSize, at = (c) => ({ x: ((c % n) / (n - 1) - 0.5) * ws, z: (Math.floor(c / n) / (n - 1) - 0.5) * ws });
  let ahead = -1;
  for (let k = 0; k < n * n; k++) if (w.toBeach[k] > 0 && w.toBeach[k] < line.L - 5000 && w.lakeOf[k] < 0 && (ahead < 0 || w.toBeach[k] > w.toBeach[ahead])) ahead = k;
  const lead = addRiver(w, 'lead', at(ahead)), tail = addRiver(w, 'tail', at(line.cells[line.cells.length >> 1]));
  assert.ok(tail.volume < TUNE.surgeUnlock);
  step(w, new Map());
  assert.ok(!tail.surgeOn, 'the far-behind river got Surge before it was big enough');
  tail.volume = TUNE.surgeUnlock * 1.01;
  step(w, new Map());
  assert.ok(tail.surgeOn, 'a river at the unlock volume should have Surge');
});

// The cone: everyone starts together in the lane's narrow mouth (jittered inside it), the same on every machine.
test('drop: starts are jittered and repeatable', () => {
  const make = () => { const w = rollIsland(5, 4).world; for (const id of ['p', 'q', 'r', 's']) addRiver(w, id, undefined, { drop: true }); return w.rivers.map((r) => [r.x, r.z, r.alt]); };
  const one = make(), two = make();
  assert.deepEqual(one, two, 'not repeatable');
  assert.ok(new Set(one.map((p) => Math.round(p[0]))).size > 1, 'every drop starts on the same spot');
});
