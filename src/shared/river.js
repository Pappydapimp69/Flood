// River simulation. Authoritative, fixed-tick, shared by client and server.
// Rules: no transcendental Math; integer steering input; render never writes here.

import { SEA_LEVEL, downhill, findLakes, MinHeap, generateIsland } from './terrain.js';
import { stream } from './rng.js';
import { plantForest } from './forest.js';

export const TICK_HZ = 20;
export const DT = 1 / TICK_HZ;

export const TUNE = {
  turnStep: 0.06, // radians per tick at full steer, at starting size
  turnEase: 0.3, // share of the way a landed river's turn moves to the stick each tick (about 7 ticks to near full)
  minSpeed: 18, // m/s, water always creeps
  landCarry: 0.8, // share of the drop's glide speed the river keeps on landing (was none: landing was a hard brake)
  baseSpeed: 55, // m/s on level ground at starting size
  slopeSpeed: 1800, // m/s lost per unit of uphill slope (climbing)
  // Downhill, speed levels off instead of rising with steepness (T181, owner
  // 2026-11-06): extra speed = satSpeed * (1 - e^(-slope / satSlope)).
  satSpeed: 90, satSlope: 0.015,
  // Every momentum loss a landed river takes is 10% less than it was (owner, 2026-11-16): climbs, slowing, forest,
  // trees felled, lava and being blocked.
  climbDrag: 0.027, // share of speed a climb takes per tick at a 5% rise, boosted or not (was 0.03)
  maxSpeed: 240,
  speedEase: 0.2, // share of the way to target speed per tick, at starting size, speeding up (was 0.12: regaining speed felt slow)...
  excessHalf: 3.5, // s: downhill, speed above the slope's fades with this half-life x weight (2026-11-30)
  weightPer: 1.4, // weight = 1.4 x water / start - 0.4, at least 1 (see weightOf)
  slowEase: 0.027, // (was 0.03) ...and slowing down (divided by size): carried speed halves in about 1.1 s, not 0.27 s
  climb: 1.5, // metres any head can rise over before it is blocked, before its head height
  headPerSize: 2, // metres the water stands at the head per unit of size: what it can push over
  headLook: 150,
  climbSpeed: 40, // m/s: below this a head aimed uphill can't run up the slope // metres ahead a rise is judged against the head // metres the head may sit above the lowest point it has reached
  bankCut: 1.5, // metres a head on a lake cuts into the bank it's pushing on, per tick, times size
  // (fast: with lakes full, a slow cut held heads against banks for a quarter of their slow time)
  cutMax: 40, // metres above the lake, times size: the highest rim a head can cut through
  cutTicks: 120, // a bank still not cut through after 6 s: make for the lake's lowest exit
  pool: 0.15, // metres a stuck head's water rises per tick, times size: the hollow fills, then spills
  slideMin: 0.15,
  flatSlope: 0.004, // below this the ground counts as flat: follow the fill's route out
  fallSlope: 0.04, // slope (m per m) at which the fall line pulls the water at full strength
  fallDrift: 0.15, // aimed downhill or across: how much the slope pulls the water down
  fallUphill: 0.6, // aimed uphill: how much it pulls the water down once the uphill part is gone // heading share along the contour needed to slide past a slope
  width: 110, // channel width at starting size, metres
  depth: 7, // channel depth at starting size, metres
  maxWidth: 420,
  // Mass. Volume is in litres; size = (volume / start) ^ 1/4. More mass: more
  // momentum (slower to speed up, slow down and turn), faster flow, deeper cuts.
  startVolume: 500_000,
  trickle: 25, // litres gained per metre of trail, every metre alike (owner, 2026-11-14: was x(1 + length / 4000),
  // which grew every river with time alone, and with the carving cost below it still would have)
  // Carving costs water (owner, 2026-11-14): the head pays for every metre it moves, as litres per square
  // metre of the channel it cuts there (width times depth, uncapped: size squared, faster deeper). A river
  // that only flows settles where the trickle pays for its carving (3 seeds x 12 bots: median water at the end
  // 4.1M L -> 1.3M, largest 6.6M -> 3.0M, at 0.008); lakes, clouds, storms
  // and rivals' water are what grow it past that. Paid on every metre, old beds too, so riding one is no free lunch.
  carveCost: 0.008,
  speedPerSize: 0.1, // speed multiplier gained per unit of size above 1: twice the size, +10% (real rivers barely speed up as they grow: T175, owner 2026-11-06)
  // Lakes are reservoirs. They hold still until water flows in: every river
  // pouring in raises the level (its own volume holds while its head is in).
  // A river leaving cuts an outlet as deep as its head; water over that lip
  // drains out to it (weir law, head^1.5, times outlet width) and erodes the
  // outlet deeper, slower as it deepens. Above its rim a lake spills into an
  // ownerless channel that dries up once the level drops back.
  lakeBase: 120_000, // capacity of any lake, litres...
  lakePerCell: 25_000, // ...plus this per lake cell...
  lakeCellCap: 400, // ...counting at most this many cells
  lakeStart: 0.95, // every lake starts this full
  discharge: 3000, // litres per tick a river delivers downstream, times size squared
  outletK: 3000, // litres per tick an outlet carries at 1 m of water over its lip, starting width
  erodeK: 0.002, // metres an outlet erodes per tick, per metre of water over its lip, times the river's size
  outletMax: 40, // metres: most water over a lip that counts
  outletDrain: 4, // (no longer used: pebble banks replaced this hard stop, 2026-11-13)
  // Lake banks are pebble (owner, 2026-11-13): an outlet is first cut to pebbleCut of the head's depth,
  // and wears down at pebbleWear of the rate turf would, so a drain deepens slowly instead of stopping
  // dead 4 m down. It can wear down to pebbleBed above the lake's bed, never into a hole.
  pebbleCut: 0.25, pebbleWear: 0.25, pebbleBed: 1,
  spillK: 4000, // litres per tick a lake spills at 1 m over its rim
  spillDepth: 2, // metres a spill cuts its channel (it never erodes)
  spillWidth: 50, // metres
  spillCells: 160, // longest spill channel, cells
  shallowWater: 0.3, // metres of standing water that count as under water (no digging)
  levelGlide: 0.99, // on level water or flats, carried speed fades this much per tick at starting size: halves in about 3.5 s (owner: it carried too long);
  // a bigger river fades slower, by its size (owner, 2026-11-13: more water, more momentum)
  joinShare: 0, // nothing taken at once on joining: only what flows out is added
  fullAt: 0.999, // a lake this full is level ground you flow across
  maxPoolTicks: 200, // guaranteed exit: after 10 s pooled, the basin tops up and spills
  trailErode: 0.0004, // metres a channel tile erodes per tick, per metre of water over it, times size...
  slopeErode: 0.04, // ...and once more for every this much slope (steep ground cuts canyons)
  trailPasses: 20, // ticks between outlet recuts
  headSpared: 4, // path points nearest the head that pulses don't erode
  stuckNet: 4, // metres: moved less than this in stuckTicks, it's stuck...
  stuckTicks: 6, // ...(0.3 s)...
  stuckWear: 0.5, // ...and wears the ground the way it's pushing down this many metres a tick, times size...
  stuckWearCells: 3, // ...this many cells out along its heading
  stuckWearMax: 40, // metres the ground can be worn down
  // A skill presses through (owner: skills are power and choice): blocked while boosted or surging, the head
  // holds its heading and wears the rise ahead down this many metres a tick, times size (Surge half), up to pressWearMax.
  pressWear: 4, pressWearMax: 90,
  beachRadius: 3000, // metres of coast either side of where the slope meets the sea: the one finish
  seaCurrent: 150, // m/s: the current that carries a river off the wrong coast along to the beach
  // Gouge, a skill: the head rears up and slams down, and for gougeBoost the
  // water can run over ground far higher than it normally can, uphill where
  // it's aimed, without the climb bleeding its speed. It never stops the head
  // (owner, 2026-11-03: no wind-up pause, so T188 is moot), and it spends water.
  gougeAdd: 1.5, // times base speed Gouge adds on top of the speed the head already has
  gougeFloor: 140, // ...and at least this many m/s for the whole boost, from a standstill too; climbs can't drain it below
  gougeGrow: 0.5, // size it adds for the boost (a taller, deeper head; gone when the boost ends)
  gougeBoost: 60, // ticks the boost lasts (3 s)
  gougeLift: 80, // metres higher than usual the head can pass over while boosted
  gougeRise: 2, // metres: a bot presses it only for a rise at least this far above what it can climb...
  gougeLook: 4, // ...within this many cells along its heading
  gougeShare: 0.1, // share of the river's volume each gouge spends...
  gougeMinCost: 80_000, // ...but never less than this many litres
  gougeKeep: 0.5, // share of the starting volume a river must keep after paying
  gougeCool: 240, // ticks from one gouge to the next (12 s; owner +1 s twice)
  cutRide: true, cutSpan: 2, rideTicks: 50, rideLeak: 0.002, ridePush: 1.2, // cuts vs rides (owner): span in channel widths; leak per tick; wave shove x base speed
  lakeJunctions: false, // waves end at lakes, shared over every outlet (off: 4 test races went 7.5 -> 4.5 finishes, first finish 97 -> 204 s)
  rockBelow: 1000, // the summit is rock down to this far below the start line: no erosion there (owner)
  gougeDeepen: 0.05, // each gouge deepens the river's whole channel by this share (owner, 2026-11-09)
  gougeSizeCost: false, // experiment: cost share x size (big rivers pay more)
  // Surge, the second skill: a short wind-up, then
  // a burst of speed on the flat; costs water, its own cooldown.
  surgeOn: true,
  surgeTicks: 40, // ticks of burst (2 s)
  surgeAdd: 2, // times base speed Surge adds on top of the speed the head already has
  surgeFloor: 110, // ...and at least this many m/s while it lasts
  // Share of volume each Surge spends (min gougeMinCost). The comment once said 0.08, but a second surgeShare key (the
  // pulse surge's) overrode it, so 1.5% is what has been played and measured; kept until the owner names the cost.
  surgeCost: 0.015,
  surgeCool: 180, // ticks from one surge to the next (9 s; owner +1 s)
  lakeCoolPer: 0.001, lakeCoolLitres: 10_000, lakeCoolMin: 0.25, // lakes are buffs: cooldowns 0.1% shorter per 10k L of lake water taken in (never under a quarter)
  // Skills unlock as a river grows (litres; once unlocked, kept), and share one
  // cooldown: using either restarts it for both, at the length of the one used.
  surgeUnlock: 600_000, // Surge, for every river alike (1.2M: bots got it 95 s into a 150 s race; the first lake or cloud now brings it)
  // Skills build up with weight (owner, 2026-11-13): the speed builds over skillBuild seconds for a river of
  // skillBuildAt litres, longer as it grows, by (size / that size)^1.5 (computed as q * sqrt q: no pow).
  // The full boost then runs its whole length, and the cooldown starts only once it ends.
  skillBuild: 1, skillBuildAt: 1_500_000,
  gougeUnlock: 800_000, // (1.5M: half the field never got it before the first finish)
  // Comeback experiments (off by default).
  stormAim: 'pack', // 'pack': storms blow in just ahead of the middle of the field; 'tail': over its back
  catchUp: 0, // extra trickle share for rivers more than catchUpGap behind the leader
  catchUpGap: 3000, // metres behind the leader that count as far behind
  tailUnlock: false, // (no longer used: Surge unlocks at volume only)
  massEase: 0.04, // share of the way a river's momentum moves to its new size each tick
  stallTicks: 20, stallMin: 30, stallNet: 0.35,
  routeHold: 10, // ticks a head keeps to the way out once it takes it
  pairHold: 20, // ticks a pair's water keeps running one way before it may turn round // moved over 30 m in 1 s but under 35% of it net: going nowhere
  routeDrop: 1.5, // metres a head following the fill route must fall before it goes back to its heading // path points nearest the head that don't erode // ticks to sweep a whole trail once (a slice of it each tick)
  // Dry basins: a few lakes start empty and must be filled by the rivers that
  // run into them before anyone can flow across.
  basins: 0, // no dry basins: every lake on the map is full
  basinMinCells: 15,
  basinMaxCells: 260,
  // The drop: every river falls for 30 s from high above the island, steering
  // (turn, and faster or slower) to choose where it lands. It lands on the
  // nearest cell of the start contour: every start is at the same elevation.
  dropTicks: 2400, // a fall at the steady rate lasts this long (120 s; was 1600 = 80 s, owner 2026-11-13: the descent lasts longer)...
  dropAlt: 6000, // metres above the start line's height at the start
  // The drop comes in like a comet: it starts this share of a steady glide's
  // run behind its start spot, so flying straight lands it there on time.
  cometRun: 1,
  // Drops start this much further back, at the same height, with the clouds where they were (owner, 2026-11-30: some
  // clouds sat too close and too low to reach; more time to survey the descent). 35 of 900 clouds on 30 islands
  // were out of reach with a full dive; at 3 km none.
  surveyBack: 3000,
  laneEntry: 1.25, // the descent lane's half-width where comets come in, as a share of the start line's half-span...
  laneEnd: 1 / 6, // ...and at the line (its middle sixth, about 2.5 km). (A cone, narrow in and wide at the line, was tried and removed, owner 2026-11-09.)
  // The start line: every course cell this far from the beach by water (the fair
  // cells' median), so wherever a drop crosses it, the race ahead is the same length.
  lineTol: 0.004, // share of that distance either side drawn as the line
  ceilSlope: 1.3, // highest a drop can be: this many metres up per metre still to go to the line
  floorGap: 60, // lowest: this far over the ground, easing to 0 in the last 1.5 km
  dropCloudShare: 0.49, // (0.375 until 2026-11-30: the 3 km pull-back left drops landing with 473k L, not 497k; x1.3 restores it) // (owner 2026-11-17: the clouds should mean more; at 0.104 in 24 clouds a drop landed with its start volume +-10% and cloud water predicted nothing; now 16 clouds of about 0.2 start volumes each: 20-26 of 72 bot drops land with Surge unlocked, none did before)
  dropCloudShareOld: 0.104, // (0.156 x 16/24 clouds) descent clouds hold this share of cloudWater (they gave far too much; 0.25 x 10/16 clouds)
  cloudSpread: 4500, // metres either side of the comet path the first clouds sit; they close in toward the start line
  diveRate: 1.6,
  // A bird's dive (owner, 2026-11-18; bs flood-155: height and speed are one store of energy): every metre a dive
  // drops beyond the steady fall adds diveGain m/s across the ground, up to diveMax; let go and the extra speed bleeds
  // off by diveBleed a tick, a share diveLift of it coming back as height (the pull-out), under the ceiling.
  diveGain: 1, diveMax: 100, diveBleed: 0.025, diveLift: 0.6,
  // A swoop (owner, 2026-11-18: the dive didn't swoop): the dive steepens as it is held (diveSteep of the base dive at
  // once, the rest over diveSteepTicks), and pulling out levels the drop while the dive's speed lasts (full at
  // pullFull m/s), so the path curves down and back up instead of kinking. Height won back is under what was dived.
  diveSteep: 0.6, diveSteepTicks: 30, pullFull: 40,
  // The dive is a meter, not a skill (owner, 2026-11-18): every drop gets diveMeter metres of dive below its glide,
  // fixed, never recharged, so diving for a low cloud, for speed or out of a ram's way spends one store. Half the drop.
  diveMeter: 3000,
  dropClear: 70, // metres a drop always keeps over the ground (and its trees) until the line: it is drawn 40 m+ across
  diveSpeed: 0, floatSpeed: 0.3, // diving only loses height, no ground speed (was 0.5: bots dived half the descent and outran players, owner 2026-11-09); // diving glides this much faster, floating this much slower // ...diving falls up to this much faster (about 12 s)...
  floatRate: 0.35, // (float is gone, owner 2026-11-12: down is Dash now; kept for old tuning notes)
  // Dash (owner, 2026-11-12, in place of float): down gives a burst across the ground, then recharges.
  dashBoost: 1, dashTicks: 40, dashCool: 120, // twice the glide for 2 s; ready again 4 s after it ends (owner, 2026-11-18; was 1 s and 5 s)
  // Rain clouds hang in the sky over the summits: fall through one and its
  // water is yours, a bigger start; each can only be taken once.
  skyClouds: 16, // (24 until 2026-11-17: fewer, bigger clouds, each a goal worth a detour; 12 left 35 s quiet stretches) // rain clouds along the comet path in (16 until the descent grew from 80 s to 120 s: as many per second, same total water) (was 10:
  // an engaged drop's longest quiet stretch 18 s, worst 29 s; now 13 s, worst 16 s, same total water)...
  cloudsNearP: 0.25, cloudsNearLo: 0.7, // clouds in the first quarter of the run sit at 0.7-0.95 of the steady fall's height, not 0.25-0.95
  cloudsRandom: true, // anywhere in the lane, any reachable height (owner); off: cloudsOnPath placement
  cloudsOnPath: true, // ...each at the height a steady fall passes it, so steering to one can reach it
  slopeClouds: 14, // ...and low rain clouds spread evenly down the slope, caught by flowing under them
  cloudRadius: 500, // metres across the sky...
  cloudDepth: 400, // ...and this far above or below its height
  cloudDrain: 50, // a drop cloud drains in this many ticks with a river inside, shared equally by all inside
  cloudLift: 0, // metres a drop cloud rises as it empties (none: clouds stay where you saw them) (lighter, it floats up into slower fallers' way)
  heavyFall: 0.5, // falling faster per unit of size gained from clouds...
  // Water cycle: the source pump replaces what a channel loses to evaporation and
  // seepage (so a river's volume holds), and those losses feed the sky and the ground.
  evapRate: 0.00015, // litres per tick per square metre of channel surface, into the sky
  seepRate: 0.0001, // litres per tick per square metre of channel bed, into the ground store
  stormMinWater: 5_000_000, // the sky builds a storm once it holds this much...
  stormMaxWater: 5_000_000, // ...carrying at most this much, rained out until it's empty
  cloudWater: [150_000, 450_000],
  slopeCloudAlt: 350, // metres above the ground a low slope cloud hangs
  glideSpeed: 130, // m/s across the ground while falling (owner 2026-11-14: start further back on the longer island, same 120 s: drops now start about 15 km behind the summits; was 95, before that 82.5, cut 25% from 110 on 2026-11-09) (stick all the way: x1.8, stick let go: x0.4)
  // Bumps between falling drops: touching (within bumpRadius across and
  // bumpDepth up or down) and closing, they knock each other off course and
  // both lose water to spray, the one hit harder (the lighter, or the one rammed) more.
  bumpRadius: 350, // metres (was 220: rams rarely landed)
  bumpDepth: 300, // metres of height
  dropRandom: { back: 0, alt: 0 }, // a 150 m jitter across around each drop's place; back / alt: shares of the run and height
  dropCalm: 90, // ticks at the start of a descent (the 4.5 s opening shot) when no drop can bump or be bumped
  // Slipstream: flying within draftLength behind another drop (draftWidth either
  // side, within bumpDepth of its height) glides draftBoost faster, past the stick's cap.
  draftLength: 600, draftWidth: 120, draftBoost: 0.2,
  boostBuild: 0.04, boostFade: 0.08, // dive / float build by this share a tick and fade by this (slipstream: 0.6x both)
  bumpKnock: 1.4, // knock speed per m/s of closing speed, shared by weight
  bumpDecay: 0.93, // knock left after each tick (a bump carries them well apart)
  bumpMin: 30, // (was 40, scaled with the 25% slower glide) m/s of closing speed below which drops just touch: no bump (the 110 m/s glide closes slower)
  bumpLoss: 0.02, // share of volume lost to a knock as fast as the base glide (head-on at full glide: about 4%)
  bumpLossMax: 0.08, // most of its volume a drop can lose to one bump
  bumpCool: 40, // ticks before the same two drops can bump again
  // Anti-bullying: the drop hit darts away (bumpBurst faster for bumpBurstTicks), the
  // hitter is checked (bumpRecoil of its glide for bumpRecoilTicks), so a chaser can't pin a drop.
  bumpBurst: 0.6, bumpBurstTicks: 10, bumpRecoil: 0.5, bumpRecoilTicks: 20,
  bumpTransfer: 0.85, // (0.7 before rams: a takedown should pay) // share of the loser's spill the winner of a bump soaks up (the rest goes to the sky)
  ramOnly: true, // drops bump only when one is dashing; dive out of its height to dodge
  ramTake: 0.15, // share of the loser's water a ram knocks loose; bumpTransfer of it goes to the winner
  // ...but never below this share of the starting water: at 30 rivers a drop rammed four or five times landed with as
  // little as 86k L, under the knockout floor, and was out at the first rival it met (alpha audit, 2026-11-28).
  ramFloor: 0.6,
  bumpSteal: true, // the side with more momentum into the hit wins it (Brain flood#E122: the winner must gain; dlist#E71: damage by momentum)
  bumpWinLoss: 0.15, // the winner still spills this share of what the loser does
  zoneSlack: 2400, // metres a falling drop may stray from the landing rings: wide enough to glide to another mountain's
  glideTurn: 0.045, // radians per tick while falling (52 deg/s; was 0.08 = 92 deg/s, twice what the drop camera
  // may turn without sickness, Brain T182: the view lagged 47 deg behind a 1 s turn and the drop swung across the screen)
  startElevation: 0.91, // starts ring each summit cone this far up its peak
  startTolerance: 0.006, // starts within ±0.6% of the peak's height of each other
  fairReach: 0.025, // and within ±2.5% of the same route length to the sea // +- share of the peak
  // Lava: a few flows down from the high ground. Water crossing lava boils off
  // and slows, and the lava it touches cools into a rock ridge.
  lavaFlows: 2,
  lavaLength: 70,
  steam: 0.006,
  steamFloor: 1.15,
  lavaSlow: 0.64, // (0.6: a 40% loss, now 36%)
  damHeight: 4,
  // Trees: what a river must be to knock a stand flat, and how tall a stand
  // stands to one that can't.
  treeBreak: 1.3,
  treeHeight: 14, // (no longer a rise: see forestDrag)
  forestDrag: 0.415, // (0.35: a 65% loss, now 58.5%) // a small river among trees runs at this share of its speed
  canyonBoost: 1.35, // water confined in a canyon (terrain.fast) runs this much faster: the lane worth steering for
  treeCost: 0.035, // share of its speed a head of size 1 loses per 100 m ploughed through forest its full width, divided by size
  // (owner, 2026-11-16: was 0.027 per tick, about 42% of its speed a second, so a fast river fell below treeBreak within
  // 2 s and was held; per 100 m, a 1 km stand costs a size-1 head about 30%; bs flood-130: forest runs about a third as
  // fast as a clear channel, which forestDrag keeps for a head too slow to break the trees)
  // A head breaks trees by force: size x speed / base speed >= treeBreak (a small fast head smashes through, a slow one is held up).
  // The heat front: from heatStart ticks (counted from the start of the drop)
  // a heat wave rolls down the mountain at heatSpeed m/s. It never touches a
  // river: the lakes behind it slowly dry out.
  heatStart: 600 + 20 * 50,
  heatSpeed: 155,
  heatEvery: 60, // every 3 s...
  heatDrop: 0.1, // ...each lake behind the front falls this many metres (a level drop, not litres: a
  // pond and a deep lake dry at the same rate, as real evaporation does; inflow still fills it)
  // Pulses: a river's water comes down its channel in waves. Every
  // pulseEvery ticks (more for bigger rivers) a pulse leaves the source with
  // the water gathered since the last; it runs down the channel at pulseSpeed
  // times the river's speed, eroding every stretch it passes, filling any low
  // lake on the way and losing a share wherever a rival has cut in, and the
  // river grows by what reaches its head.
  pulseEvery: [[3_000_000, 20], [8_000_000, 40], [Infinity, 60]], // [below this volume, ticks]
  pulseSpeed: 3,
  surge: 2.5, // a pulse reaching the head adds up to this many times base speed...
  pulseSurgeShare: 0.015, // ...the full surge once it brings this share of the river's volume...
  surgeCap: 1.6, // ...up to this many times its usual top speed
  surgeLift: 3, // metres a head running at base speed can carry up a rise (grows with speed squared)...
  surgeLiftMax: 40, // ...up to this
  surgeHop: 20, // metres more a surging head can top, whatever its speed: Surge carries you over a slight hill, Gouge over a real one
  // Storms: one at a time, from stormStart and then stormGap after each has
  // gone, a storm blows in from one side of the island ahead of the pack and
  // sweeps across to the other,
  // raining stormRain litres per tick into every river head under it and
  // filling every lake it passes over.
  stormStart: 600 + 20 * 40,
  stormGap: 20 * 12,
  stormRadius: 2500, // (map pass: a storm you can actually reach)
  stormRain: 9000,
  stormMax: 3, // storms in the sky at once
  stormLakeRain: 15, // litres per tick per lake cell for a lake under a storm
  stormSpan: 9000, // metres either side of the slope's centre line a storm starts and ends
  stormSpeed: [100, 150], // m/s a storm sweeps across the island...
  stormDrift: [15, 40], // ...while drifting this fast down the slope
  // Contact is a depth tug-of-war: the deeper water siphons the shallower.
  // (was 0.012 / 0.015: 12 bot races had 0 knockouts, 2026-11-09; see ADR 0007)
  siphonRate: 0.04,
  // Wet beds (owner, 2026-11-28): a rival's channel dug within wetTicks is wet and smooth (a worn bed is less rough
  // than fresh ground: Manning's n), so a head running in it goes up to wetBoost faster, fading as the bed dries.
  // Riding it still leaks water to its owner (rideLeak) and a deeper owner still drains you (channelDrain).
  wetTicks: 200, wetBoost: 0.15,
  // Silt (owner, 2026-11-28): a river carries siltKeep of the ground it digs, and can hold siltCarry metres of its own
  // channel's cross-section of it at siltSpeed (more fast, less slow: capacity goes with speed squared). Slowing below
  // what it carries, it drops the excess (siltRate of it a tick) as a bar across its channel siltBack path points
  // behind the head, up to siltBar metres high: sediment settles where the flow decelerates (Hjulström; Shields).
  // Lakes, the sea and the start's rock take none. A bar is ground to everyone, dug through like any.
  // River capture (owner, 2026-11-28): a cut through a rival's channel captureLead deeper than it runs (2.5 times as
  // deep) takes everything flowing down from the rival's source, all of it, for captureTicks (60 s; a junction shares
  // a part for 15 s): a stream diverted into its neighbour's bed (river capture). The captured river takes it back
  // early by cutting across its captor's channel anywhere, at any depth. (Held for good, 59 captures in two races saw
  // no recapture: the captured river is shallower by definition, starved, and was knocked out: 5 a race, not 2.)
  // (Owner, 2026-11-28: captured rivers lost too many pulses: the weakest tenth got 34% less pulse water. Now a capture
  // takes captureShare of the flow for 30 s, and a river whose capture has just ended can't be captured again for
  // captureImmune ticks.)
  // Replaced 2026-11-30 by crossings (owner: cutting is the attack between rivers of about equal size): the share a
  // deeper channel takes at a crossing is crossMax x lead / (lead + crossK), read every tick crossBack points upstream.
  // Battle tuning (owner, 2026-11-30: make it feel more like a battle), 16 bot races: 0.5 / 0.5 moved 14% of all
  // start water between rivers and drained 1.3-1.6 a race; 0.8 / 0.3 with channelDrain 0.06 moves 32-38% and drains 3.3.
  crossMax: 0.8, crossK: 0.3, crossBack: 3,
  // Lake cascades (owner, 2026-11-28): gouging out of a lake (Gouge running as you leave) breaks its bank. breachShare of its
  // water runs down its spill path as a wave at waveSpeed; every river within waveReach of the front as it passes
  // rides it (up to waveGift of the start's water out of the wave, carried at waveCarry x top speed for waveTicks). What
  // is left pours into the next lake down, and a lake overfilled past breachOver over its brim breaks too: the domino
  // of lakes in series (2024 Thame cascade, NHESS 26, 4131). The rest reaches the sea. Each lake breaks once a race.
  // (A broken lake downstream lets go only what overfills it, and a chain stops after breachChain: with every lake
  // giving half, one Gouge emptied 25 lakes in a row.)
  breachShare: 0.5, breachOver: 0.25, breachChain: 3, waveSpeed: 150, waveReach: 450, waveGift: 0.15, waveCarry: 1.3, waveTicks: 60,
  siltKeep: 0.08, siltCarry: 300, siltSpeed: 110, siltRate: 0.05, siltBar: 6, siltBack: 3,
  channelDrain: 0.06, // (0.012 until the 2026-11-30 battle tuning) // share of its water a second a head in a rival's live channel loses to the deeper side (docs/collisions.md)
  headCool: 60, // ticks (3 s) before the same two heads can collide again
  headKnock: 260, // m/s the shallower head is knocked apart at, fading...
  headKnockDecay: 0.85, // ...to this share each tick (about 85 m)
  headKnockDeep: 0.3, // the deeper head is knocked this share as hard
  siphonCap: 0.05,
  siphonDeadband: 0.05, // display only since 2026-11-30 (the 'even' band on name tags); the sim uses crossShare
  floor: 0.4, // below this share of the starting volume a river dries up and is out...
  floorPeak: 0.5, // ...or below this share of the most it has held (rivers outgrow a fixed floor fast)
  knockoutHandoff: true, // a river knocked out hands what's left to the river that drained it (T178)
  contactDepth: 1,
  liveTicks: 300, // a drained river's channel stays live this long, then it's a dry bed
  graceTicks: 100,
  gracePerRiver: 2,
  spawnGap: 600,
};

// Size from volume without transcendental Math: two square roots.
// Size is the cube root of relative volume, as for real water: eight times the
// water is twice the size. Newton's method from sqrt, a fixed number of steps,
// so every machine gets the same bits (no cbrt/pow).
// Ticks a skill's speed takes to build, for this river (see TUNE.skillBuild).
export function buildTicks(r) {
  const q = sizeOf(r.volume) / sizeOf(TUNE.skillBuildAt);
  return Math.max(1, Math.round(TICK_HZ * TUNE.skillBuild * q * Math.sqrt(q)));
}
const easeIn = (u) => u * u * (3 - 2 * u); // smooth start and finish

export function sizeOf(volume) {
  const v = Math.max(1e-9, volume / TUNE.startVolume);
  let x = v > 1 ? Math.sqrt(v) : 1;
  for (let i = 0; i < 12; i++) x = (2 * x + v / (x * x)) / 3;
  return x;
}

export function lakeGain(lake) {
  return TUNE.lakeBase + TUNE.lakePerCell * Math.min(lake.cells, TUNE.lakeCellCap);
}

// The game surface: filled terrain minus every carved channel.
// Rules a course changes from TUNE (docs/summit-rush.md). Summit Rush seats about 20 rivers on each valley
// head's ring, so starts sit closer; its landing lane stays the full width of the start line, so the drop picks
// the valley; and its spawn grace is capped, or 80 rivers would have no contact for a sixth of a two-minute race.
export const COURSE_RULES = { summit: { spawnGap: 250, graceMax: 140, startElevation: 0.7, dropScale: 0.6, fallRate: 2 } };
// Summit Rush (docs/summit-rush.md) has no single downhill direction: a peak in the middle, the sea all round.
export const isSummit = (world) => world.terrain.course === 'summit';
// Which way is forward at (x, z): down the ski slope's axis, or on the summit, this spot's own way to the sea
// (down the gradient of the water route's length), falling back to straight out from the peak.
export function courseDir(world, x, z) {
  const t = world.terrain;
  if (!isSummit(world)) return { x: t.axis.x, z: t.axis.y };
  const n = t.size, k = cellIndex(t, x, z), cx = k % n, cy = (k - cx) / n, tb = world.toBeach;
  const at = (xx, yy) => { const v = xx >= 0 && yy >= 0 && xx < n && yy < n ? tb[yy * n + xx] : Infinity; return v < 1e8 ? v : tb[k]; };
  let gx = 0, gz = 0;
  if (tb[k] < 1e8) for (const s2 of [1, 2]) { gx += at(cx - s2, cy) - at(cx + s2, cy); gz += at(cx, cy - s2) - at(cx, cy + s2); }
  let l = Math.sqrt(gx * gx + gz * gz);
  if (l < 1e-6) { gx = x - t.centre.x; gz = z - t.centre.z; l = Math.sqrt(gx * gx + gz * gz) || 1; }
  return { x: gx / l, z: gz / l };
}
export const rule = (world, key) => world.rules?.[key] ?? TUNE[key];

export function createWorld(terrain, { forest = true, lava = true, slide = false } = {}) {
  const n = terrain.size;
  // owner: which river last dug each cell. A river never feels its own channel
  // (it would sit at the bottom of its own trench and stall), only rivals'.
  const { label: lakeOf, lakes } = findLakes(terrain);
  const world = {
    terrain,
    rules: COURSE_RULES[terrain.course] ?? {},
    dropScale: COURSE_RULES[terrain.course]?.dropScale,
    dist: distanceToSea(terrain, downhill), // along the fill's downhill tree
    reach: descentDistance(terrain), // shortest route water can take to any sea (spawn fairness, forest lanes)
    ...(terrain.course === 'summit' ? anySea(terrain) : finishBeach(terrain)), // beach (sea cells that end the race), beachLand, seaNext, toBeach
    lakeOf, lakes,
    lakeCap: Float64Array.from(lakes, (l) => lakeGain(l)), // litres when full
    lakeVol: Float64Array.from(lakes, (l) => lakeGain(l) * TUNE.lakeStart), // litres now
    lakeFlow: new Float64Array(lakes.length), // litres of rivers' water poured in and not yet out again
    lakePending: new Float64Array(lakes.length), // litres arriving next tick (outlets and spills into lakes)
    spills: new Map(), // lake -> { path: [cells], flow, on }: overflow over the rim, owned by nobody
    waves: [], breached: new Set(), // lake cascades: waves running down spill paths; lakes that have broken
    lakeIn: new Float64Array(lakes.length), // litres per tick flowing in, last tick
    lakeOut: new Float64Array(lakes.length), // litres per tick flowing out, last tick
    lakeOutlet: lakeOutlets(terrain, lakeOf, lakes), // cell just past each lake's spill point
    ...lakeLevels(terrain, lakeOf, lakes), // lakeBrim, lakeBed: surface when full, lowest point
    events: [], // for presentation, see step()
    digs: [], // channel digs queued during a tick, applied together at its end
    storms: [], // { id, x, z, vx, vz, radius, until }: storms sweeping across the island
    pairs: new Map(), // 'id|id' -> { win, tick }: which way water last ran between a pair
    junctions: new Map(), // 'from|to' -> { from, to, until }: a cut channel's water flowing on into the cutter
    crossings: new Map(), // 'p|q' -> { p, q, ip, iq, made }: where two channels cross (the live depth contest)
    carve: new Float32Array(n * n), owner: new Int32Array(n * n).fill(-1), dugAt: new Int32Array(n * n), tick: 0, rivers: [], dirty: [],
  };
  world.lava = new Uint8Array(n * n); // 1 where lava flows
  world.cooled = []; // cells that turned from lava to rock, for presentation
  world.rock = new Float32Array(n * n); // metres of cooled rock on top of the ground
  world.silt = new Float32Array(n * n); // how much of rock[k] is silt a river dropped (drawn as sand, not cooled lava)
  world.basins = makeBasins(world);
  // The Landslide: Training's map, and every solo ski race (owner, 2026-11-16); it replaces the lava where it runs.
  if (terrain.course === 'slide' || (slide && terrain.along)) world.slide = makeSlide(world);
  if (lava && !world.slide) makeLava(world);
  if (forest) addForest(world);
  return world;
}

// The forest, planted once the island is settled (rerolls skip it).
export function addForest(world) {
  const band = spawnBand(world);
  ({ trees: world.trees, round: world.roundReach } = plantForest(world, band.ring, band.cells, TUNE.climb));
  world.felled = []; // cells whose trees a river knocked down, for presentation
  world.treeRock = Float32Array.from(world.rock, (v, k) => v + (world.trees[k] ? TUNE.treeHeight : 0)); // the ground as a small river feels it
  return world;
}

// Surface seen by river `self` (-1 = everyone's channels, for rendering).
// Each lake's surface when full (its brim, the fill level) and its lowest bed
// point. In between, the level is taken as linear in the water it holds.
function lakeLevels(t, lakeOf, lakes) {
  const lakeBrim = new Float64Array(lakes.length).fill(Infinity), lakeBed = new Float64Array(lakes.length).fill(Infinity);
  for (let k = 0; k < lakeOf.length; k++) {
    const l = lakeOf[k];
    if (l < 0) continue;
    if (t.filled[k] < lakeBrim[l]) lakeBrim[l] = t.filled[k];
    if (t.height[k] < lakeBed[l]) lakeBed[l] = t.height[k];
  }
  return { lakeBrim, lakeBed };
}

// Under standing water: a lake, or the shallow fringe around one (or any filled
// hollow) under the lake-depth threshold. Rivers don't dig or erode there; only
// the dry banks do.
export function underWater(world, k) {
  const t = world.terrain;
  return world.lakeOf[k] >= 0 || t.filled[k] - t.height[k] > TUNE.shallowWater;
}

// Water surface: bed when empty, rim when full, above the rim past full.
export function lakeLevel(world, lake) {
  return world.lakeBed[lake] + lakeSpan(world, lake) * (world.lakeVol[lake] / world.lakeCap[lake]);
}
const lakeSpan = (world, lake) => Math.max(0.5, world.lakeBrim[lake] - world.lakeBed[lake]);
// Litres a lake holds at a given surface level.
export const lakeVolAt = (world, lake, level) => Math.max(0, world.lakeCap[lake] * (level - world.lakeBed[lake]) / lakeSpan(world, lake));

// The cell each lake spills into: the first cell outside it on the fill's
// downhill tree, from the lowest-lying lake cell that drains out.
function lakeOutlets(t, lakeOf, lakes) {
  const out = new Int32Array(lakes.length).fill(-1), best = new Float64Array(lakes.length).fill(Infinity);
  for (let k = 0; k < lakeOf.length; k++) {
    const l = lakeOf[k];
    if (l < 0) continue;
    const d = downhill(t, k);
    if (d >= 0 && lakeOf[d] !== l && t.filled[k] < best[l]) { best[l] = t.filled[k]; out[l] = d; }
  }
  return out;
}

// Pick the dry basins: mid-size lakes, chosen by a seeded stream so every
// client and the server agree. Kept off spawn cells.
export function makeBasins(world) {
  const r = stream(world.terrain.seed, 'basins');
  const spawn = dropZone(world);
  const cands = world.lakes.filter((l) => l.cells >= TUNE.basinMinCells && l.cells <= TUNE.basinMaxCells && world.lakeOutlet[l.id] >= 0);
  const picked = [];
  while (picked.length < TUNE.basins && cands.length) {
    const l = cands.splice(Math.floor(r() * cands.length), 1)[0];
    let nearSpawn = false;
    for (let k = 0; k < world.lakeOf.length && !nearSpawn; k++) if (world.lakeOf[k] === l.id && spawn.has(k)) nearSpawn = true;
    if (nearSpawn) continue;
    picked.push(l.id);
    world.lakeVol[l.id] = 0;
  }
  return picked;
}

// Lava flows: from a few high cells, down the fill's downhill tree, three
// cells wide, stopping before lakes and low ground. Seeded, so all agree.
export function makeLava(world) {
  const t = world.terrain, n = t.size;
  const r = stream(t.seed, 'lava');
  let peak = 0;
  for (let i = 0; i < n * n; i++) if (t.height[i] > peak) peak = t.height[i];
  const spawn = dropZone(world);
  for (let f = 0; f < TUNE.lavaFlows; f++) {
    let c = -1;
    for (let tries = 0; tries < 400 && c < 0; tries++) {
      const k = Math.floor(r() * n * n);
      if (t.height[k] > peak * 0.7 && world.lakeOf[k] < 0 && !spawn.has(k)) c = k;
    }
    for (let step = 0; c >= 0 && step < TUNE.lavaLength; step++) {
      if (world.lakeOf[c] >= 0 || t.filled[c] < 150) break;
      const cx = c % n, cy = (c - cx) / n;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x < 1 || y < 1 || x >= n - 1 || y >= n - 1) continue;
        const k = y * n + x;
        if (world.lakeOf[k] < 0 && !spawn.has(k)) world.lava[k] = 1;
      }
      c = downhill(t, c);
    }
  }
}

export function surfaceAt(world, wx, wz, self = -1) {
  const t = world.terrain, n = t.size;
  const gx = (wx / t.worldSize + 0.5) * (n - 1);
  const gy = (wz / t.worldSize + 0.5) * (n - 1);
  const x0 = gx < 0 ? 0 : gx > n - 2 ? n - 2 : Math.floor(gx);
  const y0 = gy < 0 ? 0 : gy > n - 2 ? n - 2 : Math.floor(gy);
  const fx = Math.min(1, Math.max(0, gx - x0)), fy = Math.min(1, Math.max(0, gy - y0));
  const i = y0 * n + x0, f = t.filled, c = world.carve, o = world.owner;
  // A river doesn't feel its own channel, nor a rival's live water (crossing that
  // costs water instead, see resolveContacts); old dry beds are ordinary ground.
  const cv = (k) => (self >= 0 && o[k] >= 0 && (o[k] === self || isLive(world, k)) ? 0 : c[k]);
  // To a river too small to knock them down, a stand of trees is a rise.
  const rk = world.rock;
  const a = f[i] + rk[i] - cv(i), b = f[i + 1] + rk[i + 1] - cv(i + 1), d = f[i + n] + rk[i + n] - cv(i + n), e = f[i + n + 1] + rk[i + n + 1] - cv(i + n + 1);
  return (a + (b - a) * fx) + ((d + (e - d) * fx) - (a + (b - a) * fx)) * fy;
}

// Start contours: one round each of the three summits, every start at the
// same elevation (a share of the peak, within a small tolerance), on open
// ground, on the downhill side of its peak. Cached per world.
export function spawnBand(world) {
  if (world.band) return world.band;
  const t = world.terrain, n = t.size, h = t.height, ax = t.axis.x, ay = t.axis.y;
  const groups = [], ring = [];
  for (const top of t.summits) {
    const peak = h[top], tx = top % n, ty = (top - tx) / n;
    const d2 = (c, o) => ((c % n) - (o % n)) ** 2 + (Math.floor(c / n) - Math.floor(o / n)) ** 2;
    const ownSummit = (c) => t.summits.every((o) => o === top || d2(c, top) <= d2(c, o));
    const target = peak * rule(world, 'startElevation'), round = isSummit(world); // the summit's ring goes all the way round
    let tol = peak * TUNE.startTolerance, cells;
    do {
      // The summit's own slopes: everything connected to its top that stays
      // above the start contour.
      const near = new Uint8Array(n * n), queue = [top];
      near[top] = 1;
      cells = [];
      while (queue.length) {
        const c = queue.pop(), cx = c % n, cy = (c - cx) / n;
        if (Math.abs(h[c] - target) <= tol && t.filled[c] - h[c] < 0.5 && (round || (cx - tx) * ax + (cy - ty) * ay >= 0) && (!t.mask || t.mask[c]) && ownSummit(c)) cells.push(c); // never on the scenery; only this summit's own side (2026-11-30: the shallower funnel let a ring run onto a neighbour's slopes)
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const x = cx + dx, y = cy + dy;
          if (x < 8 || y < 8 || x >= n - 8 || y >= n - 8) continue;
          const k = y * n + x;
          if (!near[k] && h[k] >= target - tol) { near[k] = 1; queue.push(k); }
        }
      }
      tol *= 1.5;
    } while (cells.length < 40 && tol < peak * 0.02);
    cells.sort((a, b) => a - b);
    // Fair paths: of those, the ones as far from the sea as this summit's
    // median, by the shortest route water can take.
    const reach = world.reach;
    const sorted = cells.map((c) => reach[c]).sort((a, b) => a - b);
    const mid = sorted[sorted.length >> 1];
    groups.push(round ? cells : cells.filter((c) => Math.abs(reach[c] - mid) <= mid * TUNE.fairReach)); // the summit: every ravine is a choice
    ring.push(...cells);
  }
  const fair = groups.flat().sort((a, b) => a - b);
  // ring: the contours, which falling drops glide along; cells: their fair
  // spots, where they touch down; groups: those spots per summit.
  world.band = { target: h[t.summits[1] ?? t.summits[0]] * rule(world, 'startElevation'), cells: fair, wide: fair, groups, ring, top: t.summits[1] ?? t.summits[0] };
  return world.band;
}

// How many rivers the start rings can seat at least spawnGap apart (greedy, in
// index order), split evenly over the three summits. A map that can't seat
// everyone gets rerolled.
export function seats(world) {
  const t = world.terrain, n = t.size, gap2 = rule(world, 'spawnGap') ** 2;
  const per = spawnBand(world).groups.map((cells) => {
    const placed = [];
    for (const c of cells) {
      const x = ((c % n) / (n - 1) - 0.5) * t.worldSize, z = (Math.floor(c / n) / (n - 1) - 0.5) * t.worldSize;
      if (placed.every((p) => (p.x - x) ** 2 + (p.z - z) ** 2 >= gap2)) placed.push({ x, z });
    }
    return placed.length;
  });
  return Math.min(...per) * per.length;
}

// The island for a race: from `seed`, the next seed and the next until the
// summit ring seats every river. Returns the seed used and its fresh world.
export function rollIsland(seed, rivers, tries = 40, course, opts = {}) {
  let world;
  for (let i = 0; i < tries; i++, seed = (seed % 1_000_000) + 1) {
    world = createWorld(generateIsland(seed, course ? { course } : {}), { forest: false, ...opts });
    if (seats(world) >= rivers) break;
  }
  return { seed: world.terrain.seed, world: addForest(world) };
}

// Keyed by player id. Keeps clear of rivers already placed, so add rivers in
// a fixed order (sorted ids) when the result must be reproducible.
export function spawnPoint(world, id) {
  const t = world.terrain, n = t.size;
  const band = spawnBand(world);
  const r = stream(t.seed, `spawn:${id}`);
  const others = world.rivers.map((o) => o.spawn);
  // Rivers are dealt round the three summits in the order they're added.
  const cells = band.groups[world.rivers.length % band.groups.length];
  let best = null, bestGap = -1;
  for (let tries = 0; tries < 120; tries++) {
    const i = cells[Math.floor(r() * cells.length)];
    const p = { x: ((i % n) / (n - 1) - 0.5) * t.worldSize, z: (Math.floor(i / n) / (n - 1) - 0.5) * t.worldSize };
    let gap = Infinity;
    for (const o of others) gap = Math.min(gap, (o.x - p.x) ** 2 + (o.z - p.z) ** 2);
    if (gap >= rule(world, 'spawnGap') ** 2) return p;
    if (gap > bestGap) { bestGap = gap; best = p; }
  }
  return best;
}

// (world.dropScale shortens the descent for one world: the tutorial's is half as long.)
const cometRun = (world) => TUNE.cometRun * TUNE.glideSpeed * TUNE.dropTicks * DT * (world?.dropScale ?? 1);
// The height a drop's altitude counts from: the start line's (a comet flies
// over the scenery behind, so not the ground under it).
export const skyBase = (world) => spawnBand(world).target;

// opts.drop: start as a falling drop (the game); without it the river starts on
// the ground at once (tests and tools).
export function addRiver(world, id, at = spawnPoint(world, id), opts = {}) {
  const idx = world.rivers.length;
  const g = gradient(world, at.x, at.z, idx);
  const len = Math.sqrt(g.x * g.x + g.z * g.z) || 1;
  const river = {
    id,
    idx,
    x: at.x, z: at.z,
    spawn: { x: at.x, z: at.z }, // where it was placed (drops may land elsewhere)
    dx: -g.x / len, dz: -g.z / len,
    speed: TUNE.minSpeed,
    volume: TUNE.startVolume,
    size: 1,
    depth: TUNE.depth,
    lakes: 0, // lakes joined
    inflow: 0, // litres per tick arriving from lakes through your outlets
    via: new Map(), // lake -> { cell, e (metres eroded), born } for lakes you flowed through
    inLake: -1, // lake the head is in now
    pooled: -1, // lake the head is pooled in (below full), or -1
    pooledTicks: 0,
    low: Infinity, // lowest surface reached; water can't climb far above it
    ponded: 0, // metres the local pool has risen above the ground
    leftLake: -1, // the last lake the head left
    cut: 0, cutTicks: 0, cutAt: -1, cutLake: -1,
    stuck: false, stuckAt: 0, stuckX: 0, stuckZ: 0, // a head on a lake cutting its way out through a bank
    exitPath: null, exitStep: 0,
    gougeT: -1, // (unused since Gouge stopped pausing the head: always -1)
    surgeT: -1, surgeAt: 0, // Surge: ticks into it (wind-up then burst), or -1; tick it's ready again
    boost: 0, // ticks of Gouge's climb boost left
    gougeAt: 0, // tick the next gouge is ready
    pulses: [], // { s (metres down the path), i (next path point), amount, flow, every, erode, lakes passed }
    feeds: new Map(), // path index -> litres waiting to leave there with the next pulse
    pulseAt: 0, // tick the next pulse leaves
    exit: -1, // cell of the lake exit a blocked head on a lake is making for, or -1
    routeAt: -1e9,
    route: null, // level where the head was blocked: it's following the fill route out until it runs lower
    netAt: 0, netX: 0, netZ: 0, netT: 0, // where it was a moment ago, to tell going nowhere from flowing
    travelled: 0,
    finished: false,
    finishTick: -1,
    out: null, // { by, tick } once drained below the floor by a rival
    born: world.tick,
    dropping: opts.drop ? TUNE.dropTicks : 0, // ticks of fall left
    claim: -1, // the start cell a falling drop will touch down on, once chosen
    alt: opts.drop ? TUNE.dropAlt : 0, // metres above the ground while falling
    path: [],
  };
  world.rivers.push(river);
  if (!river.dropping) {
    pushPathPoint(world, river);
    applyDigs(world);
  } else if (isSummit(world)) {
    // Summit Rush: comets come down from straight above the peak, from every side, over the start ring.
    const t = world.terrain, rng = stream(t.seed, `drop-start:${id}`), band = spawnBand(world), n = t.size;
    const c = band.ring[Math.floor(rng() * band.ring.length)];
    const px = ((c % n) / (n - 1) - 0.5) * t.worldSize, pz = (Math.floor(c / n) / (n - 1) - 0.5) * t.worldSize;
    const ox = px - t.centre.x, oz = pz - t.centre.z, ol = Math.hypot(ox, oz) || 1;
    river.x = t.centre.x + ox * (0.4 + 0.5 * rng()); river.z = t.centre.z + oz * (0.4 + 0.5 * rng());
    river.dx = ox / ol; river.dz = oz / ol; // facing out, toward its own side of the mountain
    river.alt = TUNE.dropAlt * (world.dropScale ?? 1) * (0.9 + 0.2 * rng());
  } else {
    // Start the fall heading down the slope: drops that don't steer fall
    // side by side and keep apart, instead of all closing on one spot.
    river.dx = world.terrain.axis.x; river.dz = world.terrain.axis.y;
    // A comet: it comes in from behind the mountains, a steady glide's run
    // back from its start spot, so flying straight brings it down there.
    // It starts a glide's run straight back from the stretch of the start line
    // ahead of its spot, so flying straight brings every drop down in the same time.
    const run = cometRun(world), t = world.terrain, n = t.size, ax = river.dx, az = river.dz;
    const lat = (x, z) => -x * az + z * ax, v0 = lat(at.x, at.z);
    let best = -1, bd = Infinity;
    for (const k of startLine(world).cells) {
      const kx = ((k % n) / (n - 1) - 0.5) * t.worldSize, kz = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize, d = Math.abs(lat(kx, kz) - v0);
      if (d < bd || (d === bd && k < best)) { bd = d; best = k; }
    }
    const bx = best >= 0 ? ((best % n) / (n - 1) - 0.5) * t.worldSize : at.x, bz = best >= 0 ? (Math.floor(best / n) / (n - 1) - 0.5) * t.worldSize : at.z;
    const back = run + TUNE.surveyBack * (world.dropScale ?? 1); // clouds keep to cometRun; the start sits further back
    river.x = bx - ax * back; river.z = bz - az * back;
    if (TUNE.dropRandom) {
      // Random starts (owner, 2026-11-09): anywhere across the lane's mouth, a little nearer or
      // farther back, higher or lower. Seeded by the island and the river, so every machine agrees.
      const rng = stream(t.seed, `drop-start:${id}`), lane = descentLane(world);
      const u = (river.x * ax + river.z * az) - run * TUNE.dropRandom.back * (rng() * 2 - 1);
      const side = lat(river.x, river.z) + 150 * (rng() * 2 - 1); // a jitter around its own place
      river.x = ax * u - az * side; river.z = az * u + ax * side;
      river.alt = TUNE.dropAlt * (1 + TUNE.dropRandom.alt * (rng() * 2 - 1));
    }
  }
  return river;
}

// While falling: turn, and hurry (+1) or slow (-1) the glide, anywhere over the map.
// steer turns, fwd hurries (+1) or slows (-1) the fall, g glides faster or slower across the ground.
function glide(world, r, steer, fwd, g = 0) {
  if (isSummit(world)) return summitGlide(world, r, steer, fwd, g);
  if (steer) {
    // A comet keeps coming in: at most 60 degrees off straight down the slope (was 70: held there with no
    // dive boost it crept in at a third of its speed). Turning further
    // from downhill eases off from 45 degrees instead of stopping dead at the limit (it read as
    // the stick doing nothing a quarter of the time); turning back is always full rate.
    const ax0 = world.terrain.axis.x, az0 = world.terrain.axis.y, cosNow = r.dx * ax0 + r.dz * az0;
    const a0 = (TUNE.glideTurn * -steer) / Math.max(1, r.size); // heavier turns slower
    const away = (r.dx + r.dz * a0) * ax0 + (r.dz - r.dx * a0) * az0 < cosNow; // this turn takes it further from downhill
    const a = a0 * (away ? Math.max(0.15, Math.min(1, (cosNow - 0.5) / (0.707 - 0.5))) : 1);
    const dx = r.dx + r.dz * a, dz = r.dz - r.dx * a;
    r.dx = dx; r.dz = dz;
    normalize(r);
  }
  clampToCourse(world, r);
  // Diving trades height for speed (and floating, speed for height), on top of the stick's glide: capped at 2.2x.
  // On the floor there is no height left to trade: a dive there is no faster.
  // Dive and float build up and fade (owner, 2026-11-09): about 1.2 s to full, 0.6 s to let go.
  // Down is Dash (it was float): nothing slows the fall any more.
  const want = fwd > 0 && !r.onFloor && (r.diveLeft ?? TUNE.diveMeter) > 0 ? fwd : 0;
  // The dive comes in at once (owner, 2026-11-13: no delay); letting go still eases off over about 0.6 s.
  r.diveK = want > (r.diveK ?? 0) ? want : (r.diveK ?? 0) + Math.max(-TUNE.boostFade, want - (r.diveK ?? 0));
  const dive = r.diveK;
  if (fwd < 0 && !(r.dashT > 0) && world.tick >= (r.dashAt ?? 0)) {
    r.dashT = TUNE.dashTicks; r.dashAt = world.tick + TUNE.dashCool;
    world.events.push({ type: 'dash', river: r.idx, tick: world.tick });
  }
  const dash = r.dashT > 0 ? 1 + TUNE.dashBoost : 1;
  if (r.dashT > 0) r.dashT--;
  const v = (TUNE.glideSpeed * Math.min(2.2, (g > 0 ? 1 + 0.8 * g : 1 + 0.6 * g) * (1 + TUNE.diveSpeed * dive)) + (r.diveV ?? 0)) * dash;
  // After a bump: the drop that was hit darts away for a moment, the one that hit is checked.
  const kick = (r.burstT > 0 ? 1 + TUNE.bumpBurst : 1) * (r.recoilT > 0 ? TUNE.bumpRecoil : 1);
  if (r.burstT > 0) r.burstT--;
  if (r.recoilT > 0) r.recoilT--;
  // The slipstream builds while you sit in it (about 2 s to full) and fades over 1 s when you leave.
  r.draftK = (r.draftK ?? 0) + (r.draft ? Math.min(TUNE.boostBuild * 0.6, 1 - (r.draftK ?? 0)) : -Math.min(TUNE.boostFade * 0.6, r.draftK ?? 0));
  const vDraft = v * (1 + TUNE.draftBoost * r.draftK) * kick;
  const heavy = 1 + TUNE.heavyFall * Math.max(0, r.size - 1); // cloud water makes a drop heavier: it falls faster
  r.glideV = v;
  const kx = r.kx ?? 0, kz = r.kz ?? 0; // a bump's knock, fading
  r.kx = kx * TUNE.bumpDecay; r.kz = kz * TUNE.bumpDecay;
  // It goes exactly where it's flown: no zone, no easing onto a spot. Only the
  // walls of the course stop it (the scenery beside it is never flown into or landed on).
  let nx = r.x + (r.dx * vDraft + kx) * DT, nz = r.z + (r.dz * vDraft + kz) * DT;
  const t = world.terrain, line = startLine(world);
  const offCourse = (x, z) => t.mask?.[cellIndex(t, x, z)] === 0 && slopeT(world, x, z) > -0.03; // beside the course (behind it is where comets come in)
  if (offCourse(nx, nz)) {
    // Against the course wall: slide along it toward the nearest stretch of the line.
    const n = t.size;
    let best = -1, bd = Infinity;
    for (const k of line.cells) { const d2 = (((k % n) / (n - 1) - 0.5) * t.worldSize - r.x) ** 2 + ((Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize - r.z) ** 2; if (d2 < bd || (d2 === bd && k < best)) { bd = d2; best = k; } }
    if (best >= 0) {
      const tx = ((best % n) / (n - 1) - 0.5) * t.worldSize - r.x, tz = (Math.floor(best / n) / (n - 1) - 0.5) * t.worldSize - r.z, tl = Math.hypot(tx, tz) || 1;
      const m = Math.min(tl, v * DT);
      nx = r.x + (tx / tl) * m; nz = r.z + (tz / tl) * m;
    } else { nx = r.x; nz = r.z; }
  }
  // The descent lane's walls: past one, slide back to it along the line of flight (no pull from inside).
  {
    const lane = descentLane(world), ax = t.axis.x, az = t.axis.y;
    const lat = -nx * az + nz * ax, u = nx * ax + nz * az, half = laneHalf(lane, lane.uLine - u), off = lat - lane.c;
    if (Math.abs(off) > half) {
      // Against a wall: keep the move down the lane, drop the part going out through the wall, and
      // ease back inside by at most 3 m a tick (it used to re-place the drop on the wall: up to 17 m jumps).
      // A 150 m cushion past the wall fades the outward part of the move to nothing; beyond it,
      // ease back in by 3 m a tick. (It used to re-place the drop on the wall: jumps up to 17 m.)
      const lat0 = -r.x * az + r.z * ax, sg = Math.sign(off), over = Math.abs(off) - half, dl = lat - lat0;
      let l2 = lat;
      if (dl * sg > 0) l2 = lat0 + dl * Math.max(0, 1 - over / 150);
      if (Math.abs(l2 - lane.c) > half + 150) l2 -= sg * 3;
      const uu = Math.max(u, r.x * ax + r.z * az + v * DT * 0.5); // always on down the lane: pinned against a course wall too, it got stuck
      nx = ax * uu - az * l2; nz = az * uu + ax * l2;
    }
  }
  const moved = Math.hypot(nx - r.x, nz - r.z);
  r.x = nx; r.z = nz;
  // Height is for the clouds: dive or float between a floor (just over the
  // ground) and a ceiling that closes in, so the drop meets the ground right at the line.
  const d = toLine(world, r.x, r.z), near = Math.min(1, d / 1500);
  // The ground under it and up to 1.5 s ahead, from the start line's height: the floor rises before
  // a hill instead of shoving the drop up as the hill passes under it (39% of a weaving fall, up to 13 m a tick).
  const under = surfaceAt(world, r.x, r.z, r.idx) - skyBase(world);
  let gnd = -Infinity;
  for (const ahead of [0, 0.5, 1, 1.5]) gnd = Math.max(gnd, surfaceAt(world, r.x + r.dx * v * ahead, r.z + r.dz * v * ahead, r.idx));
  gnd -= skyBase(world);
  const floor = gnd + Math.max(TUNE.dropClear, TUNE.floorGap * near), ceil = Math.max(floor, d * TUNE.ceilSlope + under * (1 - near)); // the ceiling meets the ground under the drop at the line (not the look-ahead: a hill leaving it dropped the ceiling 52 m in a tick)
  // A glide, not a clock (owner, 2026-11-18: drops hit the ground before the line, clipping): the drop comes down
  // in step with the ground it covers, aimed at dropClear over the line, so however fast or slow it flies it meets
  // the line there. A dive goes below that glide, spending the meter, but never below the steepest rise ahead:
  // from where it pulls out, the glide still clears every hill to the line.
  const run = Math.max(1, (line.t - slopeT(world, r.x, r.z)) * 2 * t.long * (t.worldSize / 2)), h = r.alt - TUNE.dropClear;
  const progress = Math.max(0, (r.runPrev ?? run) - run); // flying across the slope brings it no nearer the line: no height for that
  r.runPrev = run;
  // The shallowest glide from here that clears the ground all the way to the line, as height per metre: the ground
  // under it, then points a set distance short of the line (the slope above the line is the steep part), along the
  // slope and along its heading.
  // Each sampled rise is cleared on its own: the glide may lose at most (h - its height) over the run to it. (It was
  // one straight line from the line through the steepest rise, so a 126 m knoll 250 m short of the line read as a
  // 0.5 slope for the whole 15 km: the drop could neither glide nor dive, then plunged up to 177 m a tick near the line.)
  const ax = t.axis.x, az = t.axis.y, cosA = Math.max(0.3, r.dx * ax + r.dz * az), base = skyBase(world);
  const runWas = run + progress;
  let top = Math.max(0, surfaceAt(world, r.x, r.z, r.idx) - base), perM = h / runWas; // the highest ground ahead; the steepest the glide may fall per metre of progress
  for (const k of [6000, 4000, 3000, 2000, 1400, 1000, 700, 450, 250]) {
    if (k >= run) continue;
    const sa = run - k, sh = sa / cosA;
    const gy = Math.max(surfaceAt(world, r.x + ax * sa, r.z + az * sa, r.idx), surfaceAt(world, r.x + r.dx * sh, r.z + r.dz * sh, r.idx)) - base;
    top = Math.max(top, gy);
    perM = Math.min(perM, (h - gy) / (sa + progress));
  }
  // Pulling out of a dive levels it off while the dive's speed lasts, eased in over about 0.6 s (no snap from down to up).
  const pullWant = fwd > 0 ? 0 : Math.min(1, (r.diveV ?? 0) / TUNE.pullFull);
  r.pullK = pullWant > (r.pullK ?? 0) ? Math.min(pullWant, (r.pullK ?? 0) + 0.08) : pullWant;
  const pull = r.pullK;
  r.diveHeld = fwd > 0 ? (r.diveHeld ?? 0) + 1 : 0;
  const glideNom = Math.max(0, Math.min(perM * progress, h - top)); // never glides under a rise ahead
  const glideStep = glideNom * (1 - pull);
  const diveRoom = Math.max(0, h - glideStep - top); // from anywhere above every rise ahead, the glide still clears them all
  const diveStep = Math.min(diveRoom, r.diveLeft ?? TUNE.diveMeter, (TUNE.dropAlt / (TUNE.dropTicks * (world.dropScale ?? 1))) * TUNE.diveRate * dive * heavy * (TUNE.diveSteep + (1 - TUNE.diveSteep) * 2 * Math.min(1, r.diveHeld / TUNE.diveSteepTicks)));
  const rate = glideStep + diveStep;
  // Below the floor, climb to it with a climb speed that builds and fades by 0.6 m a tick, never in one jump.
  const fallTo = r.alt - rate, need = floor - fallTo;
  r.climb = need > 0 ? Math.min(need, (r.climb ?? 0) + 0.6, 14) : Math.max(0, (r.climb ?? 0) - 0.6);
  // The ceiling pulls down at most 6 m a tick faster than the fall (no snaps), except in the last 30 m to the line.
  const alt0 = r.alt;
  r.alt = Math.max(Math.min(ceil, fallTo + r.climb), d > 30 ? fallTo - 6 : -Infinity);
  r.onFloor = r.alt <= floor + 1;
  // The dive's speed: height dropped beyond the steady fall becomes speed; out of the dive (or on the floor, where
  // the dive pulls out by itself) it bleeds off, part of it coming back as height.
  const extra = Math.max(0, alt0 - r.alt - glideStep);
  r.diveLeft = Math.max(0, (r.diveLeft ?? TUNE.diveMeter) - extra);
  if (want > 0 && !r.onFloor) r.diveV = Math.min(TUNE.diveMax, (r.diveV ?? 0) + extra * TUNE.diveGain * dive); // only while held: the ease-out after letting go is the pull-out
  else if (r.diveV > 0) {
    const lost = r.diveV * TUNE.diveBleed;
    r.diveV -= lost;
    if (d > 1500) r.alt = Math.min(ceil, r.alt + lost * TUNE.diveLift * pull);
  }
  r.swoop = (r.alt - alt0 + glideNom) * TICK_HZ; // m/s up (+) or down (-) against a plain glide: the camera and the tail follow it
  const straight = Math.max(0, (line.t - slopeT(world, r.x, r.z)) * 2 * t.long * (t.worldSize / 2)); // flight distance to the line
  r.dropping = Math.max(1, Math.ceil(straight / (TUNE.glideSpeed * DT))); // ticks to the line at the base glide (the HUD's countdown)
  // Inside a drop cloud: it drains into every river inside, equally (see dropClouds).
  for (const c of skyClouds(world)) {
    if (c.low || c.water <= 0 || (c.x - r.x) ** 2 + (c.z - r.z) ** 2 > (c.radius ?? TUNE.cloudRadius) ** 2 || Math.abs(c.alt - r.alt) > TUNE.cloudDepth) continue;
    (c.inside ??= []).push(r);
  }
  // Crossing the line, it touches down right where it is (or, never having
  // found it, after three falls' time: a safety net, not a rule).
  r.fallT = (r.fallT ?? 0) + 1;
  if (pastLine(world, r.x, r.z) || r.fallT > 3 * TUNE.dropTicks) land(world, r);
}

// Summit Rush's fall: straight down over the peak. Steer anywhere over the start ring (never out past it), dive to
// fall faster, dash for a burst across; touch down on the nearest start cell once the fall reaches the ring's height.
function summitGlide(world, r, steer, fwd, g) {
  if (steer) {
    const a = (TUNE.glideTurn * -steer) / Math.max(1, r.size), dx = r.dx + r.dz * a, dz = r.dz - r.dx * a;
    r.dx = dx; r.dz = dz; normalize(r);
  }
  const want = fwd > 0 ? fwd : 0;
  r.diveK = want > (r.diveK ?? 0) ? want : (r.diveK ?? 0) + Math.max(-TUNE.boostFade, want - (r.diveK ?? 0));
  if (fwd < 0 && !(r.dashT > 0) && world.tick >= (r.dashAt ?? 0)) {
    r.dashT = TUNE.dashTicks; r.dashAt = world.tick + TUNE.dashCool;
    world.events.push({ type: 'dash', river: r.idx, tick: world.tick });
  }
  const dash = r.dashT > 0 ? 1 + TUNE.dashBoost : 1;
  if (r.dashT > 0) r.dashT--;
  const v = TUNE.glideSpeed * (g > 0 ? 1 + 0.8 * g : 1 + 0.6 * g) * dash;
  const kick = (r.burstT > 0 ? 1 + TUNE.bumpBurst : 1) * (r.recoilT > 0 ? TUNE.bumpRecoil : 1);
  if (r.burstT > 0) r.burstT--;
  if (r.recoilT > 0) r.recoilT--;
  r.glideV = v;
  const kx = r.kx ?? 0, kz = r.kz ?? 0;
  r.kx = kx * TUNE.bumpDecay; r.kz = kz * TUNE.bumpDecay;
  const t = world.terrain, band = spawnBand(world);
  let nx = r.x + (r.dx * v * kick + kx) * DT, nz = r.z + (r.dz * v * kick + kz) * DT;
  // The sky over the ring: no further out than the ring's own reach plus a margin.
  const reach = (world.ringReach ??= band.ring.reduce((m, k) => { const n = t.size; return Math.max(m, Math.hypot(((k % n) / (n - 1) - 0.5) * t.worldSize - t.centre.x, (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize - t.centre.z)); }, 0) + 800);
  const ox = nx - t.centre.x, oz = nz - t.centre.z, ol = Math.hypot(ox, oz);
  if (ol > reach) { nx = t.centre.x + (ox / ol) * reach; nz = t.centre.z + (oz / ol) * reach; }
  r.x = nx; r.z = nz;
  const heavy = 1 + TUNE.heavyFall * Math.max(0, r.size - 1);
  const steady = (TUNE.dropAlt / TUNE.dropTicks) * (rule(world, 'fallRate') ?? 1), rate = steady * (1 + TUNE.diveRate * r.diveK) * heavy;
  const under = Math.max(0, surfaceAt(world, r.x, r.z, r.idx) - band.target);
  r.alt = Math.max(under + 30, r.alt - rate);
  r.dropping = Math.max(1, Math.ceil((r.alt - under) / steady));
  for (const c of skyClouds(world)) {
    if (c.low || c.water <= 0 || (c.x - r.x) ** 2 + (c.z - r.z) ** 2 > (c.radius ?? TUNE.cloudRadius) ** 2 || Math.abs(c.alt - r.alt) > TUNE.cloudDepth) continue;
    (c.inside ??= []).push(r);
  }
  r.fallT = (r.fallT ?? 0) + 1;
  if (r.alt <= under + 30 + 1e-6 || r.fallT > 3 * TUNE.dropTicks) {
    // Down on the ring: the nearest start cell to where it fell.
    const k = landingCell(world, r.x, r.z), n = t.size;
    r.x = ((k % n) / (n - 1) - 0.5) * t.worldSize; r.z = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize;
    land(world, r);
  }
}

// The rain clouds over the summits, seeded so every machine has the same sky:
// near the start rings, at heights a fall passes through.
export function skyClouds(world) {
  if (world.clouds) return world.clouds;
  const t = world.terrain, n = t.size, rng = stream(t.seed, 'sky-clouds'), ring = spawnBand(world).ring;
  if (isSummit(world)) {
    // Over the peak: clouds scattered round the sky above the ring, at every height the fall passes through.
    world.clouds = Array.from({ length: Math.round(TUNE.skyClouds / 2) }, (_, id) => {
      const k = ring[Math.floor(rng() * ring.length)], f = 0.3 + 0.9 * rng(), p = (id + rng()) / Math.round(TUNE.skyClouds / 2);
      const x = ((k % n) / (n - 1) - 0.5) * t.worldSize, z = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize;
      return { id, x: t.centre.x + (x - t.centre.x) * f, z: t.centre.z + (z - t.centre.z) * f, alt: TUNE.dropAlt * (world.dropScale ?? 1) * (1 - p) * 0.9 + 150,
        water: (TUNE.cloudWater[0] + rng() * (TUNE.cloudWater[1] - TUNE.cloudWater[0])) * TUNE.dropCloudShare, taken: -1 };
    });
    for (const c of world.clouds) { c.water0 = c.water; c.radius = TUNE.cloudRadius * Math.cbrt(c.water / (TUNE.cloudWater[1] * TUNE.dropCloudShare)) * 1.2; }
    return world.clouds;
  }
  // Along the comet path in: each cloud sits where a steady fall passes at
  // its height, spread wide early on and closing in toward the middle of the
  // start line near the end, packed closer there, so the drops converge and bump.
  const fair = spawnBand(world).cells, ax = t.axis.x, az = t.axis.y, run = cometRun(world);
  const sx = fair.reduce((a, k) => a + ((k % n) / (n - 1) - 0.5) * t.worldSize, 0) / fair.length;
  const sz = fair.reduce((a, k) => a + (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize, 0) / fair.length;
  world.clouds = Array.from({ length: TUNE.skyClouds }, (_, id) => {
    // The first two come early (within about the first 10 s) and near the lanes the drops fly in on,
    // so the descent opens with a choice instead of empty sky (Brain: time to first event, not median gap).
    const early = id < 2 && !TUNE.cloudsRandom;
    // Random clouds (owner, 2026-11-09): anywhere along the run and across the lane, at any reachable height.
    // Along the run each cloud keeps to its own stretch (random inside it): fully random, the longest empty
    // stretch of a 120 s descent averaged 20 s and reached 28 s; across the lane and in height they stay random.
    const p = TUNE.cloudsRandom ? 0.04 + 0.92 * (id + rng()) / TUNE.skyClouds : early ? 0.05 + 0.05 * id + 0.02 * rng() : 0.12 + 0.8 * Math.pow((id - 2 + 0.3 + 0.4 * rng()) / (TUNE.skyClouds - 2), 0.6); // then denser toward the line
    const lane = descentLane(world);
    const side = TUNE.cloudsRandom ? lane.c - (-sx * az + sz * ax) + (rng() * 2 - 1) * laneHalf(lane, run * (1 - p)) * 0.95 : early ? (id ? 1 : -1) * (600 + rng() * 1200) : (rng() * 2 - 1) * (TUNE.cloudSpread * Math.pow(1 - p, 0.8) + 250);
    const back = run * (1 - p);
    return {
      id,
      x: sx - ax * back - az * side,
      z: sz - az * back + ax * side,
      // The first stretch keeps its clouds near the glide (owner, 2026-11-30: after the 3 km pull-back the first clouds
      // still sat 2-4 km under the drop; on island 1 the second took the whole dive meter, caught at 41 s).
      alt: TUNE.cloudsRandom ? TUNE.dropAlt * (1 - p) * (p < TUNE.cloudsNearP ? TUNE.cloudsNearLo + (0.95 - TUNE.cloudsNearLo) * rng() : 0.25 + 0.7 * rng()) + 150 : // at or under a steady fall: with float gone, nobody can stay up for a higher one
      early || TUNE.cloudsOnPath ? TUNE.dropAlt * (1 - p) * (0.85 + 0.1 * rng()) : Math.max(150, back * (0.3 + 0.9 * rng())), // on the steady path (TUNE.cloudsOnPath: all of them), else anywhere a drop can reach
      water: (TUNE.cloudWater[0] + rng() * (TUNE.cloudWater[1] - TUNE.cloudWater[0])) * TUNE.dropCloudShare,
      taken: -1,
    };
  });
  // Drop clouds are reservoirs: their size follows their water, and they drain as rivers pass through.
  for (const c of world.clouds) { c.water0 = c.water; c.radius = TUNE.cloudRadius * Math.cbrt(c.water / (TUNE.cloudWater[1] * TUNE.dropCloudShare)) * 1.2; } // (size as before: less water, same cloud)
  // Low clouds down the slope, one per band of distance to the sea from the
  // start ring to the coast, so there is water to chase the whole way down,
  // not only in the sky at the start. Caught by a head flowing under one.
  const low = stream(t.seed, 'slope-clouds'), top = Math.max(...ring.map((k) => world.toBeach[k]));
  const picked = [];
  for (let i = 0; i < TUNE.slopeClouds; i++) {
    const want = top * (1 - (i + 0.5) / TUNE.slopeClouds);
    let best = -1, bestErr = Infinity;
    for (let tries = 0; tries < 400; tries++) {
      const k = Math.floor(low() * n * n);
      if (world.lakeOf[k] >= 0 || t.filled[k] <= SEA_LEVEL + 5 || world.lava?.[k] || !(world.toBeach[k] > 0 && world.toBeach[k] < 1e8)) continue;
      const kx = ((k % n) / (n - 1) - 0.5) * t.worldSize, kz = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize;
      if (picked.some((p) => (p.x - kx) ** 2 + (p.z - kz) ** 2 < 2500 ** 2)) continue;
      const err = Math.abs(world.toBeach[k] - want);
      if (err < bestErr) { bestErr = err; best = k; }
    }
    if (best < 0) continue;
    const c = {
      id: world.clouds.length, low: true,
      x: ((best % n) / (n - 1) - 0.5) * t.worldSize, z: (Math.floor(best / n) / (n - 1) - 0.5) * t.worldSize,
      alt: TUNE.slopeCloudAlt,
      water: TUNE.cloudWater[0] + low() * (TUNE.cloudWater[1] - TUNE.cloudWater[0]),
      taken: -1,
    };
    picked.push(c);
    world.clouds.push(c);
  }
  return world.clouds;
}

// A falling drop stays over the landing ring: never more than zoneSlack from
// the summit contour, so it can glide all the way round but never out to a
// coast, and touches down on the fair spot nearest where it is.
export function keepInZone(world, x, z, slack = TUNE.zoneSlack) {
  if (!world.ringZone) world.ringZone = new Set(spawnBand(world).ring);
  const t = world.terrain, n = t.size, k = landingCell(world, x, z, world.ringZone);
  const cx = ((k % n) / (n - 1) - 0.5) * t.worldSize, cz = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize;
  const dx = x - cx, dz = z - cz, d = Math.sqrt(dx * dx + dz * dz);
  if (d <= slack) return { x, z };
  return { x: cx + (dx * slack) / d, z: cz + (dz * slack) / d };
}

// The start line: course cells whose water route to the beach is the fair
// cells' median (Brain flood#E14: a fixed tolerance, not one that widens to fit).
export function startLine(world) {
  if (world.line) return world.line;
  if (isSummit(world)) {
    const ring = spawnBand(world).ring, reach = ring.map((k) => world.toBeach[k]).filter((v) => v < 1e8).sort((a, b) => a - b);
    world.line = { L: reach[reach.length - 1] ?? 0, cells: ring, set: new Set(ring), t: 0 };
    return world.line;
  }
  const t = world.terrain, fair = spawnBand(world).cells, reach = fair.map((k) => world.toBeach[k]).sort((a, b) => a - b);
  const L = reach[reach.length >> 1], tol = L * TUNE.lineTol, cells = [];
  for (let k = 0; k < t.size * t.size; k++) if (t.mask?.[k] !== 0 && t.filled[k] > SEA_LEVEL && Math.abs(world.toBeach[k] - L) <= tol) cells.push(k);
  const n = t.size, ts = cells.map((k) => slopeT(world, ((k % n) / (n - 1) - 0.5) * t.worldSize, (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize)).sort((a, b) => a - b);
  world.line = { L, cells, set: new Set(cells), t: ts[ts.length >> 1] ?? 0.15 };
  return world.line;
}
// The descent lane: a triangle in the sky, the full width of the start line
// where the comets come in, narrowing to its middle third at the line, so the
// drops are brought together near the end (owner, 2026-11-06). Its walls only
// stop a drop pushing into them: it slides along them, nothing pulls it in.
export function descentLane(world) {
  if (isSummit(world)) return null; // the summit's drops come straight down: no lane
  if (world.lane) return world.lane;
  const t = world.terrain, n = t.size, ax = t.axis.x, az = t.axis.y, line = startLine(world);
  const lats = line.cells.map((k) => { const x = ((k % n) / (n - 1) - 0.5) * t.worldSize, z = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize; return -x * az + z * ax; }).sort((a, b) => a - b);
  const lo = lats[Math.floor(lats.length * 0.02)], hi = lats[Math.floor(lats.length * 0.98)];
  world.lane = { c: (lo + hi) / 2, entry: ((hi - lo) / 2) * TUNE.laneEntry, end: ((hi - lo) / 2) * rule(world, 'laneEnd'), run: cometRun(world), uLine: (line.t * 2 * t.long - t.long + t.shift) * (t.worldSize / 2) };
  return world.lane;
}
// The lane's half-width with `d` metres of flight still to go to the line.
export const laneHalf = (lane, d) => lane.end + (lane.entry - lane.end) * Math.min(1, Math.max(0, d) / lane.run);

// Is (x, z) on or past the start line, on the course?
export function pastLine(world, x, z) {
  if (isSummit(world)) return false; // the summit's drops land by height, not by crossing a line
  const t = world.terrain, k = cellIndex(t, x, z);
  const line = startLine(world);
  return t.mask?.[k] !== 0 && t.filled[k] > SEA_LEVEL && world.toBeach[k] <= line.L * (1 + TUNE.lineTol); // anywhere on the drawn line counts
}
// Metres still to go to the start line: by water on the course, along the slope elsewhere.
export function toLine(world, x, z) {
  if (isSummit(world)) return 0;
  const t = world.terrain, k = cellIndex(t, x, z), line = startLine(world);
  if (t.mask?.[k] !== 0 && t.filled[k] > SEA_LEVEL && world.toBeach[k] < 1e8) return Math.max(0, world.toBeach[k] - line.L);
  return Math.max(0, (line.t - slopeT(world, x, z)) * 2 * t.long * (t.worldSize / 2));
}

export function dropZone(world) {
  if (!world.dropZone) world.dropZone = new Set(spawnBand(world).cells);
  return world.dropZone;
}

// Where a drop above (x, z) touches down: the nearest start-contour cell.
// Searched in square rings, ties broken by index, so every client agrees.
export function landingCell(world, x, z, zone = dropZone(world)) {
  const t = world.terrain, n = t.size;
  const c = cellIndex(t, x, z);
  if (zone.has(c)) return c;
  const cx = c % n, cy = (c - cx) / n;
  let best = -1, bestD = Infinity;
  for (let rad = 1; rad < n; rad++) {
    // Just the ring's edge: top and bottom rows, then the two side columns.
    for (let i = 0; i < 8 * rad; i++) {
      const side = i < 2 * (2 * rad + 1) ? (i & 1) : 2 + (i & 1);
      const j = side < 2 ? (i >> 1) - rad : ((i - 2 * (2 * rad + 1)) >> 1) - rad + 1;
      const dx = side < 2 ? j : side === 2 ? -rad : rad;
      const dy = side < 2 ? (side === 0 ? -rad : rad) : j;
      const x2 = cx + dx, y2 = cy + dy;
      if (x2 < 0 || y2 < 0 || x2 >= n || y2 >= n) continue;
      const k = y2 * n + x2;
      if (!zone.has(k)) continue;
      const d = dx * dx + dy * dy;
      if (d < bestD || (d === bestD && k < best)) { bestD = d; best = k; }
    }
    // A cell found in ring rad can only be beaten within ring ceil(rad * sqrt 2).
    if (best >= 0 && rad * rad >= bestD) break;
  }
  return best >= 0 ? best : c;
}

// Touchdown on the start contour: the river starts here, its grace from now.
// Where a drop will touch down: the nearest fair start cell to where it is
// that no other river has taken (none landed or about to land within
// spawnGap), claimed as the last seconds of the fall begin and kept, so two
// drops never land on one spot and start the race already fighting. In the
// order rivers move (sorted ids), so every machine agrees.

// Holds a heading within 60 degrees of straight down the course.
function clampToCourse(world, r) {
  const f = courseDir(world, r.x, r.z), ax = f.x, az = f.z, MAXC = 0.5; // cos 60
  if (r.dx * ax + r.dz * az < MAXC) {
    const side = r.dx * az - r.dz * ax < 0 ? -1 : 1, sn = Math.sqrt(1 - MAXC * MAXC);
    r.dx = ax * MAXC + az * sn * side; r.dz = az * MAXC - ax * sn * side;
  }
}

function land(world, r) {
  // Where it is: the line was crossed here (no snapping to a spot).
  r.dropping = 0;
  r.alt = 0;
  // It lands heading the way it flew, held within 60 degrees of straight down the course (owner,
  // 2026-11-14: taking the local steepest slope here turned rivers 90 degrees sideways on a summit's
  // flank after a straight descent). The landing cut puts the camera behind this heading.
  clampToCourse(world, r);
  r.born = world.tick;
  r.peak = r.volume; // the knockout floor counts from the water it lands with: a cloud caught and then lost to rams in the sky doesn't count
  r.low = Infinity;
  // It hits the ground still moving: the glide carries into the river (then fades to what the ground allows).
  r.speed = Math.max(TUNE.minSpeed, (r.glideV ?? 0) * TUNE.landCarry);
  pushPathPoint(world, r);
  world.events.push({ type: 'land', river: r.idx, tick: world.tick });
}

export const isRacing = (r) => !r.finished && !r.out;

function gradient(world, x, z, self) {
  const h = world.terrain.cell;
  return {
    x: (surfaceAt(world, x + h, z, self) - surfaceAt(world, x - h, z, self)) / (2 * h),
    z: (surfaceAt(world, x, z + h, self) - surfaceAt(world, x, z - h, self)) / (2 * h),
  };
}

function normalize(r) {
  const len = Math.sqrt(r.dx * r.dx + r.dz * r.dz);
  if (len > 1e-9) { r.dx /= len; r.dz /= len; }
}

// Inputs: Map<id, steer> with steer -1 | 0 | 1, or Map<id, { s, f, k }> where f
// (-1 | 0 | 1) slows or hurries a falling drop and k (0 | 1) is the skill button.
function readInput(v) {
  if (v && typeof v === 'object') return { s: clampUnit(v.s), f: clampUnit(v.f), g: clampUnit(v.g), k: v.k ? 1 : 0, u: v.u ? 1 : 0 };
  return { s: clampUnit(v), f: 0, g: 0, k: 0, u: 0 };
}

// ---- Gouge. Two gates, read alike by the sim, the HUD and the bots: ready
// (recharged, enough water, free to act) and a target (ground ahead to cut).
// The cooldown and the cost are taken only once both pass.
export const gougeCost = (r) => Math.max(TUNE.gougeMinCost, r.volume * TUNE.gougeShare * (TUNE.gougeSizeCost ? Math.max(1, r.size) : 1));

export function gougeReady(world, r) {
  return isRacing(r) && !!r.gougeOn && !r.dropping && r.pooled < 0 && r.gougeT < 0 && !(r.boost > 0) && world.tick >= r.gougeAt &&
    r.volume - gougeCost(r) >= TUNE.gougeKeep * TUNE.startVolume;
}

// Cells the blow would cut along the current heading: [cell, new rock] pairs.
// A rise worth a bot's press: ground along its heading, within gougeLook
// cells, that stands above what it can climb now but within the boost's lift.
export function gougeTarget(world, r) {
  const t = world.terrain, ceiling = r.low + TUNE.climb + liftOf(r);
  let top = -Infinity;
  for (let i = 1; i <= TUNE.gougeLook; i++) top = Math.max(top, surfaceAt(world, r.x + r.dx * t.cell * i, r.z + r.dz * t.cell * i, r.idx));
  return top > ceiling + TUNE.gougeRise && top < ceiling + TUNE.gougeLift * r.size;
}

export const gougeUsable = (world, r) => gougeReady(world, r) && gougeTarget(world, r);

// Gouge never stops the head: the momentum it has is kept and the boost adds
// to it, speed and size both, for gougeBoost ticks (owner, 2026-11-03).
function startGouge(world, r, free = false) {
  const cost = free ? 0 : gougeCost(r);
  grow(r, -cost);
  // Every gouge also deepens the river's whole channel by 5%, applied with the digs (phase 4), so the
  // order rivers move in can't change what the others feel this tick.
  (world.deepen ??= []).push(r);
  const cool = coolOf(r, TUNE.gougeCool), build = buildTicks(r);
  // The speed builds over `build` ticks, then the full boost runs; the cooldown starts after both.
  r.boost = build + TUNE.gougeBoost; r.boostLen = r.boost; r.boostBuild = build; r.boostFrom = r.speed;
  if (!free) { r.gougeAt = r.surgeAt = world.tick + r.boost + cool; r.coolLen = cool; } // one cooldown for both skills (a free one leaves it)
  r.boostSpeed = Math.max(TUNE.gougeFloor, r.speed + TUNE.baseSpeed * TUNE.gougeAdd * Math.max(1, r.mass ?? 1));
  r.size = sizeOf(r.volume) + TUNE.gougeGrow; // the extra height comes at once: only the speed builds
  r.depth = depthOf(r);
  // A fresh start from here: no route, exit, cut or stall held over from before.
  r.route = null; r.exit = -1; r.exitPath = null; r.stuck = false; r.filling = false;
  r.cut = 0; r.cutTicks = 0; r.cutAt = -1; r.cutLake = -1;
  r.netAt = r.stuckAt = world.tick; r.netX = r.stuckX = r.x; r.netZ = r.stuckZ = r.z; r.netT = r.travelled;
  world.events.push({ type: 'gouge-wind', river: r.idx, cost, tick: world.tick });
  world.events.push({ type: 'gouge', river: r.idx, x: r.x, z: r.z, dx: r.dx, dz: r.dz, free, tick: world.tick });
}

const clampUnit = (v) => Math.max(-1, Math.min(1, v | 0));

// One authoritative tick. Phases, so the result never depends on the order
// rivers were added:
// 1. every racing river moves against last tick's surface;
// 2. contacts resolve (deeper siphons shallower), judged on last tick's channels;
// 3. water moves between rivers and lakes;
// 4. channel digs and erosion are applied, in id order.
export function step(world, inputs) {
  if (TUNE.catchUp || TUNE.tailUnlock) {
    let lead = Infinity;
    for (const r of world.rivers) if (isRacing(r) && !r.dropping) lead = Math.min(lead, world.toBeach[cellIndex(world.terrain, r.x, r.z)]);
    world.leadReach = lead;
  }
  for (const r of world.rivers) {
    if (!isRacing(r)) continue;
    moveRiver(world, r, readInput(inputs?.get(r.id)));
  }
  if (world.slide) slideStep(world);
  dropBumps(world);
  dropClouds(world);
  waterCycle(world);
  resolveContacts(world);
  weather(world);
  hydrology(world);
  pulses(world);
  runWaves(world);
  dropSilt(world);
  erodeTrails(world);
  applyDigs(world);
  world.tick++;
}

// No auto-steering: only the player turns the head. Gravity sets the speed
// (downhill along the heading is fast, across a slope slow); water can't go
// uphill, so a heading into a rise slides along the contour if it can, or the
// water ponds a little and then waits for the player to turn.
export const surgeReady = (world, r) => TUNE.surgeOn && !!r.surgeOn && isRacing(r) && !r.dropping && r.pooled < 0 && r.gougeT < 0 && !(r.surgeT >= 0)
  && world.tick >= (r.surgeAt ?? 0) && r.volume - Math.max(TUNE.gougeMinCost, r.volume * TUNE.surgeCost) >= TUNE.gougeKeep * TUNE.startVolume;
function moveRiver(world, r, { s: steer, f: fwd, g: glideIn = 0, k: skill, u: surge }) {
  // The opening shot (owner): nobody steers, players or bots; everyone glides straight at full throttle.
  if (r.dropping) return calm(r) ? glide(world, r, 0, 0, 1) : glide(world, r, steer, fwd, glideIn);
  // The turn eases in toward the stick and out again after it lets go (r.turnIn: -1..1, a float that
  // every client computes the same way), so a press swings the head over a few ticks, not at once.
  r.turnIn = (r.turnIn ?? 0) + (steer - (r.turnIn ?? 0)) * TUNE.turnEase;
  if (Math.abs(r.turnIn) > 1e-3) {
    // Turn by adding a sideways component, then renormalising (angle = atan(a)).
    // A bigger river answers the stick as well as a small one: more water is
    // more control, not less. Left of heading (dx, dz) is (dz, -dx).
    const a = TUNE.turnStep * -r.turnIn;
    const dx = r.dx + r.dz * a, dz = r.dz - r.dx * a;
    r.dx = dx; r.dz = dz;
    normalize(r);
  }
  // Skills unlock as the river grows, and stay unlocked.
  // Surge unlocks at volume only, the same threshold for every river (owner, 2026-11-16: the tail unlock, Surge for any
  // river 3 km behind the leader, gave bots Surge before a player who landed first and led).
  if (!r.surgeOn && r.volume >= TUNE.surgeUnlock) { r.surgeOn = true; world.events.push({ type: 'unlock', skill: 'surge', river: r.idx, why: 'size', tick: world.tick }); }
  if (!r.gougeOn && r.volume >= TUNE.gougeUnlock) { r.gougeOn = true; world.events.push({ type: 'unlock', skill: 'gouge', river: r.idx, tick: world.tick }); }
  // A player's Gouge fires whenever it is ready; bots press it only facing a
  // rise the boost can carry them over (see bot.js).
  if (skill && gougeReady(world, r)) startGouge(world, r);
  if (r.boost > 0 && --r.boost === 0) r.size = sizeOf(r.volume); // the boost's extra size goes with it
  if (surge && surgeReady(world, r)) {
    const cost = Math.max(TUNE.gougeMinCost, r.volume * TUNE.surgeCost);
    // Like Gouge, it never stops the head: the speed it has is kept and Surge adds to it.
    grow(r, -cost); r.surgeT = 0; const cool = coolOf(r, TUNE.surgeCool), build = buildTicks(r);
    r.surgeBuild = build; r.surgeFrom = r.speed; r.surgeLen = build + TUNE.surgeTicks;
    r.surgeAt = r.gougeAt = world.tick + r.surgeLen + cool; r.coolLen = cool; // the cooldown starts when the surge ends
    r.surgeSpeed = Math.max(TUNE.surgeFloor, r.speed + TUNE.baseSpeed * TUNE.surgeAdd * Math.max(1, r.mass ?? 1));
    world.events.push({ type: 'surge-wind', river: r.idx, cost, tick: world.tick });
    world.events.push({ type: 'surge', river: r.idx, tick: world.tick });
  }
  if (r.surgeT >= 0 && ++r.surgeT > (r.surgeLen ?? TUNE.surgeTicks)) r.surgeT = -1;
  // In the sea off the wrong coast: only the one beach ends the race, so the
  // current carries the river along the coast to it (no steering out at sea).
  const kSea = cellIndex(world.terrain, r.x, r.z);
  if (world.terrain.filled[kSea] <= SEA_LEVEL && !world.beach[kSea]) return seaCurrent(world, r, kSea);
  // Riding the current, a shore cell barely above the sea is still the sea: carry on from the last
  // sea cell (clipping one 0.23 m up, a river flowed back and forth there for good).
  if (r.offCourse && r.seaCell >= 0 && world.terrain.filled[kSea] <= SEA_LEVEL + 2 && !world.beach[kSea] && world.lakeOf[kSea] < 0) return seaCurrent(world, r, r.seaCell);
  if (r.pooled >= 0) {
    // Pooled in a lake below full: the water rises; the head waits.
    r.pooledTicks++;
    r.speed = 0;
    r.depth = depthOf(r);
    return;
  }
  const me = r.idx;
  const here = surfaceAt(world, r.x, r.z, me);
  const g = gradient(world, r.x, r.z, me);
  const gl = Math.sqrt(g.x * g.x + g.z * g.z);
  if (here < r.low) { r.low = here; r.ponded = 0; }

  // Where the water goes. On a lake or a flat it runs level, straight where
  // it's aimed. On a slope it goes where it's aimed too, as long as that's
  // downhill or across (with a slight drift down); aimed uphill, the uphill
  // part is dropped and it runs along and down the slope instead, because
  // water never climbs. The heading itself only ever turns when the player steers.
  //
  // Blocked, water doesn't stall or rock against the rise: it fills the hollow
  // and spills out at its lowest point, along the terrain's fill route
  // (priority flood), which leads to the sea without climbing. Once on that
  // route it stays on it until it has run clearly lower than where it was
  // blocked, or the player steers. (Choosing afresh each tick, it would step
  // back toward the rise and rock in place.)
  const tt = world.terrain, cHere = cellIndex(tt, r.x, r.z), onLake = world.lakeOf[cHere] >= 0;
  // On a lake the head floats on its water: as the lake rises past its rim,
  // the head rises with it and can top higher banks.
  if (onLake) r.low = Math.max(r.low, lakeLevel(world, world.lakeOf[cHere]));
  // Off the route again once it has run clearly lower and the heading no longer
  // points back up the slope (or the player steers): otherwise a heading aimed
  // uphill would climb, block and fall back forever.
  if (r.route !== null) {
    const aimUp = gl > 1e-6 ? (g.x * r.dx + g.z * r.dz) / gl : 0; // > 0: heading points uphill
    // (Held at least routeHold ticks once taken: re-choosing every tick
    // between the route and the heading only rocks the head back and forth.)
    if (world.tick - r.routeAt >= TUNE.routeHold && (steer || (here < r.route - TUNE.routeDrop && aimUp < 0.2))) r.route = null;
  }
  // Going nowhere (moving, but back and forth, as across a valley floor when
  // aimed up it): take the fill route out too.
  if (world.tick - r.netAt >= TUNE.stallTicks) {
    const moved = r.travelled - r.netT, net = Math.sqrt((r.x - r.netX) ** 2 + (r.z - r.netZ) ** 2);
    if (r.route === null && moved > TUNE.stallMin && net < moved * TUNE.stallNet) {
      // On a lake, going nowhere means making for its lowest exit (the fill
      // route there only creeps along the shore); on land, the fill route.
      if (onLake) { if (r.exit < 0) setExit(world, r, world.lakeOf[cHere]); } else { r.route = here; r.routeAt = world.tick; }
    }
    r.netAt = world.tick; r.netX = r.x; r.netZ = r.z; r.netT = r.travelled;
  }
  // Barely gone anywhere in a moment, however it's steered: it's stuck. A
  // rushing river can't stop, so it holds still while its water pools and
  // wears away the ground the way it is pushing (see below), until a way opens.
  if (world.tick - r.stuckAt >= TUNE.stuckTicks) {
    const net = Math.sqrt((r.x - r.stuckX) ** 2 + (r.z - r.stuckZ) ** 2);
    if (!r.stuck && net < TUNE.stuckNet && !onLake && r.exit < 0 && !r.cut) r.stuck = true;
    r.stuckAt = world.tick; r.stuckX = r.x; r.stuckZ = r.z;
  }
  const routeDir = () => {
    const n = tt.size, d = wayOut(world, r, cellIndex(tt, r.x, r.z));
    if (d < 0) return null;
    const ex = ((d % n) / (n - 1) - 0.5) * tt.worldSize - r.x, ez = (Math.floor(d / n) / (n - 1) - 0.5) * tt.worldSize - r.z;
    const el = Math.sqrt(ex * ex + ez * ez);
    return el > 1e-6 ? { x: ex / el, z: ez / el } : null;
  };
  // Cutting out of a lake: until the head is through the rim and running
  // below the lake, it goes where it's aimed (the slope doesn't turn it back).
  if (r.cutLake >= 0 && (onLake || here < lakeLevel(world, r.cutLake) - 1)) r.cutLake = -1;
  let mx = r.dx, mz = r.dz;
  // Under a skill the water goes exactly where it's aimed: no fall-line bend,
  // no route round a rise (it presses through and erodes it instead, below).
  const skilled = (r.boost > 0 || r.surgeT >= 0) && !onLake;
  if (skilled) { r.route = null; r.stuck = false; }
  if (skilled) { /* straight on the heading */ } else if (r.route !== null) {
    const d = routeDir();
    if (d) { mx = d.x; mz = d.z; } else r.route = null;
  } else if (!onLake && r.cutLake < 0 && gl >= TUNE.flatSlope) {
    const fx = -g.x / gl, fz = -g.z / gl, wf = Math.min(1, gl / TUNE.fallSlope);
    const up = mx * fx + mz * fz; // > 0: aimed downhill
    // Aimed uphill, a rise the head stands taller than is no obstacle while the
    // water still has the speed to run up it: it goes where it's aimed. A rise
    // above the head, or running out of speed, drops the uphill part.
    const over = up < 0 && (-up * gl * TUNE.headLook > liftOf(r) || (r.speed < TUNE.climbSpeed && !(r.boost > 0)));
    let bx = mx, bz = mz;
    if (over) { bx -= up * fx; bz -= up * fz; } // drop the uphill part
    if (up >= 0 || over) {
      bx += fx * wf * (over ? TUNE.fallUphill : TUNE.fallDrift);
      bz += fz * wf * (over ? TUNE.fallUphill : TUNE.fallDrift);
    }
    const bl = Math.sqrt(bx * bx + bz * bz);
    if (bl > 1e-6) { mx = bx / bl; mz = bz / bl; }
  }
  // Momentum takes up new water over a second or two, so a pulse arriving
  // swells the river's pace instead of jolting it.
  r.mass = (r.mass ?? 1) + (1 + TUNE.speedPerSize * (r.size - 1) - (r.mass ?? 1)) * TUNE.massEase;
  const mass = r.mass;
  const along = onLake ? 0 : -(g.x * mx + g.z * mz); // downhill slope along the way the water goes; a lake is level
  // Level water (a lake, a flat) doesn't push or brake: what you carry in
  // carries on, fading slowly, never below the base speed.
  const level = onLake || gl < TUNE.flatSlope;
  // Forest is rough ground (Manning's n for a wooded floodplain runs 3-4x
  // pasture's): a river too small to knock the trees down is slowed right
  // down among them, but never walled in; a big one flattens them.
  r.wet = onLake ? 0 : wetBed(world, cHere, me);
  const drag = (world.trees?.[cHere] && !breaksTrees(r) ? TUNE.forestDrag : 1) * (tt.fast?.[cHere] && !onLake ? TUNE.canyonBoost : 1) * (1 + TUNE.wetBoost * r.wet);
  const glideKeep = 1 - (1 - TUNE.levelGlide) / Math.max(1, r.size); // more water, more momentum: twice the size fades half as fast
  const target = (level ? Math.max(TUNE.baseSpeed * mass, Math.min(TUNE.maxSpeed * mass, r.speed * glideKeep))
    : Math.max(TUNE.minSpeed, Math.min(TUNE.maxSpeed * mass, (TUNE.baseSpeed + (along >= 0 ? TUNE.satSpeed * (1 - Math.exp(-along / TUNE.satSlope)) : TUNE.slopeSpeed * along)) * mass))) * drag;
  // Momentum (owner, 2026-11-30): more water carries speed further. Level ground and lakes as before. Downhill, speed
  // above what the slope gives fades with a half-life of excessHalf s x weight (it used to drop to the slope's speed
  // in about a second, so a gentle downhill braked harder than the flat). Climbs and forest ease down by weight.
  const heft = weightOf(r), inTrees = !!world.trees?.[cHere] && !breaksTrees(r);
  if (target > r.speed) r.speed += (target - r.speed) * TUNE.speedEase;
  else if (level) r.speed += (target - r.speed) * TUNE.slowEase / r.size;
  else if (along >= 0 && !inTrees) r.speed = target + (r.speed - target) * (1 - 0.6931 / (TUNE.excessHalf * heft * TICK_HZ));
  else r.speed += (target - r.speed) * TUNE.slowEase / heft;
  // Climbing always costs speed, boosted or surging too (owner: going over higher ground should slow it).
  if (!onLake && along < 0) {
    const keep = 1 - (TUNE.climbDrag * Math.min(1, -along / 0.05)) / heft; // more water pushes further up (by weight, 2026-11-30)
    r.speed *= keep;
    if (r.boostSpeed) r.boostSpeed = Math.max(TUNE.gougeFloor, r.boostSpeed * keep); // a skill's floor holds on a climb
    if (r.surgeSpeed) r.surgeSpeed = Math.max(TUNE.surgeFloor, r.surgeSpeed * keep);
  }
  // Boosted: the speed it had plus the boost (less what climbs cost), built up over the build ticks.
  if (r.boost > 0) {
    const u = r.boostBuild ? Math.min(1, (r.boostLen - r.boost + 1) / r.boostBuild) : 1;
    r.speed = Math.max(r.speed, r.boostFrom + (r.boostSpeed - r.boostFrom) * easeIn(u));
  }
  if (r.surgeT >= 0) {
    const u = r.surgeBuild ? Math.min(1, (r.surgeT + 1) / r.surgeBuild) : 1;
    r.speed = Math.max(r.speed, r.surgeFrom + (r.surgeSpeed - r.surgeFrom) * easeIn(u));
  }
  r.depth = depthOf(r);

  // More water stands taller at the head: rises that would stop a small river
  // don't stop a big one.
  let ceiling = r.low + TUNE.climb + liftOf(r);
  let v = r.speed;
  let nx = r.x + mx * v * DT, nz = r.z + mz * v * DT;
  if (r.stuck) {
    // Free as soon as the way it's aimed, or the way out, is open: it goes
    // that way (the heading first) and the pool runs out after it.
    const step = Math.max(TUNE.minSpeed, TUNE.baseSpeed * mass) * DT * 3, d = routeDir();
    const ways = [{ x: r.dx, z: r.dz }, d].filter(Boolean);
    const open = ways.find((w) => surfaceAt(world, r.x + w.x * step, r.z + w.z * step, me) <= ceiling);
    if (open) {
      r.stuck = false;
      r.stuckAt = world.tick; r.stuckX = r.x; r.stuckZ = r.z;
      mx = open.x; mz = open.z;
      v = r.speed = Math.max(r.speed, TUNE.baseSpeed * mass);
      nx = r.x + mx * v * DT; nz = r.z + mz * v * DT;
    } else {
      // Held: the pool keeps rising, and the water wears away the ground the
      // way it's pushing.
      r.low = Math.max(r.low, here) + TUNE.pool * r.size;
      wearAhead(world, r);
      r.speed = TUNE.minSpeed;
      if (!r.filling) world.events.push({ type: 'pond', river: r.idx, tick: world.tick });
      r.filling = true;
      r.depth = depthOf(r);
      return;
    }
  }
  // On a lake with no bank low enough to climb, the head makes for the lake's
  // lowest exit, its natural spill point or any river's outlet (a rival's too:
  // riding it out cuts into their channel). Nobody is trapped by a lake that
  // has drained below its rim.
  // First, though, a head pushed against a bank cuts its own way out: it
  // erodes the bank where it's aimed, faster for a bigger river, and once the
  // cut is down to its water it flows out there, cutting a new outlet. Only
  // a bank too high to cut in cutTicks sends it to the lowest exit.
  // (The shallow fringe round a lake counts: the head is still in its water.)
  const shore = onLake ? world.lakeOf[cHere] : r.cutLake >= 0 ? r.cutLake : underWater(world, cHere) ? r.leftLake : -1;
  // Judged where the player aims, not where the slope would turn the water.
  const px = r.x + r.dx * Math.max(v * DT, tt.cell * 0.5), pz = r.z + r.dz * Math.max(v * DT, tt.cell * 0.5);
  const ahead = shore >= 0 && r.exit < 0 ? surfaceAt(world, px, pz, me) : -Infinity;
  if (ahead > ceiling) {
    const at = cellIndex(tt, px, pz);
    const ax = at % tt.size, ay = (at - ax) / tt.size, bx = r.cutAt % tt.size, by = (r.cutAt - bx) / tt.size;
    if (r.cutAt < 0 || Math.abs(ax - bx) > 2 || Math.abs(ay - by) > 2) { r.cut = 0; r.cutTicks = 0; } // a new spot
    r.cutAt = at;
    r.cut += TUNE.bankCut * r.size;
    r.cutTicks++;
    r.cutLake = onLake ? -1 : shore; // on the rim: keep cutting the way it's aimed
    if (ahead - lakeLevel(world, shore) > TUNE.cutMax * r.size) {
      // A hill, not a rim: no cutting through that. Make for the lowest exit.
      setExit(world, r, shore); r.cut = 0; r.cutTicks = 0; r.cutAt = -1; r.cutLake = -1;
    } else if (r.cut >= ahead - ceiling) {
      // Through: the water runs out over the cut.
      r.low = ahead - TUNE.climb - liftOf(r) + 0.01;
      ceiling = r.low + TUNE.climb + liftOf(r);
      mx = r.dx; mz = r.dz; nx = px; nz = pz; // out through the cut, the way it's aimed
      r.cutLake = shore;
      r.cut = 0; r.cutTicks = 0; r.cutAt = -1;
    } else {
      world.digs.push({ r, x: px, z: pz, width: widthOf(r), depth: r.cut, bed: ahead - r.cut });
      if (r.cutTicks === 1) world.events.push({ type: 'cut', river: r.idx, tick: world.tick });
      if (r.cutTicks > TUNE.cutTicks) { setExit(world, r, shore); r.cut = 0; r.cutTicks = 0; r.cutAt = -1; r.cutLake = -1; }
      else {
        r.speed = Math.min(r.speed, TUNE.baseSpeed * mass);
        r.depth = depthOf(r);
        return;
      }
    }
  } else if (shore < 0) { r.cut = 0; r.cutTicks = 0; r.cutAt = -1; }
  if (r.exit >= 0) {
    // Along the water to the exit (never straight across a headland).
    const n = tt.size;
    let k = r.exitPath[r.exitStep], ex, ez, el;
    for (;;) {
      ex = ((k % n) / (n - 1) - 0.5) * tt.worldSize - r.x; ez = (Math.floor(k / n) / (n - 1) - 0.5) * tt.worldSize - r.z;
      el = Math.sqrt(ex * ex + ez * ez);
      if (el > tt.cell * 0.75 || r.exitStep >= r.exitPath.length - 1) break;
      k = r.exitPath[++r.exitStep];
    }
    if (el > tt.cell * 0.75) {
      v = Math.max(TUNE.baseSpeed * mass * 3, r.speed); // the lake's current carries it to the exit
      r.speed = v;
      const s = Math.min(v * DT, el);
      moveTo(world, r, r.x + (ex / el) * s, r.z + (ez / el) * s);
      afterMove(world, r);
      return;
    }
    // Through: the water stands at the exit now and runs on downhill.
    r.exit = -1; r.exitPath = null;
    r.low = Math.max(r.low, surfaceAt(world, r.x, r.z, me));
    r.route = r.low;
    const d = routeDir();
    if (d) { mx = d.x; mz = d.z; nx = r.x + mx * v * DT; nz = r.z + mz * v * DT; }
  }
  // A head bump's knock, fading: it moves the head only where the water could go anyway.
  if (r.kx || r.kz) {
    const kx = r.kx ?? 0, kz = r.kz ?? 0, tx = nx + kx * DT, tz = nz + kz * DT;
    r.kx = Math.abs(kx) < 1 ? 0 : kx * TUNE.headKnockDecay; r.kz = Math.abs(kz) < 1 ? 0 : kz * TUNE.headKnockDecay;
    if (surfaceAt(world, tx, tz, me) <= ceiling) { nx = tx; nz = tz; }
  }
  // A skill presses through: no bouncing off a rise while boosted or surging.
  // The head holds its heading and wears the ground ahead down, and goes on
  // as soon as it's through (the skill's speed floor keeps it pushing).
  if ((r.boost > 0 || r.surgeT >= 0) && !onLake && r.route === null && surfaceAt(world, nx, nz, me) > ceiling) {
    wearAhead(world, r, TUNE.pressWear * (r.boost > 0 ? 1 : 0.5), TUNE.pressWearMax);
    if (surfaceAt(world, nx, nz, me) > ceiling) {
      if (!r.pressing) world.events.push({ type: 'press', river: r.idx, tick: world.tick });
      r.pressing = true;
      r.depth = depthOf(r);
      return; // held right here this tick, still pushing the way it's aimed
    }
  }
  r.pressing = false;
  if (r.route === null && surfaceAt(world, nx, nz, me) > ceiling && gl > 1e-6) {
    // Slide along the contour, on the side the water is going.
    const ux = g.x / gl, uz = g.z / gl, d = mx * ux + mz * uz;
    const sx = mx - d * ux, sz = mz - d * uz, sl = Math.sqrt(sx * sx + sz * sz);
    if (sl > TUNE.slideMin) {
      mx = sx / sl; mz = sz / sl; v = r.speed * sl;
      nx = r.x + mx * v * DT; nz = r.z + mz * v * DT;
    }
  }
  if (r.route === null && onLake && surfaceAt(world, nx, nz, me) > ceiling) {
    // Blocked on a lake (a bank it couldn't cut, or one it topped with speed
    // and lost it climbing): the lake's current carries it to the lowest exit
    // rather than the fill route creeping along the shore.
    setExit(world, r, world.lakeOf[cHere]);
    if (r.exit >= 0) { r.depth = depthOf(r); return; }
  }
  if (r.route === null && surfaceAt(world, nx, nz, me) > ceiling) {
    const d = routeDir();
    if (d) {
      { r.route = here; r.routeAt = world.tick; }
      // Momentum carries on: blocked, the water swings off along its way out
      // at the speed it had (on a lake, at least base speed).
      v = onLake ? Math.max(TUNE.baseSpeed * mass, r.speed) : Math.max(TUNE.minSpeed, r.speed);
      r.speed = v;
      nx = r.x + d.x * v * DT; nz = r.z + d.z * v * DT;
    } else {
      nx = r.x; nz = r.z;
      r.speed *= 0.82; // (0.8: a 20% loss, now 18%)
    }
  }
  if (r.route !== null) {
    // Stuck in a hollow: a rushing river can't stop, so its water fills the
    // hollow, rising each tick, and the head waits until it spills over.
    const rise = surfaceAt(world, nx, nz, me) - ceiling, fill = TUNE.pool * r.size;
    if (rise > fill) {
      r.low += fill;
      r.speed = Math.min(r.speed, TUNE.minSpeed);
      if (!r.filling) world.events.push({ type: 'pond', river: r.idx, tick: world.tick });
      r.filling = true;
      r.depth = depthOf(r);
      return;
    }
    if (rise > 0) r.low += rise;
  }
  r.filling = false;
  // Running up a rise spends momentum (what lets it top the rise, see
  // liftOf): every metre climbed costs speed, so a long climb slows it
  // right down, and running down gives it back through the slope.
  const rise = surfaceAt(world, nx, nz, me) - here;
  if (rise > 0 && !onLake && !(r.boost > 0)) {
    // (Heavier water loses less speed per metre: mass carries a big river further up.)
    const v2 = r.speed * r.speed - (rise * TUNE.baseSpeed * TUNE.baseSpeed) / (TUNE.surgeLift * (r.mass ?? 1));
    r.speed = Math.max(TUNE.minSpeed, Math.sqrt(Math.max(0, v2)));
  }
  moveTo(world, r, nx, nz);
  afterMove(world, r);
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
// Bigger first; equal volumes fall back to id so ties never depend on order.
const biggerFirst = (a, b) => b.volume - a.volume || byId(a, b);

// Two heads touch: the deeper keeps its line, the shallower is knocked off it (and the deeper a little), apart
// along the line between them, fading through their own flow; the same pair can't collide again for headCool.
function bounceHeads(world, a, b, dx, dz) {
  const key = `${a.id}|${b.id}`, cool = (world.headBumps ??= new Map());
  if (world.tick < (cool.get(key) ?? -1)) return;
  cool.set(key, world.tick + TUNE.headCool);
  const [deep, shallow] = a.depth >= b.depth ? [a, b] : [b, a], sign = shallow === a ? 1 : -1;
  // Heads on the very same spot have no line between them: knock the shallower across the deeper's heading.
  if (Math.hypot(dx, dz) < 1e-3) { dx = -deep.dz * sign; dz = deep.dx * sign; }
  const d = Math.hypot(dx, dz) || 1, nx = dx / d, nz = dz / d; // from b toward a
  const ks = TUNE.headKnock, kd = TUNE.headKnock * TUNE.headKnockDeep;
  shallow.kx = (shallow.kx ?? 0) + sign * nx * ks; shallow.kz = (shallow.kz ?? 0) + sign * nz * ks;
  deep.kx = (deep.kx ?? 0) - sign * nx * kd; deep.kz = (deep.kz ?? 0) - sign * nz * kd;
  world.events.push({ type: 'bump', a: a.idx, b: b.idx, hitter: deep.idx, lossA: 0, lossB: 0, gainA: 0, gainB: 0, landed: true, x: (a.x + b.x) / 2, z: (a.z + b.z) / 2, tick: world.tick });
}

function resolveContacts(world) {
  const grace = Math.min(rule(world, 'graceMax') ?? Infinity, TUNE.graceTicks + TUNE.gracePerRiver * world.rivers.length);
  const rs = world.rivers.filter((r) => isRacing(r) && !r.dropping && world.tick - r.born >= grace);
  if (rs.length < 2) return;
  const { carve, owner } = world;
  // Contacts from last tick's channels and this tick's heads: [a, aDepth, b, bDepth, how].
  const contacts = new Map();
  const add = (a, da, b, db, how) => {
    const [p, dp, q, dq] = byId(a, b) < 0 ? [a, da, b, db] : [b, db, a, da];
    const key = `${p.id}|${q.id}`;
    const prev = contacts.get(key);
    // Two touches between the same pair: keep the bigger depth gap.
    if (!prev || Math.abs(dp - dq) > Math.abs(prev[1] - prev[3])) contacts.set(key, [p, dp, q, dq, how]);
  };
  const live = new Set(rs.map((r) => r.idx));
  const cuts = []; // heads in a rival's live channel: [a, aDepth, owner, channelDepth]
  for (const a of rs) {
    // Head in a rival's live channel: the channel's water is as deep as it was dug.
    const k = cellIndex(world.terrain, a.x, a.z);
    const o = owner[k];
    const inCh = o >= 0 && o !== a.idx && live.has(o) && carve[k] > TUNE.contactDepth && isLive(world, k);
    if (!TUNE.cutRide) { if (inCh) cuts.push([a, a.depth, world.rivers[o], carve[k], k]); } // head depth vs the channel as cut right here
    else trackChannel(world, a, inCh ? o : -1, k, cuts);
    // Draining comes only from channels (docs/collisions.md, owner 2026-11-14): a head in a rival's live channel,
    // by the deeper side, at channelDrain a second.
    if (inCh) add(a, a.depth, world.rivers[o], carve[k], 'channel');
    // Heads touching collide and bounce apart; no water changes hands or is lost (owner, 2026-11-16).
    for (const b of rs) {
      if (b.idx <= a.idx) continue;
      const reach = (widthOf(a) + widthOf(b)) / 2;
      const dx = a.x - b.x, dz = a.z - b.z;
      if (dx * dx + dz * dz < reach * reach) bounceHeads(world, a, b, dx, dz);
    }
  }
  // Amounts come from volumes at the start of the phase, so order can't matter.
  const start = new Map(rs.map((r) => [r, r.volume]));
  const lost = new Map(), top = new Map();
  const flows = [];
  for (const key of [...contacts.keys()].sort()) {
    const [p, dp, q, dq, how] = contacts.get(key);
    const [win, dw, lose, dl] = dp >= dq ? [p, dp, q, dq] : [q, dq, p, dp];
    const lead = (dw - dl) / Math.max(dl, 0.5), sh = crossShare(lead);
    if (sh <= 0) continue;
    const amount = start.get(lose) * (how === 'channel' ? TUNE.channelDrain / TICK_HZ : TUNE.siphonRate) * sh / TUNE.crossMax; // by the crossing curve, no deadband (2026-11-30)
    flows.push({ win, lose, amount, how });
    lost.set(lose, (lost.get(lose) ?? 0) + amount);
  }
  // Crossings (owner, 2026-11-30: cutting is the attack, between rivers of about equal size). A cut through a rival's
  // channel makes a crossing that lasts while both race. Every tick each channel's depth just upstream of it is read
  // (erosion keeps changing it), and the shallower river's pulses passing it lose crossShare(lead) to the deeper:
  // level takes nothing, 10% deeper 8%, 25% 17%, twice as deep 33%, never over crossMax. The shallower river cutting
  // back across the deeper one's channel ends the crossing. (Replaces capture and the fixed junction share.)
  const crossings = (world.crossings ??= new Map());
  for (const [a, , b, , k] of cuts) {
    const [p, q] = byId(a, b) < 0 ? [a, b] : [b, a], key = `${p.id}|${q.id}`, was = crossings.get(key);
    if (was) {
      const d = crossingDepths(world, was);
      if (d && d[a === was.p ? 0 : 1] < d[a === was.p ? 1 : 0]) { // the shallower cut back: it ends here
        crossings.delete(key);
        world.junctions.delete(`${p.id}|${q.id}`); world.junctions.delete(`${q.id}|${p.id}`);
        world.events.push({ type: 'recapture', river: a.idx, from: b.idx, tick: world.tick });
        continue;
      }
    }
    const t = world.terrain, n = t.size, x = ((k % n) / (n - 1) - 0.5) * t.worldSize, z = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize;
    crossings.set(key, { p, q, ip: nearestIndex(world, p, k), iq: nearestIndex(world, q, k), made: was?.made ?? world.tick });
    if (!was) world.events.push({ type: 'junction', from: b.idx, to: a.idx, x, z, tick: world.tick });
  }
  for (const key of [...crossings.keys()].sort()) {
    const c = crossings.get(key), fwd = `${c.p.id}|${c.q.id}`, back = `${c.q.id}|${c.p.id}`;
    if (!isRacing(c.p) || !isRacing(c.q)) { crossings.delete(key); world.junctions.delete(fwd); world.junctions.delete(back); continue; }
    const d = crossingDepths(world, c);
    if (!d) continue; // a channel overwritten there: keep last tick's
    const [dp, dq] = d, pDeep = dp >= dq, deep = pDeep ? dp : dq, shallow = pDeep ? dq : dp;
    const share = crossShare((deep - shallow) / Math.max(shallow, 0.5));
    const [win, lose, iw, il] = pDeep ? [c.p, c.q, c.ip, c.iq] : [c.q, c.p, c.iq, c.ip];
    world.junctions.delete(pDeep ? back : fwd);
    if (share <= 0) { world.junctions.delete(pDeep ? fwd : back); continue; }
    world.junctions.set(`${lose.id}|${win.id}`, { from: lose, to: win, made: c.made, until: Infinity, share, s: lose.path[Math.min(il, lose.path.length - 1)].s, at: iw, live: true });
  }
  for (const jk of [...world.junctions.keys()].sort()) {
    const j = world.junctions.get(jk);
    if (world.tick >= j.until || !isRacing(j.from) || !isRacing(j.to)) world.junctions.delete(jk);
  }
  if (!flows.length) return;
  // Net each pair to one flow, so a pair never trades water both ways in a tick.
  const net = new Map();
  for (const f of flows) {
    const fwd = byId(f.win, f.lose) < 0;
    const key = fwd ? `${f.win.id}|${f.lose.id}` : `${f.lose.id}|${f.win.id}`;
    const n = net.get(key) ?? { p: fwd ? f.win : f.lose, q: fwd ? f.lose : f.win, amount: 0, how: f.how };
    n.amount += fwd ? f.amount : -f.amount;
    net.set(key, n);
  }
  flows.length = 0;
  lost.clear();
  for (const key of [...net.keys()].sort()) {
    const n = net.get(key);
    if (n.amount === 0) continue;
    const [win, lose] = n.amount > 0 ? [n.p, n.q] : [n.q, n.p];
    // Hysteresis: a pair whose water ran the other way moments ago doesn't
    // flip on a hair's change in depth; it holds until the new way has led
    // for pairHold ticks.
    const held = world.pairs.get(key);
    if (held && held.win !== win && world.tick - held.tick < TUNE.pairHold) continue;
    if (!held || held.win !== win) world.pairs.set(key, { win, tick: world.tick });
    // Capped at half the gap between them, so one tick's transfer never
    // overshoots and turns the contest round by itself.
    const gap = (win.depth - lose.depth) / Math.max(win.depth, 0.5);
    const amount = Math.min(Math.abs(n.amount), Math.max(0, gap) * 0.5 * lose.volume);
    flows.push({ win, lose, amount, how: n.how });
    lost.set(lose, (lost.get(lose) ?? 0) + amount);
  }
  for (const f of flows) {
    // Scale down evenly if one river is being drained from several sides at once.
    const total = lost.get(f.lose), cap = start.get(f.lose) * TUNE.siphonCap;
    const amount = total > cap ? (f.amount * cap) / total : f.amount;
    grow(f.lose, -amount);
    grow(f.win, amount);
    world.events.push({ type: 'siphon', from: f.lose.idx, to: f.win.idx, amount, how: f.how, tick: world.tick });
    if (!top.has(f.lose) || amount > top.get(f.lose).amount) top.set(f.lose, { by: f.win, amount });
  }
  for (const r of [...top.keys()].sort(byId)) {
    if (r.volume >= knockoutFloor(r)) continue;
    const by = top.get(r).by;
    r.out = { by: by.id, tick: world.tick };
    // What's left of a river knocked out runs on into the one that drained it, so
    // no water leaves the world (T178: the sink barely curbed the snowball and lost
    // about 16% of a crowded field's water per race).
    const gain = TUNE.knockoutHandoff ? r.volume : 0;
    if (gain > 0) { grow(by, gain); grow(r, -gain); }
    world.events.push({ type: 'merge', winner: by.idx, loser: r.idx, gain, how: 'drained', tick: world.tick });
  }
}

// How far down the slope a point is: 0 at the summit end, 1 at the sea end.
export function slopeT(world, x, z) {
  if (isSummit(world)) { const t = world.terrain, k = cellIndex(t, x, z); return t.along[k]; } // 0 at the peak, 1 at the sea
  const t = world.terrain, u = (x * t.axis.x + z * t.axis.y) / (t.worldSize / 2) - t.shift;
  return (u + t.long) / (2 * t.long);
}

// Where the heat front stands (as slopeT), or -Infinity before it starts.
export function heatFront(world) {
  if (isSummit(world)) return -Infinity; // no heat wave down a peak with the sea all round
  const ticks = world.tick - TUNE.heatStart;
  if (ticks < 0) return -Infinity;
  const t = world.terrain;
  return -0.02 + (ticks * TUNE.heatSpeed * DT) / (2 * t.long * (t.worldSize / 2));
}

// Drop clouds this tick: each drains into every river inside it, equally, at
// most water0/cloudDrain a tick, shrinking as it empties and rising as it
// lightens. Once every river has landed, what's left goes into the sky.
// Falling drops that touch and are closing knock each other apart: the
// closing speed, split by weight (a heavier drop is pushed less), becomes a
// fading sideways knock, and each loses water to spray (into the sky store) in
// proportion to how hard it was knocked. Pairs in id order, so the result never
// depends on the order rivers were added.
// The descent's opening (the client's comet shot): no bumps while it plays.
export const calm = (r) => (r.fallT ?? 0) < TUNE.dropCalm;

function dropBumps(world) {
  const falling = world.rivers.filter((r) => isRacing(r) && r.dropping).sort(byId);
  // Slipstream: a drop flying close behind another, at its height, glides faster
  // next tick (less air to push), so a chaser can close on a drop as fast as itself.
  for (const r of falling) {
    r.draft = falling.some((o) => {
      if (o === r) return false;
      const ox = o.x - r.x, oz = o.z - r.z, along = ox * r.dx + oz * r.dz, across = Math.abs(ox * r.dz - oz * r.dx);
      return along > 0 && along < TUNE.draftLength && across < TUNE.draftWidth && Math.abs(o.alt - r.alt) < TUNE.bumpDepth;
    });
  }
  const bumps = (world.bumps ??= new Map());
  for (let i = 0; i < falling.length; i++) for (let j = i + 1; j < falling.length; j++) {
    const a = falling[i], b = falling[j];
    const dx = b.x - a.x, dz = b.z - a.z, d = Math.hypot(dx, dz);
    if (d > TUNE.bumpRadius || Math.abs(a.alt - b.alt) > TUNE.bumpDepth) continue;
    if (calm(a) || calm(b)) continue; // the opening shot: nobody can be hit while they can't steer
    const key = `${a.id}|${b.id}`;
    if (world.tick < (bumps.get(key) ?? -1)) continue;
    const nx = d > 1e-6 ? dx / d : 1, nz = d > 1e-6 ? dz / d : 0;
    const va = a.glideV ?? TUNE.glideSpeed, vb = b.glideV ?? TUNE.glideSpeed;
    const close = (a.dx * va + (a.kx ?? 0) - b.dx * vb - (b.kx ?? 0)) * nx + (a.dz * va + (a.kz ?? 0) - b.dz * vb - (b.kz ?? 0)) * nz;
    if (close <= TUNE.bumpMin) continue; // drifting apart, or only brushing
    // Only a ram is a bump (owner 2026-11-17: bumping should be more involved): one of them is dashing into the
    // other. Drops that merely cross pass by: 50-70 accidental touches a race spilled as much water as every cloud gave.
    if (TUNE.ramOnly && !(a.dashT > 0) && !(b.dashT > 0)) continue;
    bumps.set(key, world.tick + TUNE.bumpCool);
    const ma = Math.max(0.2, a.size), mb = Math.max(0.2, b.size);
    const ka = close * TUNE.bumpKnock * (mb / (ma + mb)), kb = close * TUNE.bumpKnock * (ma / (ma + mb));
    a.kx = (a.kx ?? 0) - nx * ka; a.kz = (a.kz ?? 0) - nz * ka;
    b.kx = (b.kx ?? 0) + nx * kb; b.kz = (b.kz ?? 0) + nz * kb;
    // Water lost to spray. With bumpSteal (the battle rule): the side that hit with more
    // momentum (water x speed into the other) wins; the loser spills water in proportion
    // to how hard it was hit, the winner soaks up most of it and spills a little itself.
    // Without it: both lose, the harder knocked and the rammed one more (the old rule).
    const ca = Math.max(0, (a.dx * va) * nx + (a.dz * va) * nz), cb = Math.max(0, -((b.dx * vb) * nx + (b.dz * vb) * nz));
    let la, lb, ga = 0, gb = 0;
    if (TUNE.bumpSteal) {
      const pa = a.volume * (ca + 1), pb = b.volume * (cb + 1), aWins = pa > pb || (pa === pb && a.id < b.id);
      const [win, lose, kl] = aWins ? [a, b, kb] : [b, a, ka];
      // A ram takes a real share (Burnout's takedown pays the hitter in what wins the race, bs flood-152).
      const spill = TUNE.ramOnly ? Math.min(lose.volume * TUNE.ramTake, Math.max(0, lose.volume - TUNE.ramFloor * TUNE.startVolume)) : Math.min(lose.volume * TUNE.bumpLossMax, lose.volume * TUNE.bumpLoss * 2 * (kl / TUNE.glideSpeed));
      const winSpill = spill * TUNE.bumpWinLoss, take = spill * TUNE.bumpTransfer;
      if (aWins) { lb = spill; la = winSpill; ga = take; } else { la = spill; lb = winSpill; gb = take; }
    } else {
      const ramA = ca + cb > 0 ? ca / (ca + cb) : 0.5;
      const lose = (r, k, ram) => Math.min(r.volume * TUNE.bumpLossMax, r.volume * TUNE.bumpLoss * (k / TUNE.glideSpeed) * (1.5 - ram));
      la = lose(a, ka, ramA); lb = lose(b, kb, 1 - ramA);
      const take = TUNE.bumpTransfer * Math.max(la, lb);
      if (la < lb) ga = take; else gb = take;
    }
    // The hitter (more of its own speed into the other) is checked: slowed for a second.
    // The one hit darts away, faster for half a second, so a bump never pins a drop down.
    const aHits = ca > cb || (ca === cb && a.id < b.id), [hitter, hit] = aHits ? [a, b] : [b, a];
    hitter.recoilT = TUNE.bumpRecoilTicks; hit.burstT = TUNE.bumpBurstTicks;
    hit.hitBy = { id: hitter.id, tick: world.tick };
    grow(a, ga - la); grow(b, gb - lb);
    world.sky = (world.sky ?? 0) + la + lb - ga - gb;
    world.events.push({ type: 'bump', a: a.idx, b: b.idx, hitter: hitter.idx, lossA: la, lossB: lb, gainA: ga, gainB: gb, x: (a.x + b.x) / 2, z: (a.z + b.z) / 2, tick: world.tick });
  }
}

function dropClouds(world) {
  const clouds = world.clouds;
  if (!clouds) return;
  const falling = world.rivers.some((r) => isRacing(r) && r.dropping);
  for (const c of clouds) {
    if (c.low) continue;
    const inside = (c.inside ?? []).sort(byId);
    c.inside = [];
    if (!falling && c.water > 0) { world.sky = (world.sky ?? 0) + c.water; c.water = 0; c.taken = -2; continue; }
    if (!inside.length || c.water <= 0) continue;
    const drain = Math.min(c.water, c.water0 / TUNE.cloudDrain), share = drain / inside.length;
    c.water -= drain;
    for (const r of inside) {
      grow(r, share);
      world.events.push({ type: 'cloud', river: r.idx, amount: share, cloud: c.id, tick: world.tick });
    }
    c.radius = Math.max(TUNE.cloudRadius * 0.25, TUNE.cloudRadius * 1.2 * Math.cbrt(c.water / (TUNE.cloudWater[1] * TUNE.dropCloudShare)));
    c.alt += TUNE.cloudLift * (drain / c.water0);
    if (c.water <= 0) c.taken = inside[0].idx;
  }
}

// The water cycle's ledger. The source pump is the one place water comes from
// nothing: it replaces what each channel loses to evaporation and seepage, so
// the river's volume holds, and the losses go to the sky (storms) and the
// ground store (springs, later). Water reaching the sea is counted there.
function waterCycle(world) {
  const w = (world.water ??= { pumped: 0, sky: 0, ground: 0, sea: 0 });
  for (const r of world.rivers) {
    if (!isRacing(r) || r.dropping || !r.path.length) continue;
    const area = r.path[r.path.length - 1].s * widthOf(r);
    const evap = area * TUNE.evapRate, seep = area * TUNE.seepRate;
    world.sky = (world.sky ?? 0) + evap;
    w.ground += seep;
    w.pumped += evap + seep;
  }
  w.sky = world.sky ?? 0;
}

// Weather, once per tick: the heat front dries the lakes it has passed;
// storms rain into whatever is under them. Placed from the state of
// the race and a seeded stream, so every machine agrees.
function weather(world) {
  const front = heatFront(world);
  const racing = world.rivers.filter((r) => isRacing(r) && !r.dropping).sort(byId);
  if (front > -Infinity) {
    if (world.tick === TUNE.heatStart) world.events.push({ type: 'heat', tick: world.tick });
    if ((world.tick - TUNE.heatStart) % TUNE.heatEvery === 0) {
      const t = world.terrain, n = t.size;
      for (const l of world.lakes) {
        const x = (l.gx / (n - 1) - 0.5) * t.worldSize, z = (l.gy / (n - 1) - 0.5) * t.worldSize;
        if (slopeT(world, x, z) >= front || world.lakeVol[l.id] <= 0) continue;
        const dry = Math.min(world.lakeVol[l.id], world.lakeCap[l.id] * TUNE.heatDrop / lakeSpan(world, l.id));
        world.lakeVol[l.id] -= dry;
        world.sky = (world.sky ?? 0) + dry; // up into the sky, for the next storm
        world.events.push({ type: 'evaporate', lake: l.id, amount: dry, tick: world.tick });
      }
    }
  }
  // Storms: each one forms at a random spot past the first quarter of the
  // course and heads off in a random direction, raining steadily as it goes
  // (it shrinks as it empties) and raining into every river (head or channel)
  // and lake under it. A river under it costs the storm double what it gains.
  // Up to stormMax storms at once; after one ends the next waits stormGap.
  if (world.storms.length < TUNE.stormMax && world.tick >= (world.stormNext ?? TUNE.stormStart) && racing.length && (world.sky ?? 0) >= TUNE.stormMinWater) {
    const rng = stream(world.terrain.seed, `storm:${world.tick}:${world.storms.length}`);
    // Around the middle of the field: the mean slope position of the rivers
    // from 3rd place to 3rd from last (the two out front and the two at the
    // back don't pull it), never above the first quarter of the course.
    const landed = racing.filter((r) => !r.dropping);
    const ts = (landed.length ? landed : racing).map((r) => slopeT(world, r.x, r.z)).sort((a, b) => b - a);
    const mid = ts.length >= 5 ? ts.slice(2, ts.length - 2) : ts;
    const hi = mid[0], lo = mid[mid.length - 1], mean = mid.reduce((a, b) => a + b, 0) / mid.length;
    const tAt = Math.min(0.95, Math.max(0.25, Math.min(hi, Math.max(lo, mean + (rng() - 0.5) * (hi - lo)))));
    const t = world.terrain, ax = t.axis.x, az = t.axis.y, half = t.worldSize / 2, span = TUNE.stormSpan;
    let x, z;
    if (isSummit(world)) {
      // Over the middle of the field: near a river from the middle of the standings.
      const mids = standings(world).filter((r) => isRacing(r) && !r.dropping), m = mids[mids.length >> 1] ?? landed[0] ?? racing[0];
      x = m.x + (rng() * 2 - 1) * 3000; z = m.z + (rng() * 2 - 1) * 3000;
    } else {
      const u = (tAt * 2 * t.long - t.long + t.shift) * half, side = (rng() * 2 - 1) * span * 0.7;
      x = ax * u - az * side; z = az * u + ax * side;
    }
    const heading = rng() * Math.PI * 2;
    const speed = TUNE.stormSpeed[0] + (TUNE.stormSpeed[1] - TUNE.stormSpeed[0]) * rng();
    const ticks = Math.ceil(((2 * span) / speed) * TICK_HZ);
    const water = Math.min(world.sky, TUNE.stormMaxWater);
    world.sky -= water;
    const s = { id: world.tick * 4 + world.storms.length, x, z, vx: Math.cos(heading) * speed, vz: Math.sin(heading) * speed, until: world.tick + ticks, radius: TUNE.stormRadius, water, water0: water, drizzle: water / ticks };
    world.storms.push(s);
    world.events.push({ type: 'storm', on: true, id: s.id, x, z, radius: s.radius, tick: world.tick });
  }
  const t = world.terrain, n = t.size;
  for (const s of [...world.storms]) {
    if (world.tick >= s.until || s.water <= 0) {
      world.sky = (world.sky ?? 0) + Math.max(0, s.water); // what it didn't rain goes back up
      world.storms.splice(world.storms.indexOf(s), 1);
      world.stormNext = world.tick + TUNE.stormGap;
      world.events.push({ type: 'storm', on: false, id: s.id, tick: world.tick });
      continue;
    }
    s.x += s.vx * DT;
    s.z += s.vz * DT;
    // Off the island (past the summit, the sea or the sides), it's gone.
    const st = slopeT(world, s.x, s.z), side = -s.x * t.axis.y + s.z * t.axis.x;
    if (isSummit(world) ? st >= 1 : st < 0 || st > 1.05 || Math.abs(side) > TUNE.stormSpan * 1.1) s.until = world.tick;
    const ledger = (world.water ??= { pumped: 0, sky: 0, ground: 0, sea: 0 });
    // It rains as it travels, onto the ground, and shrinks as it empties.
    const drizzle = Math.min(s.water, s.drizzle);
    s.water -= drizzle; ledger.ground += drizzle;
    s.radius = TUNE.stormRadius * Math.max(0.35, Math.sqrt(Math.max(0, s.water) / s.water0));
    const r2 = s.radius * s.radius;
    for (const r of racing) {
      // Rain on the head counts in full; rain on the channel behind it counts
      // for the share of the storm's width the channel runs under.
      let wet = (r.x - s.x) ** 2 + (r.z - s.z) ** 2 <= r2 ? 1 : 0;
      if (!wet && r.path.length) {
        let under = 0;
        for (let k = r.path.length - 1, prev = null; k >= 0; k -= 4) {
          const p = r.path[k];
          const inside = (p.x - s.x) ** 2 + (p.z - s.z) ** 2 <= r2;
          if (inside && prev) under += Math.abs(prev.s - p.s);
          prev = inside ? p : null;
        }
        wet = Math.min(1, under / (2 * s.radius));
      }
      if (wet <= 0) continue;
      const rain = Math.min(s.water / 2, TUNE.stormRain * wet);
      if (rain <= 0) break;
      s.water -= 2 * rain; ledger.ground += rain; // double off the cloud: half soaks in
      if (r.inLake >= 0) world.lakePending[r.inLake] += rain;
      else grow(r, rain);
      r.rained = world.tick;
    }
    // Lakes under it fill, more the more of them it covers.
    for (const l of world.lakes) {
      const lx = (l.gx / (n - 1) - 0.5) * t.worldSize, lz = (l.gy / (n - 1) - 0.5) * t.worldSize;
      const reach = s.radius + Math.sqrt(l.cells) * t.cell * 0.5;
      if ((lx - s.x) ** 2 + (lz - s.z) ** 2 > reach * reach) continue;
      const rain = Math.min(Math.max(0, s.water), TUNE.stormLakeRain * Math.min(l.cells, TUNE.lakeCellCap));
      s.water -= rain;
      world.lakePending[l.id] += rain;
    }
  }
}

// Water between rivers and lakes, once per tick. A lake is a reservoir:
// - every river pours its discharge into the lake its head is in and into every
//   lake upstream of it that it flowed through; the river's own volume holds
//   while its head is in a lake (the lake is part of its body);
// - a lake drains through the outlets of the rivers that left it: each lip is
//   the ground where the outlet was cut, minus how deep it's cut. Only water
//   standing over a lip flows out, by weir law (head^1.5, times outlet width),
//   so a deeper or wider outlet takes more, whoever got there first; what
//   flows through erodes the outlet deeper, faster with more water over the
//   lip and a bigger river, slowing as the lake falls to the lip; a river's
//   own water passing through is no gain, only what drains out beyond it;
// - more in than out and the level rises, past the lips and past the rim:
//   over the rim it spills into a channel nobody owns, which runs dry once the
//   level falls back. A river whose head is in a spill channel takes its water;
// - you grow only by what leaves through your outlets, never by stored water.
function hydrology(world) {
  const L = world.lakes.length, cap = world.lakeCap, vol = world.lakeVol, t = world.terrain;
  const inflow = world.lakePending;
  world.lakePending = new Float64Array(L);
  const outlets = []; // [lake, river, outlet]
  const flowing = world.rivers.filter((r) => isRacing(r) && !r.dropping).sort(byId);
  for (const r of flowing) {
    r.inflow = 0;
    // (Rivers pour into lakes in pulses, see pulses().)
    for (const [lake, o] of r.via) {
      if (lake === r.inLake) continue; // your own head is in it: you don't drain it
      outlets.push([lake, r, o]);
    }
  }
  const give = (r, q) => {
    // Water reaching a river whose head is in a lake goes into that lake.
    if (r.inLake >= 0) world.lakePending[r.inLake] += q;
    else { grow(r, q); r.inflow += q; }
  };
  const want = new Float64Array(L), lowLip = new Float64Array(L).fill(Infinity);
  for (let lake = 0; lake < L; lake++) { vol[lake] += inflow[lake]; world.lakeIn[lake] = inflow[lake]; }
  const open = [];
  for (const [lake, r, o] of outlets) {
    const lip = t.filled[o.cell] - o.e;
    const h = Math.min(TUNE.outletMax, lakeLevel(world, lake) - lip);
    if (h <= 0) continue;
    const q = TUNE.outletK * (o.w / TUNE.width) * h * Math.sqrt(h);
    open.push([lake, r, o, q, h]);
    want[lake] += q;
    if (lip < lowLip[lake]) lowLip[lake] = lip;
  }
  // No outlet drains a lake below its own lip: the total is capped by the
  // water standing over the lowest open lip.
  const scale = new Float64Array(L).fill(1);
  for (let lake = 0; lake < L; lake++) {
    if (!want[lake]) continue;
    const avail = vol[lake] - lakeVolAt(world, lake, lowLip[lake]);
    if (want[lake] > avail) scale[lake] = Math.max(0, avail) / want[lake];
  }
  const out = new Float64Array(L);
  for (const [lake, r, o, w, h] of open) {
    const q = w * scale[lake];
    if (q <= 0) continue;
    vol[lake] -= q;
    out[lake] += q;
    // Rivers' water passing through is already theirs: only what drains out
    // beyond it (the lake's stored water, rain) makes you bigger.
    // (Rivers' water passing through is on account at the lake: it flows
    // out again first, and only the lake's own water beyond it is a gain.)
    const through = Math.min(q, world.lakeFlow[lake]);
    world.lakeFlow[lake] -= through;
    const gain = q - through;
    // It joins the river at the outlet and comes down with the next pulse.
    if (gain > 0) {
      feed(r, o.at ?? 0, gain);
      r.inflow += gain;
      r.lakeTaken = (r.lakeTaken ?? 0) + gain; // lake water shortens skill cooldowns (coolOf)
      (r.lakeFeeds ??= new Map()).set(o.at ?? 0, lake); // that pulse is this lake's water
    }
    // Erosion follows the water over the lip and the river's volume: a high
    // lake and a big river cut fast; as the lake drops to the lip it slows.
    o.e = Math.min(t.filled[o.cell] - SEA_LEVEL - 0.5, outletFloor(world, lake, o.cell), o.e + TUNE.erodeK * TUNE.pebbleWear * h * r.size); // pebble wears slowly
  }
  // Over the rim: spill.
  for (let lake = 0; lake < L; lake++) {
    const hs = lakeLevel(world, lake) - world.lakeBrim[lake];
    let sp = world.spills.get(lake);
    if (hs <= 0 || world.lakeOutlet[lake] < 0) {
      if (sp?.on) { sp.on = false; sp.flow = 0; world.events.push({ type: 'overflow', lake, on: false, tick: world.tick }); }
      world.lakeOut[lake] = out[lake];
      continue;
    }
    if (!sp) { sp = spillChannel(world, lake); world.spills.set(lake, sp); }
    if (!sp.on) { sp.on = true; world.events.push({ type: 'overflow', lake, on: true, tick: world.tick }); }
    const q = Math.min(vol[lake] - cap[lake], TUNE.spillK * hs * Math.sqrt(hs));
    vol[lake] -= q;
    sp.flow = q;
    out[lake] += q;
    world.lakeOut[lake] = out[lake];
    // Rivers with their head in the spill channel share it by depth; the rest
    // runs on into the lake (if any) the channel ends in.
    const taps = flowing.filter((r) => r.inLake < 0 && sp.cells.has(cellIndex(t, r.x, r.z)));
    const dsum = taps.reduce((a, r) => a + r.depth, 0);
    for (const r of taps) give(r, (q * r.depth) / dsum);
    if (!taps.length && sp.into >= 0) world.lakePending[sp.into] += q;
  }
}

// A lake breaks: breachShare of its water runs down its spill path as a wave (see runWaves).
export function breach(world, lake, by, chain) {
  if (world.breached.has(lake) || world.lakeOutlet[lake] < 0) return;
  let sp = world.spills.get(lake);
  if (!sp) { sp = spillChannel(world, lake); world.spills.set(lake, sp); }
  if (!sp.path.length) return;
  world.breached.add(lake);
  const water = by ? world.lakeVol[lake] * TUNE.breachShare : Math.max(0, world.lakeVol[lake] - world.lakeCap[lake]); // a domino lets go what overfills it
  world.lakeVol[lake] -= water;
  const t = world.terrain, n = t.size, k = sp.path[0];
  world.waves.push({ lake, path: sp.path, into: sp.into, pos: 0, water, by: by ? by.idx : -1, chain, rode: new Set() });
  world.events.push({ type: 'breach', lake, river: by ? by.idx : -1, chain, water, x: ((k % n) / (n - 1) - 0.5) * t.worldSize, z: (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize, tick: world.tick });
}

// Waves from broken lakes run down their spill paths; rivers near the front ride them, the rest of the water pours into
// the next lake down (which may break in turn) or the sea. Nothing is made or lost: the wave is the lake's water.
export function runWaves(world) {
  if (!world.waves.length) return;
  const t = world.terrain, n = t.size, keep = [];
  for (const w of world.waves) {
    w.pos += TUNE.waveSpeed * DT;
    const i = Math.min(w.path.length - 1, Math.floor(w.pos / t.cell)), k = w.path[i];
    const fx = ((k % n) / (n - 1) - 0.5) * t.worldSize, fz = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize;
    w.x = fx; w.z = fz;
    for (const r of world.rivers.filter((o) => isRacing(o) && !o.dropping && !w.rode.has(o.idx)).sort(byId)) {
      if ((r.x - fx) ** 2 + (r.z - fz) ** 2 > TUNE.waveReach ** 2 || w.water <= 0) continue;
      w.rode.add(r.idx);
      const take = Math.min(w.water, TUNE.startVolume * TUNE.waveGift);
      w.water -= take; grow(r, take);
      r.surgeT = 0; r.surgeBuild = 0; r.surgeFrom = r.speed; r.surgeLen = TUNE.waveTicks;
      r.surgeSpeed = Math.max(r.speed, TUNE.waveCarry * TUNE.maxSpeed);
      r.surgeAt = Math.max(r.surgeAt ?? 0, world.tick + r.surgeLen);
      world.events.push({ type: 'wave-ride', river: r.idx, lake: w.lake, amount: take, tick: world.tick });
    }
    if (w.pos < w.path.length * t.cell) { keep.push(w); continue; }
    if (w.into >= 0) {
      world.lakeVol[w.into] += w.water;
      if (w.chain < TUNE.breachChain && world.lakeVol[w.into] > world.lakeCap[w.into] * (1 + TUNE.breachOver)) breach(world, w.into, null, w.chain + 1);
    } else (world.water ??= { pumped: 0, sky: 0, ground: 0, sea: 0 }).sea += w.water;
  }
  world.waves = keep;
}

// A lake's spill channel: from its spill point down the fill's downhill tree
// to the sea, the next lake, or spillCells long. Cut once, shallow, owned by
// nobody; it never erodes, so it stays a temporary channel.
function spillChannel(world, lake) {
  const t = world.terrain, n = t.size, path = [], cells = new Set();
  let k = world.lakeOutlet[lake], into = -1;
  while (k >= 0 && path.length < TUNE.spillCells) {
    if (world.lakeOf[k] >= 0 && world.lakeOf[k] !== lake) { into = world.lakeOf[k]; break; }
    if (t.filled[k] <= SEA_LEVEL) break;
    path.push(k);
    k = downhill(t, k);
  }
  const rad = Math.max(1, Math.round(TUNE.spillWidth / 2 / t.cell));
  for (const c of path) {
    const cx = c % n, cy = (c - cx) / n;
    for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x < 1 || y < 1 || x >= n - 1 || y >= n - 1 || dx * dx + dy * dy > rad * rad) continue;
      const j = y * n + x;
      cells.add(j);
      if (world.owner[j] >= 0 || underWater(world, j) || t.filled[j] <= SEA_LEVEL) continue;
      const v = Math.min(TUNE.spillDepth * (1 - (dx * dx + dy * dy) / (rad * rad + 1)), t.height[j] - SEA_LEVEL - 0.5);
      if (v > world.carve[j]) { world.carve[j] = v; world.dirty.push(j); }
    }
  }
  return { path, cells, into, flow: 0, on: false };
}

// Water waiting at a point of a river's channel for the next pulse.
function feed(r, at, litres) {
  if (litres > 0) r.feeds.set(at, (r.feeds.get(at) ?? 0) + litres);
}

// The path point of river r nearest cell k (searching back from the head).
// Cuts and rides (owner, 2026-11-09). A cut is a crossing: the head comes in from one bank and leaves by the
// other within cutSpan channel widths of travel; only then does the junction form. Staying in a rival's
// channel rideTicks is a ride: the rider leaks water into the channel (down to whatever it feeds) and the
// owner's waves splash off it, shoving it on, their water going to the sky. Entering or leaving along it is no cut.
function trackChannel(world, a, o, k, cuts) {
  const t = world.terrain, ch = a.ch;
  const sideOf = (c, x, z) => Math.sign(c.dx * (z - c.pz) - c.dz * (x - c.px)) || 1;
  if (ch && ch.o !== o) {
    // Leaving (or into another channel): a cut if it came in one side and left the other, quickly.
    const rival = world.rivers[ch.o];
    if (!ch.ride && isRacing(rival) && sideOf(ch, a.x, a.z) === -ch.side && a.travelled - ch.s <= TUNE.cutSpan * widthOf(rival)) cuts.push([a, a.depth, rival, world.carve[ch.k], ch.k]);
    a.ch = null;
  }
  if (o >= 0 && !a.ch) {
    const rival = world.rivers[o], i = nearestIndex(world, rival, k), P = rival.path;
    const p0 = P[Math.max(0, i - 1)], p1 = P[Math.min(P.length - 1, i + 1)], l = Math.hypot(p1.x - p0.x, p1.z - p0.z) || 1;
    const c = { o, k, s: a.travelled, tick: world.tick, dx: (p1.x - p0.x) / l, dz: (p1.z - p0.z) / l, px: P[i].x, pz: P[i].z, ride: false };
    c.side = sideOf(c, a.lastX ?? a.x, a.lastZ ?? a.z);
    a.ch = c;
  }
  if (a.ch) {
    const rival = world.rivers[a.ch.o];
    a.ch.at = nearestIndex(world, rival, k);
    if (!a.ch.ride && world.tick - a.ch.tick >= TUNE.rideTicks) a.ch.ride = true;
    if (a.ch.ride && isRacing(rival)) { // the leak: into the channel, down to its head (and lakes on the way)
      const leak = a.volume * TUNE.rideLeak;
      grow(a, -leak); feed(rival, a.ch.at, leak);
    }
  }
  a.lastX = a.x; a.lastZ = a.z;
}

// The crossing curve: the share of the shallower river's passing water the deeper takes, by how much deeper it is.
export const crossShare = (lead) => (lead > 0 ? TUNE.crossMax * lead / (lead + TUNE.crossK) : 0);

// Each channel's depth just upstream of a crossing (crossBack path points), read from the ground as eroded now.
// null if either cell there now belongs to another river.
function crossingDepths(world, c) {
  const t = world.terrain, at = (r, i) => {
    const P = r.path, q = P[Math.max(0, Math.min(i, P.length - 1) - TUNE.crossBack)];
    if (!q) return null;
    const k = cellIndex(t, q.x, q.z);
    return world.owner[k] === r.idx && world.carve[k] > 0 ? world.carve[k] : null;
  };
  const dp = at(c.p, c.ip), dq = at(c.q, c.iq);
  return dp == null || dq == null ? null : [dp, dq];
}

function nearestIndex(world, r, k) {
  const t = world.terrain, n = t.size;
  const kx = ((k % n) / (n - 1) - 0.5) * t.worldSize, kz = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize;
  let best = Math.max(0, r.path.length - 1), bd = Infinity;
  for (let i = r.path.length - 1; i >= 0; i--) {
    const d = (r.path[i].x - kx) ** 2 + (r.path[i].z - kz) ** 2;
    if (d < bd) { bd = d; best = i; }
    if (bd < t.cell * t.cell && d > bd * 100) break;
  }
  return best;
}
const nearestS = (world, r, k) => r.path[nearestIndex(world, r, k)]?.s ?? 0;

export function pulseEvery(r) {
  for (const [below, ticks] of TUNE.pulseEvery) if (r.volume < below) return ticks;
  return TUNE.pulseEvery[TUNE.pulseEvery.length - 1][1];
}

// Pulses, once per tick: release, run down the channel, arrive.
function pulses(world) {
  const t = world.terrain, n = t.size, sl = world.slide?.state === 'dammed' ? world.slide : null;
  const cutsOf = new Map();
  for (const jk of [...world.junctions.keys()].sort()) {
    const j = world.junctions.get(jk);
    if (!cutsOf.has(j.from)) cutsOf.set(j.from, []);
    cutsOf.get(j.from).push(j);
  }
  for (const r of world.rivers.filter((o) => isRacing(o) && !o.dropping && o.path.length).sort(byId)) {
    const head = r.path[r.path.length - 1].s;
    // Release: the source's pulse carries the river's flow for the interval
    // (what it pours into lakes) and the water gathered since the last one;
    // water waiting further down (lake outlets, rivals' cuts) leaves there.
    if (world.tick >= r.pulseAt) {
      const every = pulseEvery(r);
      r.pulseAt = world.tick + every;
      r.pulses.push({ s: 0, i: 0, amount: r.feeds.get(0) ?? 0, flow: dischargeOf(r) * every, every, erode: true, lakes: [], t: world.tick });
      // After the landslide's dam bursts, pulses come from the dam (owner, 2026-11-18), not from the source: each
      // carries back the water one of this river's pulses lost into the basin, until the source's own pulses
      // launched since the burst reach the crossing (or the stored water runs out).
      const df = r.damFeed;
      if (df) {
        const caught = r.pulses.some((q) => q.t >= df.from && q.i >= df.at);
        if (caught || df.left <= 0 || df.at >= r.path.length) r.damFeed = null;
        else {
          const amount = Math.min(df.left, df.per);
          df.left -= amount;
          r.pulses.push({ s: r.path[df.at].s, i: df.at, amount, flow: 0, every, erode: true, lakes: [], t: df.from - 1 });
        }
      }
      for (const [at, litres] of [...r.feeds].sort((a, b) => a[0] - b[0])) {
        if (at === 0) continue;
        const p = r.path[Math.min(at, r.path.length - 1)];
        r.pulses.push({ s: p.s, i: Math.min(at, r.path.length - 1), amount: litres, flow: 0, every, erode: false, lakes: [], lake: r.lakeFeeds?.get(at) ?? -1 });
      }
      r.feeds.clear();
      r.lakeFeeds?.clear();
      world.events.push({ type: 'pulse', river: r.idx, tick: world.tick });
    }
    const v = TUNE.pulseSpeed * Math.max(r.speed, TUNE.baseSpeed);
    const cuts = cutsOf.get(r) ?? [];
    const flow = 0.7 * depthOf(r);
    const keep = [];
    for (const p of r.pulses) {
      const s0 = p.s, s1 = s0 + v * DT;
      // Every path point passed this tick.
      while (p.i < r.path.length && r.path[p.i].s <= s1) {
        const q = r.path[p.i++], c = cellIndex(t, q.x, q.z);
        if (TUNE.cutRide && p.amount > 0) for (const rd of world.rivers) {
          if (!rd.ch?.ride || rd.ch.o !== r.idx || rd.ch.at !== p.i - 1 || !isRacing(rd)) continue;
          // The wave splashes off the rider: it shoves the rider on, its water goes to the sky, the owner never gets it.
          const shove = TUNE.ridePush * TUNE.baseSpeed * Math.min(1, p.amount / (rd.volume * TUNE.pulseSurgeShare));
          rd.speed = Math.max(rd.speed, Math.min(rd.speed + shove, TUNE.maxSpeed * (rd.mass ?? 1) * TUNE.surgeCap));
          world.sky = (world.sky ?? 0) + p.amount; p.amount = 0;
          world.events.push({ type: 'splash', river: rd.idx, owner: r.idx, tick: world.tick });
          break;
        }
        // A channel the landslide's debris cut: the pulse goes no further, its water into the basin behind the dam.
        if (sl?.cut?.[c]) {
          // Remembered per river (where, how much, how many): once the dam bursts its pulses start again from here.
          const e = ((sl.cutLog ??= {})[r.idx] ??= { at: p.i - 1, lost: 0, n: 0 }); e.at = p.i - 1; e.lost += p.flow + p.amount; e.n++;
          sl.pondVol += p.flow + p.amount; p.flow = 0; p.amount = 0; p.dead = true; break;
        }
        // (The head itself doesn't erode: a head that stops can't dig itself a pit.)
        if (p.erode && p.i <= r.path.length - TUNE.headSpared) erodeAt(world, r, c, flow, p.every);
        const lake = world.lakeOf[c];
        if (lake >= 0 && !p.lakes.includes(lake) && lake !== r.inLake) {
          // Into a lake on the way: it pours the river's flow in, and if
          // the lake stands below this river's outlet it soaks up the pulse
          // until it's back up to the lip.
          p.lakes.push(lake);
          world.lakePending[lake] += p.flow;
          world.lakeFlow[lake] += p.flow; // river water passing through, no one's gain
          const o = r.via.get(lake);
          if (o && p.amount > 0) {
            const short = lakeVolAt(world, lake, t.filled[o.cell] - o.e) - world.lakeVol[lake] - world.lakePending[lake];
            if (short > 0) {
              const take = Math.min(p.amount, short);
              p.amount -= take;
              world.lakePending[lake] += take;
              world.events.push({ type: 'soak', river: r.idx, lake, amount: take, tick: world.tick });
            }
          }
          // Lakes are junctions (owner, 2026-11-09): the wave ends here. Its water joins the lake, and the
          // lake's rising level pours out through every outlet (by depth over each lip), feeding every river
          // that leaves it. Not river water passing through: the lake's own gain, shared by all its outlets.
          if (TUNE.lakeJunctions && p.amount > 0) {
            // Shared at once over every river leaving the lake, by how deep each has cut its outlet
            // (stored in the lake, a full lake spilled it into ownerless channels: finishes 9 -> 5).
            const outs = world.rivers.filter((o) => isRacing(o) && !o.dropping && o.via.has(lake)).sort(byId);
            const wsum = outs.reduce((a, o) => a + Math.max(0.5, o.via.get(lake).e), 0);
            for (const o of outs) feed(o, o.via.get(lake).at ?? 0, p.amount * Math.max(0.5, o.via.get(lake).e) / wsum);
            if (outs.length) p.amount = 0;
          }
        }
      }
      // A rival's cut on the way takes its share.
      for (const j of cuts) {
        if (j.s <= s0 || j.s > s1 || p.amount <= 0) continue;
        const take = p.amount * j.share;
        p.amount -= take;
        feed(j.to, j.at, take);
        world.events.push({ type: 'siphon', from: r.idx, to: j.to.idx, amount: take, how: 'junction', tick: world.tick });
      }
      if (p.dead) continue;
      p.s = s1;
      if (s1 < head) { keep.push(p); continue; }
      // At the head: the river swells (or, with its head in a lake, the lake does).
      // With its head in a lake below its rim, the pulse fills the lake; a
      // full lake passes it straight on to the head (what flows into a full
      // reservoir flows out), so the head still swells and surges.
      const L = r.inLake;
      // Behind the dam: all the water upstream drains into the basin (owner, 2026-11-16: counting only heads inside the
      // basin's cells filled it too slowly and held the valley shut for 30-80 s).
      if (sl?.state === 'dammed' && world.toBeach[cellIndex(t, r.x, r.z)] >= sl.reach) sl.pondVol += p.flow + p.amount;
      else if (L >= 0 && lakeLevel(world, L) < world.lakeBrim[L]) { world.lakePending[L] += p.flow + p.amount; world.lakeFlow[L] += p.flow; }
      else if (p.amount > 0) {
        grow(r, p.amount);
        // The wave hits the head and shoves it on: a surge of speed, bigger
        // the more water the pulse brings against what the river already
        // carries, past its usual top speed for a moment; its momentum then
        // carries it (heavy water slows only slowly).
        const shove = TUNE.surge * TUNE.baseSpeed * Math.min(1, p.amount / (r.volume * TUNE.pulseSurgeShare));
        r.speed = Math.max(r.speed, Math.min(r.speed + shove, TUNE.maxSpeed * (r.mass ?? 1) * TUNE.surgeCap)); // a pulse never slows a head already over the cap (a Gouge)
      }
      world.events.push({ type: 'swell', river: r.idx, amount: p.amount, lake: p.lake ?? -1, tick: world.tick });
    }
    r.pulses = keep;
  }
}

// A pulse passing erodes the channel: by the water over each cell (the
// river's flow depth, shallower at the banks), the river's size and the slope
// there, for the whole interval since the last pulse. Big rivers on steep
// ground carve canyons; small ones on the flats barely scour.
// The mountain top is rock down to rockBelow metres (by water) under the start line: channels there never erode.
const onRock = (world, k) => (isSummit(world) ? world.terrain.height[k] > spawnBand(world).target - 150 : world.toBeach[k] > startLine(world).L - TUNE.rockBelow);

function erodeAt(world, r, c, flow, every) {
  const t = world.terrain, n = t.size, cx = c % n, cy = (c - cx) / n;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const k = (cy + dy) * n + cx + dx;
    if (k < 0 || k >= n * n || world.owner[k] !== r.idx || t.filled[k] <= SEA_LEVEL || underWater(world, k) || onRock(world, k)) continue;
    if (world.erodedBy?.[k] === world.tick) continue; // once a tick, however many points cross it
    (world.erodedBy ??= new Int32Array(n * n).fill(-1))[k] = world.tick;
    const was = world.carve[k];
    const f = t.filled, kx = k % n;
    const sx = (f[kx < n - 1 ? k + 1 : k] - f[kx > 0 ? k - 1 : k]) / (2 * t.cell);
    const sz = (f[k + n < n * n ? k + n : k] - f[k - n >= 0 ? k - n : k]) / (2 * t.cell);
    const slope = Math.sqrt(sx * sx + sz * sz);
    const add = TUNE.trailErode * every * Math.min(flow, was) * r.size * (1 + slope / TUNE.slopeErode);
    // Deep canyons cut slower, but never stop.
    const v = Math.min(t.height[k] + world.rock[k] - SEA_LEVEL - 0.5, was + add / (1 + was / (TUNE.depth * 3)));
    if (v <= was) continue;
    world.carve[k] = v;
    if (Math.floor(v * 4) !== Math.floor(was * 4)) world.dirty.push(k);
  }
}

// Silt: a river slowing below what it can carry drops the excess as a bar across its own channel just behind the
// head, where a river following it meets the bar as a rise (going round it, climbing it fast or digging through).
export function siltCapacity(r) {
  return TUNE.siltCarry * widthOf(r) * r.depth * (Math.max(0, r.speed) / TUNE.siltSpeed) ** 2;
}
function dropSilt(world) {
  const t = world.terrain, n = t.size, cell = t.cell;
  for (const r of world.rivers.filter((o) => isRacing(o) && !o.dropping && o.path.length > TUNE.siltBack).sort(byId)) {
    const excess = (r.load ?? 0) - siltCapacity(r);
    if (excess <= 0 || r.inLake >= 0) { r.silting = false; continue; }
    const drop = excess * TUNE.siltRate;
    r.load -= drop; // what can't settle (lake, sea, a full bar) washes on to the sea
    const p = r.path[r.path.length - 1 - TUNE.siltBack], rad = widthOf(r) / 2;
    const gx = (p.x / t.worldSize + 0.5) * (n - 1), gy = (p.z / t.worldSize + 0.5) * (n - 1), reach = Math.ceil(rad / cell);
    const ks = [];
    for (let y = Math.round(gy) - reach; y <= Math.round(gy) + reach; y++) for (let x = Math.round(gx) - reach; x <= Math.round(gx) + reach; x++) {
      if (x < 1 || y < 1 || x >= n - 1 || y >= n - 1 || ((x - gx) * cell) ** 2 + ((y - gy) * cell) ** 2 > rad * rad) continue;
      const k = y * n + x;
      if (t.filled[k] <= SEA_LEVEL || underWater(world, k) || onRock(world, k) || world.silt[k] >= TUNE.siltBar) continue;
      ks.push(k);
    }
    if (!ks.length) continue;
    const h = drop / (ks.length * cell * cell);
    for (const k of ks) {
      const add = Math.min(h, TUNE.siltBar - world.silt[k]);
      world.silt[k] += add; world.rock[k] += add;
      if (world.treeRock) world.treeRock[k] = world.rock[k] + (world.trees?.[k] ? TUNE.treeHeight : 0);
      world.dirty.push(k);
    }
    if (!r.silting) world.events.push({ type: 'silt', river: r.idx, x: p.x, z: p.z, tick: world.tick });
    r.silting = true;
  }
}

// Erosion is forever: every river's whole channel keeps deepening as long as
// it pours, a pulse at a time, never below sea level.
function erodeTrails(world) {
  // The channel erodes as pulses pass (see erodeAt). Outlets are recut to
  // how far they have eroded, every trailPasses ticks.
  if (world.tick % TUNE.trailPasses) return;
  const t = world.terrain, n = t.size;
  for (const r of world.rivers.filter((o) => isRacing(o) && !o.dropping).sort(byId)) {
    for (const [, o] of r.via) {
      const x = ((o.cell % n) / (n - 1) - 0.5) * t.worldSize, z = (Math.floor(o.cell / n) / (n - 1) - 0.5) * t.worldSize;
      world.digs.push({ r, x, z, width: widthOf(r), depth: o.e, bed: t.filled[o.cell] - o.e });
    }
  }
}

// Litres per tick a river delivers into lakes downstream of it: heavier rivers
// carry more (size squared), so they fill basins faster.
// Drained below this a river is out: 40% of the starting water, or half the
// most it has ever held, whichever is higher (ADR 0007).
export function knockoutFloor(r) {
  return Math.max(TUNE.floor * TUNE.startVolume, TUNE.floorPeak * (r.peak ?? r.volume));
}

export function dischargeOf(r) {
  return TUNE.discharge * r.size * r.size;
}

// How wet a rival's bed is here, 0..1: 1 where it was dug this tick, 0 once wetTicks have passed (or not a rival's
// live channel). Your own channel is behind you; only a rival's can be followed.
export function wetBed(world, k, self) {
  const o = world.owner[k];
  if (o < 0 || o === self || !(world.carve[k] > TUNE.contactDepth) || !isLive(world, k)) return 0;
  return Math.max(0, 1 - (world.tick - world.dugAt[k]) / TUNE.wetTicks);
}

export function isLive(world, k) {
  // A trail is live for as long as its river pours (finished ones included);
  // once a river is drained out its channel dries after liveTicks.
  const o = world.owner[k];
  if (o < 0) return false;
  const r = world.rivers[o];
  return !r.out || world.tick - Math.max(world.dugAt[k], r.out.tick) < TUNE.liveTicks;
}

// Cutting depth from mass (size) and speed: 0.7x when crawling, up to 1.42x at
// top speed. Linear, so it stays deterministic everywhere.
// How tall the water stands at the head, metres: it grows with volume (as
// size, the fourth root), so a bigger river pushes over rises a small one can't.
// How high the water can run up a rise: the head's height plus what its
// speed carries it (fast water surges over bumps, slow water stops at them).
// Does this head break trees? By force: size times speed (a small fast head smashes through, a slow one is held up).
export const breaksTrees = (r) => (r.volume ? weightOf(r) : r.size ?? 1) * Math.max(r.speed ?? 0, TUNE.minSpeed) / TUNE.baseSpeed >= TUNE.treeBreak; // by weight (owner, 2026-11-30: forest weaker for bigger rivers)

export function liftOf(r) {
  const v = (r.speed ?? 0) / TUNE.baseSpeed;
  return headOf(r) + Math.min(TUNE.surgeLiftMax, TUNE.surgeLift * v * v) + (r.boost > 0 ? TUNE.gougeLift * (r.size ?? 1) : 0) + (r.surgeT >= 0 ? TUNE.surgeHop : 0);
}

export function headOf(r) {
  return TUNE.headPerSize * r.size * r.size; // grows fast: a big river plows over banks a small one can't
}

// Depth follows water (2026-11-30: speed used to outweigh it, 0.7-1.42x against 1-1.6x for water): water^0.4, speed
// +-15%. The last factor is 1 except under a Gouge boost, which still cuts 1.5x deeper.
export function depthOf(r) {
  const w = Math.max(1e-6, (r.volume ?? TUNE.startVolume) / TUNE.startVolume);
  let y = w > 1 ? w : 1; // w^0.4 = fifth root of w^2, by Newton (no transcendental Math)
  for (let i = 0; i < 30; i++) y = (4 * y + (w * w) / (y * y * y * y)) / 5;
  return TUNE.depth * y * (0.85 + 0.3 * Math.min(1, r.speed / TUNE.maxSpeed)) * (r.size / sizeOf(r.volume ?? TUNE.startVolume));
}

// Weight (owner, 2026-11-30): what momentum, climbing and forest go by. 1 at the start water (and below), rising in a
// straight line to 8 at 6x it (3M L): 1.7M 4.4, 2M 5.2. Size stays for width, front height and other geometry.
export function weightOf(r) {
  return Math.max(1, TUNE.weightPer * (r.volume ?? TUNE.startVolume) / TUNE.startVolume - (TUNE.weightPer - 1));
}

export function widthOf(r) {
  return Math.min(TUNE.maxWidth, TUNE.width * r.size);
}

// Finish order, then racers by distance left, then the absorbed (latest out first).
export function standings(world) {
  const fin = world.rivers.filter((r) => r.finished).sort((a, b) => a.finishTick - b.finishTick || biggerFirst(a, b));
  const left = (r) => world.toBeach[cellIndex(world.terrain, r.x, r.z)];
  const racing = world.rivers.filter(isRacing).sort((a, b) => left(a) - left(b) || byId(a, b));
  const out = world.rivers.filter((r) => r.out).sort((a, b) => b.out.tick - a.out.tick || biggerFirst(a, b));
  return [...fin, ...racing, ...out];
}

// Behind the start line: land whose water route to the beach is longer than the
// line's. A landed river can never go there (owner, 2026-11-09).
export function behindLine(world, x, z) {
  if (isSummit(world)) return false; // water off a peak can't climb back up it anyway
  const t = world.terrain, k = cellIndex(t, x, z);
  if (!(t.filled[k] > SEA_LEVEL)) return false;
  const tb = world.toBeach[k], line = startLine(world);
  if (tb < 1e8) return tb > line.L * (1 + TUNE.lineTol);
  return slopeT(world, x, z) < line.t; // ground with no route to the beach: judge by the slope
}

function moveTo(world, r, nx, nz) {
  const half = world.terrain.worldSize / 2;
  nx = Math.max(-half, Math.min(half, nx));
  nz = Math.max(-half, Math.min(half, nz));
  // The start line is a wall from the course side: slide along it, never through.
  // (Not at sea: the current along the coast may brush land behind the line, and must carry on to the beach.)
  if (!r.dropping && world.terrain.filled[cellIndex(world.terrain, r.x, r.z)] > SEA_LEVEL && behindLine(world, nx, nz) && !behindLine(world, r.x, r.z)) {
    if (!behindLine(world, nx, r.z)) nz = r.z;
    else if (!behindLine(world, r.x, nz)) nx = r.x;
    else {
      // Blocked both ways (heading along the line): turn down the slope and go that way, never
      // freeze on the line (a river landed facing along it stood still for 90 s).
      const f = courseDir(world, r.x, r.z), ax = f.x, az = f.z, d = Math.hypot(nx - r.x, nz - r.z);
      if (!behindLine(world, r.x + ax * d, r.z + az * d)) { nx = r.x + ax * d; nz = r.z + az * d; r.dx = ax; r.dz = az; }
      // else: every way is 'behind' (the route twists right at the line): let it go rather than freeze it there.
    }
  }
  const mx = nx - r.x, mz = nz - r.z;
  const moved = Math.sqrt(mx * mx + mz * mz);
  r.travelled += moved;
  r.x = nx; r.z = nz;
  // In a lake the river's volume holds: its water goes into the lake.
  // What a longer channel gathers comes down it from the source, in pulses.
  if (world.lakeOf[cellIndex(world.terrain, nx, nz)] < 0) {
    const behind = TUNE.catchUp && world.leadReach !== undefined && world.toBeach[cellIndex(world.terrain, nx, nz)] - world.leadReach > TUNE.catchUpGap;
    feed(r, 0, moved * TUNE.trickle * (behind ? 1 + TUNE.catchUp : 1));
    const cost = moved * TUNE.carveCost * TUNE.width * r.size * depthOf(r);
    grow(r, -cost);
    r.peak = Math.max(r.volume, (r.peak ?? r.volume) - cost); // paying to carve never brings the knockout floor closer
  }
}

// Send a head on a lake to its lowest exit, by a path over the lake's water
// (lake and its shallow fringe), found breadth-first so every machine agrees.
function setExit(world, r, lake) {
  const t = world.terrain, n = t.size, goal = lowestExit(world, lake, r);
  if (goal < 0) return;
  const start = cellIndex(t, r.x, r.z), from = new Map([[start, -1]]), queue = [start];
  // Over the water, or ground no higher than the head can stand on.
  const top = Math.max(r.low, lakeLevel(world, lake)) + TUNE.climb + headOf(r);
  const wet = (k) => world.lakeOf[k] === lake || (world.lakeOf[k] < 0 && underWater(world, k)) || t.filled[k] + world.rock[k] <= top;
  let end = -1;
  for (let q = 0; q < queue.length && end < 0; q++) {
    const c = queue[q], cx = c % n, cy = (c - cx) / n;
    for (let dy = -1; dy <= 1 && end < 0; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x = cx + dx, y = cy + dy, k = y * n + x;
      if ((!dx && !dy) || x < 0 || y < 0 || x >= n || y >= n || from.has(k)) continue;
      if (k === goal) { from.set(k, c); end = k; break; }
      if (!wet(k)) continue;
      from.set(k, c);
      queue.push(k);
    }
  }
  const path = [];
  for (let k = end >= 0 ? end : goal; k >= 0; k = from.get(k) ?? -1) path.push(k);
  path.reverse();
  r.exit = goal; r.exitPath = path; r.exitStep = 0;
}

// Where water blocked at cell c runs next: down the fill's downhill tree, or,
// for a river too small to knock trees down, down the shortest way to the
// sea round the stands (the fill's tree runs straight through them).
function wayOut(world, r, c) {
  const t = world.terrain, round = world.roundReach;
  if (!round || breaksTrees(r) || round[c] < 0) return downhill(t, c);
  const n = t.size, cx = c % n, cy = (c - cx) / n;
  let best = -1, bd = round[c];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const x = cx + dx, y = cy + dy;
    if ((!dx && !dy) || x < 0 || y < 0 || x >= n || y >= n) continue;
    const k = y * n + x;
    if (round[k] < 0 || round[k] >= bd || t.filled[k] > t.filled[c] + TUNE.climb) continue;
    bd = round[k]; best = k;
  }
  return best >= 0 ? best : downhill(t, c);
}

// A lake's lowest way out: its spill point or the lip of any outlet cut from it.
function lowestExit(world, lake, self) {
  const f = world.terrain.filled;
  let best = world.lakeOutlet[lake], low = best >= 0 ? f[best] : Infinity;
  for (const o of world.rivers) {
    if (o === self) continue; // not back to where it already failed to get out
    const ot = o.via.get(lake);
    // (Ties go to the lower cell index, not to whichever river was added first:
    // the race must not depend on the order rivers joined.)
    const lip = f[ot?.cell] - ot?.e;
    if (ot && (lip < low || (lip === low && ot.cell < best)) && !drainsBack(world, ot.cell, lake)) { low = lip; best = ot.cell; }
  }
  return best;
}

// Whether the ground past an outlet runs straight back into its own lake. A
// river that left over a bank cut its outlet where it climbed out, and the
// fill's downhill tree from there can lead back in: an exit there only loops.
function drainsBack(world, cell, lake) {
  const t = world.terrain;
  for (let k = cell, i = 0; k >= 0 && i < 64; k = downhill(t, k), i++) {
    if (world.lakeOf[k] === lake) return true;
    if (world.lakeOf[k] >= 0) return false;
  }
  return false;
}

// The deepest an outlet may be cut: its lip never more than outletDrain below
// the level the lake starts at, so outlets bleed a lake's top off (and feed
// rivers from the start) but never empty it into a pit.
export const outletLipFloor = (world, lake) => world.lakeBed[lake] + TUNE.pebbleBed;
function outletFloor(world, lake, cell) {
  return Math.max(0, world.terrain.filled[cell] - outletLipFloor(world, lake));
}

function joinLake(world, r, lake, cell) {
  if (r.via.has(lake)) return; // already has an outlet from this lake
  // The head floats on the lake, so it cuts its outlet down from the water it
  // rides on (or the bank, if lower): a river leaving a drained lake cuts a
  // lower outlet. As wide as the head; from then on only the water through it
  // deepens it.
  const ground = world.terrain.filled[cell];
  const lip = Math.max(SEA_LEVEL + 0.5, Math.min(ground, lakeLevel(world, lake)) - r.depth * TUNE.pebbleCut); // pebble: a quarter of the head's depth
  r.via.set(lake, { cell, e: Math.max(0, Math.min(ground - lip, outletFloor(world, lake, cell))), w: widthOf(r), born: world.tick, at: Math.max(0, r.path.length - 1) });
  r.lakes++;
  // Joining a lake adds its water to yours at once, then keeps flowing.
  // A full lake's surge comes off the brim: it doesn't lower the lake (a lake
  // only falls when more flows out than in).
  const take = world.lakeVol[lake] * TUNE.joinShare;
  grow(r, take);
  world.events.push({ type: 'join', lake, river: r.idx, gain: take, tick: world.tick });
}

// A skill's cooldown, shortened 0.1% per 10k L of lake water the river has taken in (owner, 2026-11-09).
export function coolOf(r, ticks) {
  const k = Math.max(TUNE.lakeCoolMin, 1 - TUNE.lakeCoolPer * (r.lakeTaken ?? 0) / TUNE.lakeCoolLitres);
  return Math.max(1, Math.round(ticks * k));
}

function grow(r, litres) {
  r.volume += litres;
  if (!(r.volume <= (r.peak ?? 0))) r.peak = r.volume; // the most it has held: sets its knockout floor
  r.size = sizeOf(r.volume) + (r.boost > 0 ? TUNE.gougeGrow : 0); // (a Gouge boost adds size while it lasts)
}

function afterMove(world, r) {
  const here = cellIndex(world.terrain, r.x, r.z);
  // Flowing under a low rain cloud: its water is yours (first come).
  for (const c of predicting ? [] : skyClouds(world)) {
    if (!c.low || c.taken >= 0 || (c.x - r.x) ** 2 + (c.z - r.z) ** 2 > TUNE.cloudRadius ** 2) continue;
    c.taken = r.idx;
    grow(r, c.water);
    world.events.push({ type: 'cloud', river: r.idx, amount: c.water, cloud: c.id, tick: world.tick });
  }
  if (world.lava[here]) {
    // Boiling off: water and speed, but lava alone never knocks a river out.
    const floor = TUNE.floor * TUNE.startVolume * TUNE.steamFloor;
    const boil = Math.max(0, Math.min(r.volume * TUNE.steam, r.volume - floor));
    if (boil > 0) grow(r, -boil);
    r.speed *= TUNE.lavaSlow;
    world.events.push({ type: 'steam', river: r.idx, amount: boil, tick: world.tick });
  }
  // Lakes: entering one pours your water in; a basin below full fills from
  // every river running into it, but nobody waits for it: the head flows on
  // across at its momentum. Leaving one cuts your outlet from it, and its
  // water starts flowing to you.
  const lake = world.lakeOf[here];
  if (lake !== r.inLake) {
    if (r.inLake >= 0) {
      joinLake(world, r, r.inLake, here); r.leftLake = r.inLake;
      if (!predicting && r.boost > 0) breach(world, r.inLake, r, 0); // gouging out: the bank gives way (with Surge too, nearly every lake broke)
    }
    r.inLake = lake;
    if (lake >= 0 && !r.via.has(lake)) {
      world.events.push({ type: 'pool', lake, river: r.idx, tick: world.tick });
    }
  }
  const last = r.path[r.path.length - 1];
  const lx = r.x - last.x, lz = r.z - last.z;
  if (lx * lx + lz * lz >= (world.terrain.cell * 0.75) ** 2) pushPathPoint(world, r);
  const kEnd = cellIndex(world.terrain, r.x, r.z);
  if (world.terrain.filled[kEnd] <= SEA_LEVEL && world.beach[kEnd]) {
    (world.water ??= { pumped: 0, sky: 0, ground: 0, sea: 0 }).sea += r.volume; // its water joins the sea
    r.finished = true;
    r.finishTick = world.tick;
    pushPathPoint(world, r);
  }
}

// The one finish: the stretch of coast where the slope's axis meets the sea,
// beachRadius either side. beach marks its sea cells, beachLand the shore cells
// behind them (drawn as the finish), seaNext is each sea cell's step toward it,
// and toBeach the shortest route water can take there (HUD, standings, bots).
function finishBeach(t) {
  const n = t.size, f = t.filled, cell = (x, z) => cellIndex(t, x, z);
  let px = 0, pz = 0;
  for (let s = 0; s < t.worldSize; s += t.cell * 0.5) {
    const x = t.axis.x * s, z = t.axis.y * s;
    if (f[cell(x, z)] <= SEA_LEVEL) { px = x; pz = z; break; }
  }
  const beach = new Uint8Array(n * n), beachLand = [];
  const R2 = TUNE.beachRadius * TUNE.beachRadius;
  const pos = (k) => [((k % n) / (n - 1) - 0.5) * t.worldSize, (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize];
  for (let k = 0; k < n * n; k++) {
    const [x, z] = pos(k), d2 = (x - px) ** 2 + (z - pz) ** 2;
    if (d2 > (TUNE.beachRadius + 1500) ** 2) continue;
    if (f[k] <= SEA_LEVEL) { if (d2 <= R2) beach[k] = 1; continue; }
    if (d2 > R2) continue;
    const kx = k % n, ky = (k - kx) / n;
    let shore = false;
    for (let dy = -1; dy <= 1 && !shore; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x = kx + dx, y = ky + dy;
      if (x >= 0 && y >= 0 && x < n && y < n && f[y * n + x] <= SEA_LEVEL) { shore = true; break; }
    }
    if (shore) beachLand.push(k);
  }
  // Sea current: breadth-first over sea cells from the beach.
  const seaNext = new Int32Array(n * n).fill(-1), seen = new Uint8Array(n * n), queue = [];
  for (let k = 0; k < n * n; k++) if (beach[k]) { seen[k] = 1; queue.push(k); }
  for (let q = 0; q < queue.length; q++) {
    const a = queue[q], ax = a % n, ay = (a - ax) / n;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x = ax + dx, y = ay + dy, b = y * n + x;
      if ((!dx && !dy) || x < 0 || y < 0 || x >= n || y >= n || seen[b] || f[b] > SEA_LEVEL) continue;
      seen[b] = 1; seaNext[b] = a; queue.push(b);
    }
  }
  return { beach, beachLand, beachAt: { x: px, z: pz }, seaNext, toBeach: descentDistance(t, beach) };
}

// Summit Rush: the whole sea is the finish. beachLand marks where the course meets it (the breaches' mouths).
function anySea(t) {
  const n = t.size, f = t.filled, beach = new Uint8Array(n * n), beachLand = [];
  for (let k = 0; k < n * n; k++) if (f[k] <= SEA_LEVEL) beach[k] = 1;
  for (let k = 0; k < n * n; k++) {
    if (beach[k] || !t.mask[k]) continue;
    const kx = k % n, ky = (k - kx) / n;
    if ((kx > 0 && beach[k - 1]) || (kx < n - 1 && beach[k + 1]) || (ky > 0 && beach[k - n]) || (ky < n - 1 && beach[k + n])) beachLand.push(k);
  }
  return { beach, beachLand, beachAt: { x: t.centre.x, z: t.centre.z }, seaNext: new Int32Array(n * n).fill(-1), toBeach: descentDistance(t, beach) };
}

function seaCurrent(world, r, k) {
  const t = world.terrain, n = t.size;
  if (t.filled[k] <= SEA_LEVEL) r.seaCell = k;
  let to = k;
  for (let i = 0; i < 3 && world.seaNext[to] >= 0; i++) to = world.seaNext[to];
  const tx = ((to % n) / (n - 1) - 0.5) * t.worldSize - r.x, tz = (Math.floor(to / n) / (n - 1) - 0.5) * t.worldSize - r.z;
  const tl = Math.sqrt(tx * tx + tz * tz);
  if (!r.offCourse) { r.offCourse = true; world.events.push({ type: 'offcourse', river: r.idx, tick: world.tick }); }
  r.speed = TUNE.seaCurrent;
  r.depth = depthOf(r);
  if (tl < 1e-6) return;
  // (The current moves the water; the heading stays the player's.)
  const step = Math.min(tl, r.speed * DT);
  moveTo(world, r, r.x + (tx / tl) * step, r.z + (tz / tl) * step);
  afterMove(world, r);
}

// The route preview: run the real movement rules on a copy of a river for
// `ticks`, holding the stick still, against a ghost of the world that keeps
// its own events, digs and clock, so nothing shared changes (no ground worn,
// no cloud taken). Rivals, pulses and weather don't move in the preview.
// Returns [{ x, z, speed, kind }] with kind 'run' | 'slow' | 'route' | 'stuck'.
let predicting = false;
export function predictPath(world, r, ticks = 120, every = 4) {
  if (!isRacing(r) || r.dropping) return [];
  const ghost = Object.create(world);
  Object.assign(ghost, { events: [], digs: [], dirty: [], tick: world.tick });
  const g = {
    ...r, path: r.path.slice(-2), via: new Map(r.via), feeds: new Map(), pulses: [], lakeFeeds: new Map(),
    exitPath: r.exitPath ? r.exitPath.slice() : null,
  };
  const out = [];
  predicting = true;
  try {
    for (let i = 0; i < ticks && isRacing(g); i++) {
      moveRiver(ghost, g, { s: 0, f: 0, k: 0 });
      ghost.tick++;
      if (i % every === every - 1) {
        // A rival's live channel under this point: its depth against what this river's head will be (the preview's markers).
        const k = cellIndex(world.terrain, g.x, g.z), o = world.owner[k];
        const cross = o >= 0 && o !== r.idx && isLive(world, k) && world.carve[k] > TUNE.contactDepth ? { o, theirs: world.carve[k], mine: depthOf(g) } : null;
        out.push({ x: g.x, z: g.z, speed: g.speed, cross, kind: g.stuck || g.filling ? 'stuck' : g.route !== null || g.exit >= 0 ? 'route' : g.speed < TUNE.climbSpeed ? 'slow' : 'run' });
      }
    }
  } finally { predicting = false; }
  return out;
}

export function cellIndex(t, wx, wz) {
  const n = t.size;
  const x = Math.max(0, Math.min(n - 1, Math.round((wx / t.worldSize + 0.5) * (n - 1))));
  const y = Math.max(0, Math.min(n - 1, Math.round((wz / t.worldSize + 0.5) * (n - 1))));
  return y * n + x;
}

// Record a path point and queue the channel under it: a flat-bottomed trench
// at (centre surface - depth), feathered at the banks.
function pushPathPoint(world, r) {
  const t = world.terrain;
  // Bed depth is measured from undug ground, so passes never stack into a pit.
  const centre = surfaceAt(world, r.x, r.z, r.idx);
  const width = widthOf(r), depth = r.depth;
  const bed = Math.min(centre, sampleFilled(t, r.x, r.z)) - depth;
  const last = r.path[r.path.length - 1];
  const s = last ? last.s + Math.sqrt((r.x - last.x) ** 2 + (r.z - last.z) ** 2) : 0;
  r.path.push({ x: r.x, z: r.z, water: centre - depth * 0.3, w: width, tick: world.tick, s });
  world.digs.push({ r, x: r.x, z: r.z, width, depth, bed });
}

function deepenChannels(world) {
  if (!world.deepen?.length) return;
  const t = world.terrain;
  for (const r of world.deepen.sort(byId)) {
    for (let k = 0; k < world.carve.length; k++) {
      if (world.owner[k] !== r.idx || !(world.carve[k] > 0) || onRock(world, k)) continue;
      const v = Math.min(world.carve[k] * (1 + TUNE.gougeDeepen), Math.max(0, t.height[k] + world.rock[k] - SEA_LEVEL - 0.5)); // never below the sea
      if (v > world.carve[k]) { world.carve[k] = v; world.dirty.push(k); }
    }
  }
  world.deepen.length = 0;
}

function applyDigs(world) {
  deepenChannels(world);
  const digs = world.digs.sort((a, b) => byId(a.r, b.r));
  world.digs = [];
  for (const d of digs) dig(world, d);
}

function dig(world, { r, x: px, z: pz, width, depth, bed }) {
  const t = world.terrain, n = t.size, cell = t.cell;
  const rad = width / 2, feather = cell * 0.6;
  let felled = 0, cells = 0; // trees knocked down here, of the cells the head covers
  let dug = 0; // cubic metres of ground this dig moved (siltKeep of it is carried as silt)
  const gx = (px / t.worldSize + 0.5) * (n - 1), gy = (pz / t.worldSize + 0.5) * (n - 1);
  const reach = Math.ceil((rad + feather) / cell);
  const cx = Math.round(gx), cy = Math.round(gy);
  for (let y = cy - reach; y <= cy + reach; y++) {
    if (y < 1 || y >= n - 1) continue;
    for (let x = cx - reach; x <= cx + reach; x++) {
      if (x < 1 || x >= n - 1) continue;
      const ddx = (x - gx) * cell, ddy = (y - gy) * cell;
      const d = Math.sqrt(ddx * ddx + ddy * ddy);
      if (d > rad + feather) continue;
      const k = y * n + x;
      cells++;
      const ground = t.filled[k];
      if (ground <= SEA_LEVEL) continue;
      if (underWater(world, k)) continue; // rivers run over lakes, not through their beds: only banks erode
      if (world.trees[k]) {
        // A big river knocks the trees flat; a small one's water stops at them.
        if (!breaksTrees(r)) continue;
        fell(world, k);
        felled++;
      }
      if (world.lava[k]) {
        // Water meets lava: it cools into rock instead of being dug.
        world.lava[k] = 0;
        world.rock[k] = Math.max(world.rock[k], TUNE.damHeight);
        world.treeRock[k] = world.rock[k] + (world.trees[k] ? TUNE.treeHeight : 0);
        world.dirty.push(k);
        world.cooled.push(k);
        continue;
      }
      const w = d <= rad ? 1 : 1 - (d - rad) / feather;
      const want = (ground - bed) * w; // carve down to the bed, less at the banks
      if (want > world.carve[k]) {
        const was = world.carve[k];
        world.carve[k] = Math.min(want, depth * 3, Math.max(0, t.height[k] + world.rock[k] - SEA_LEVEL - 0.5)); // never below the sea
        if (world.carve[k] > was) dug += (world.carve[k] - was) * cell * cell;
        world.owner[k] = r.idx;
        world.dirty.push(k);
      }
      // Refresh the live-water clock where this river still owns the cell.
      if (world.owner[k] === r.idx && want > TUNE.contactDepth) world.dugAt[k] = world.tick;
    }
  }
  if (dug > 0 && !predicting) r.load = (r.load ?? 0) + dug * TUNE.siltKeep;
  // Ploughing through forest costs speed by the share of the head's footprint that was trees, less for more water.
  if (felled && !predicting) r.speed *= 1 - (TUNE.treeCost * (r.speed * DT / 100) * Math.min(1, felled / Math.max(1, cells))) / Math.max(weightOf(r), r.size); // by weight (owner, 2026-11-30); a Gouge's added size still counts
}

// A stuck river wears away the ground the way it's pushing: a strip as wide
// as the river, out a few cells along its heading, strongest nearest the head,
// down toward its pool's level (never below the sea). Its own spot isn't worn:
// that would only sink it deeper. Worn ground is lower for everyone (it's the
// land, not a channel), so in time the head breaks through where it's aimed.
function wearAhead(world, r, amount = TUNE.stuckWear, most = TUNE.stuckWearMax) {
  if (predicting) return; // a preview never touches the ground
  const t = world.terrain, n = t.size, floor = r.low - TUNE.climb;
  const half = Math.max(t.cell * 0.6, widthOf(r) / 2), seen = new Set([cellIndex(t, r.x, r.z)]);
  for (let i = 1; i <= TUNE.stuckWearCells; i++) {
    const cx = r.x + r.dx * t.cell * i, cz = r.z + r.dz * t.cell * i, strength = 1 - (i - 1) / TUNE.stuckWearCells;
    for (let s = -half; s <= half; s += t.cell * 0.5) {
      const k = cellIndex(t, cx + r.dz * s, cz - r.dx * s);
      if (seen.has(k)) continue;
      seen.add(k);
      if (world.lakeOf[k] >= 0 || t.filled[k] <= SEA_LEVEL) continue;
      const ground = t.filled[k] + world.rock[k];
      if (ground <= floor) continue;
      // A ridge is pebble under turf: past its turf it wears at pebbleWear of the rate.
      const worn = -world.rock[k], pebble = t.ridge?.[k] > 0 && worn >= t.ridgeTurf && worn < t.ridge[k];
      const wear = Math.min(ground - floor, amount * r.size * strength * (pebble ? TUNE.pebbleWear : 1));
      const lowest = Math.max(-most, SEA_LEVEL + 0.5 - t.filled[k]);
      const was = world.rock[k], now = Math.max(lowest, was - wear);
      if (now >= was) continue;
      world.rock[k] = now;
      world.treeRock[k] += now - was;
      world.dirty.push(k);
    }
  }
}

function fell(world, k) {
  world.trees[k] = 0;
  world.treeRock[k] = world.rock[k];
  world.felled.push(k);
}

function sampleFilled(t, wx, wz) {
  return t.filled[cellIndex(t, wx, wz)];
}

// Shortest distance from each cell to the sea along any route water can flow
// (each step at most TUNE.climb uphill on the filled surface). A steered river
// can cut across the fill tree, so fair spawns must be measured by this.
// goal: a cell mask to measure to (the finish beach); without one, any sea.
// Toward a goal, open sea is passable (the current carries a river along it).
export function descentDistance(t, goal = null) {
  const n = t.size, f = t.filled;
  const dist = new Float64Array(n * n).fill(Infinity);
  const heap = new MinHeap(n * 4);
  for (let i = 0; i < n * n; i++) if (goal ? goal[i] : f[i] <= SEA_LEVEL) { dist[i] = 0; heap.push(0, i); }
  while (heap.size) {
    const a = heap.pop(), da = dist[a];
    const ax = a % n, ay = (a - ax) / n;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const x = ax + dx, y = ay + dy;
      if (x < 0 || y < 0 || x >= n || y >= n) continue;
      const b = y * n + x;
      if ((!goal && f[b] <= SEA_LEVEL) || f[a] > f[b] + TUNE.climb) continue; // water can't flow b -> a
      const d = da + t.cell * (dx && dy ? 1.4142135623730951 : 1);
      if (d < dist[b]) { dist[b] = d; heap.push(d, b); }
    }
  }
  return Float32Array.from(dist, (d) => (Number.isFinite(d) ? d : goal ? 1e9 : 0));
}

// Remaining downhill distance to the sea from every cell (static, ignores carving).
export function distanceToSea(t, downhill) {
  const n = t.size, dist = new Float32Array(n * n).fill(-1);
  const chain = [];
  for (let i = 0; i < n * n; i++) {
    let c = i;
    while (dist[c] < 0) {
      const d = downhill(t, c);
      if (d < 0) { dist[c] = 0; break; }
      chain.push(c);
      c = d;
    }
    while (chain.length) {
      const k = chain.pop();
      const d = downhill(t, k);
      const diag = d % n !== k % n && Math.floor(d / n) !== Math.floor(k / n);
      dist[k] = dist[d] + t.cell * (diag ? 1.4142135623730951 : 1);
    }
  }
  return dist;
}

// Canonical fingerprint of authoritative river state (positions rounded to cm).
export function riverFingerprint(world) {
  let h = 0x811c9dc5;
  const mix = (v) => { h = Math.imul(h ^ (v | 0), 0x01000193); };
  mix(world.tick);
  // The ground too (worn rock, carved channels): a desync off every river's
  // path would otherwise never show (Brain: it went unseen for 2,000+ ticks).
  let g = 0;
  for (let k = 0; k < world.rock.length; k++) {
    const v = Math.round(world.rock[k] * 64) ^ Math.round(world.carve[k] * 64);
    if (v) g = Math.imul(g ^ v ^ k, 0x01000193);
  }
  mix(g);
  for (const r of [...world.rivers].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    mix(Math.round(r.x * 100)); mix(Math.round(r.z * 100)); mix(r.finishTick); mix(r.path.length); mix(Math.round(r.volume));
    mix(r.out ? r.out.tick : -1); mix(r.pooled); mix(r.via.size); mix(r.gougeT); mix(r.gougeAt); mix(r.boost); mix(r.surgeT ?? -1); mix(r.surgeAt ?? 0); mix((r.surgeOn ? 1 : 0) + (r.gougeOn ? 2 : 0));
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// ---- The Landslide (Training: the test map for a living mountain) ----
// A slope across the valley comes down as the leader nears it and dams the valley; water backs up behind it
// (backflooding) until the dam breaks, by rivers wearing through its crest or by the pond overtopping it; then
// the pond goes down the valley as one flood wave, and every river the wave passes rides it. Rivers held at
// the dam when it breaks ride it furthest (bs flood-107: a landslide dam floods upstream when it forms and
// downstream when it fails). The dam is ordinary rock on world.rock, so it is shared in lockstep, rivers wear
// it as they wear any rise, and the client draws it like cooled lava.
export const SLIDE = {
  at: 0.55, // where the rings' lakes are measured from (share of the course); the slope itself is placed ahead of the leader
  ahead: 7000, // metres of course ahead of the leader (or world.slideFocus) where the slope comes down: the warning and the fall land in front of it
  // The trigger (owner, 2026-11-16): dry basins spread over the course above the dam. Rivers fill them as they fill
  // any lake, the water seeps into the hill, and once the basins together hold enough the slope gives way (water in
  // a slope is a main driver of landslides, bs flood-113). Several rivers, several spots; no timer.
  basins: 6, // lakes above the dam that feed the hill
  need: 4, // lakes that must have been reached (two-thirds of them where a map has fewer than six) to bring it down (owner, 2026-11-16: four of six)
  // The lakes are ordinary lakes, 90% full, and the first river into one latches it (owner, 2026-11-16): filling them
  // by pulses failed, as rivers left a lake before it filled and either lost their pulses to it or stopped filling it.
  start: 0.9,
  basinFrom: 1500, basinTo: 12000, // metres of route above the dam they lie between
  // Once enough lakes are reached the hill gives way by the water above it, not a timer (owner, 2026-11-16): every tick
  // it takes in the volume of every river still upstream of the dam, and comes down once it has taken hillLoad. Eight
  // rivers of 700k bring it down in about 5 s; a lone small river takes about a minute.
  // A full field now takes 8-12 s (it was 6e8, about 4.5 s: owner 2026-11-16, the slide triggered too quickly
  // to get clear of it; a hazard is fair when its warning gives time to see it and act).
  hillLoad: 2.4e9, // at the standard field of 20 (scaled by fieldShare): about 10-12 s of warning at any field size
  field: 20, // the standard field the slide's numbers are set for
  maxCap: 12e6, // litres: the most (a 24M hollow doubled for 40 rivers took 21 s to fill)
  minCap: 6e6, // litres: the least a basin holds at the standard field (a 1M hollow burst in a second)
  faceReach: 6000, // metres out either side of the valley searched for the face the rock breaks from
  slopeLong: 2500, // metres along the valley the cracked slope runs (it marks itself across the whole stretch)
  // The slide itself: blocks break off the scar and fall, bounce and roll down the real ground (bs flood-116),
  // and where each stops it piles up; the piles are the dam (a hummocky tongue that runs up the far wall, flood-117).
  blocks: 120,
  release: 110, // ticks over which the scar lets go, top first: with the blocks travelling, the slope comes down over about 11 s, not at once (owner)
  grav: 300, // m/s2 along the slope: game time (rivers run 300 m/s), so the slide crosses a wide floor in about 5 s
  rest: 10, // m/s: a block on gentle ground slower than this stops
  maxTicks: 140, // a block still moving after 7 s stops where it is
  trail: 0.12, // share of a pile a moving block leaves every 3 ticks along its path on the floor
  pile: 34, // metres of rock a stopped block leaves at its middle...
  pileR: 230, // ...falling to nothing this far out
  cap: 170, // metres: piles add up to at most this
  // The pond and the burst (flood-113: a landslide dam fails by overtopping at its lowest point, when the inflow has
  // filled it): the pond fills with the water held rivers pour in; it bursts when it reaches the crest's low point,
  // or when rivers pressing the low point wash it down near the valley floor.
  // The basin (owner, 2026-11-16): the real hollow behind the dam, every connected cell upstream below the dam's low
  // point, holding pondPerCell litres per metre of depth (a lake holds 25k a cell). It fills only with water: the
  // pulses of rivers whose heads are trapped in it, and the pulses of rivers already past the dam, whose channels the
  // debris cut (their water stops at the dam). It breaks only when full; wearing the crest no longer breaks it.
  pondPerCell: 300,
  // The valley's own inflow (owner 2026-11-16: the basin filled too slowly; a landslide lake fills at its volume over
  // the inflow, as Baige 2018 filled 2.9e8 m3 in two days at 1,680 m3/s): once the dam closes, the latched lakes above it drain down the valley into the basin
  // at the rate that fills it in fillSeconds, down to lakeKeep of their brim; trapped rivers' pulses come on top.
  // Before, only pulses filled it, so the fewer rivers it held the longer they sat (two trapped waited 40 s). The
  // basin keeps the hollow's real size (300 a cell-metre; 120 was tried to fill it faster by shrinking it instead).
  fillSeconds: 12,
  lakeKeep: 0.3,
  pondArea: 2500, // metres of the drawn pond plane above the dam (the client's sheet, clipped by the valley sides)
  pondCells: 900, // the basin is at most this many cells, nearest the dam first (a wide floor ran to 3,000 and took minutes)
  cutRock: 15, // metres of debris over a channel that cut it
  // Where the blocks stop the debris closes the valley as one straight wall across it (bs flood-111: a wall laid across
  // the valley's own direction; the blocks alone left gaps, so the low point was a gap 5-15 m high and nothing held).
  damHeight: 110, // metres above the floor
  saddle: 0.7, // the crest's seeded low point stands this share of the height
  damHalf: 350, // metres either side of the line it covers, tapering off
  breachR: 300, // metres either side of the low point that wash out when it bursts; the rest stays and narrows the river
  burstTicks: 16, // the breach opens in 0.8 s
  rubble: 6, // metres of debris the outburst leaves across the rest of the floor
  // The burst (owner, 2026-11-16): it carries every river behind the dam at carry times top speed for the whole
  // wave, and the wave runs at that speed so they stay on it; a river ahead that the front reaches gets a free Gouge.
  carry: 1.5,
  waveSpeed: 360, // m/s down the route: carry times top speed (240)
  waveTicks: 200, // the wave runs 10 s (about 8 km)
  waveBand: 700, // metres behind the front that still catch it
  rideFromPond: 1.4, // a river that waited in the basin takes this much more of its water
  gift: 0.25, // of the start volume: the most of the pond's water each rider takes with it
  // The burst is the basin's own water and goes into the systems below (closed loop, owner 2026-11-16; bs flood-124:
  // lakes below store an outburst, channels carry it): riders take their share, each lake the front reaches fills
  // to its brim and a little over (it spills), each channel it crosses is fed there; what is left reaches the sea.
  channelShare: 0.08, // of what the wave still carries, fed into each channel it crosses
  spill: 1.05, // a lake the wave reaches fills to this share of its brim, so it spills
};

const wxOf = (t, k) => ((k % t.size) / (t.size - 1) - 0.5) * t.worldSize, wzOf = (t, k) => (Math.floor(k / t.size) / (t.size - 1) - 0.5) * t.worldSize;
function makeSlide(world) {
  const t = world.terrain, n = t.size, along = t.along;
  if (!along) return null;
  const s = { state: 'armed', tick: 0, placed: 0, by: -1, target: -1, wet: 0, level: 0, pondVol: 0, front: 0, rode: new Set(), blocks: [], saddle: null };
  // Where the slope stands is chosen when it is set off, ahead of the leader (placeSlide, owner 2026-11-17: it came
  // down after the leaders had passed and felt like something that happens, not a mechanic); this first spot only
  // sets which lakes above it carry the rings.
  if (!placeSlide(world, s, SLIDE.at, SLIDE.at - 0.2, SLIDE.at + 0.2)) return null;
  const W = t.worldSize, wx = (k) => ((k % n) / (n - 1) - 0.5) * W, wz = (k) => (Math.floor(k / n) / (n - 1) - 0.5) * W;
  const r = stream(t.seed, 'slide'); r();
  // The basins: mid-size lakes above the dam, emptied; spread out (no two within 1.5 km).
  const basins = [];
  const reachHere = s.reach;
  const cand = world.lakes.filter((l) => l.cells >= TUNE.basinMinCells && l.cells <= TUNE.basinMaxCells && world.lakeOutlet[l.id] >= 0).map((l) => {
    let x = 0, z = 0, k0 = -1, nn = 0;
    for (let k = 0; k < n * n; k++) if (world.lakeOf[k] === l.id) { x += wx(k); z += wz(k); nn++; if (k0 < 0) k0 = k; }
    return { id: l.id, x: x / nn, z: z / nn, at: world.toBeach[k0] };
  }).filter((b) => b.at > reachHere + SLIDE.basinFrom && b.at < reachHere + SLIDE.basinTo);
  while (basins.length < SLIDE.basins && cand.length) {
    const b = cand.splice(Math.floor(r() * cand.length), 1)[0];
    if (basins.some((o) => Math.hypot(o.x - b.x, o.z - b.z) < 1500)) continue;
    basins.push(b); world.lakeVol[b.id] = world.lakeCap[b.id] * SLIDE.start;
  }
  s.basins = basins; s.seepCap = basins.reduce((a, b) => a + world.lakeCap[b.id], 0); s.seedR = r() * 1e9;
  return s;
}

// Course centres, once per map: the middle of the valley at each share of the course (0 at the top, 1 at the sea).
function slideCentres(world) {
  const t = world.terrain, n = t.size, along = t.along, len = t.long * t.worldSize, W = t.worldSize, step = 0.005;
  const sums = new Map(), half = (t.cell * 0.6) / len;
  for (let k = 0; k < n * n; k++) {
    if (!t.mask[k]) continue;
    const x = ((k % n) / (n - 1) - 0.5) * W, z = (Math.floor(k / n) / (n - 1) - 0.5) * W;
    for (let i = Math.ceil((along[k] - half) / step); i * step <= along[k] + half; i++) {
      const o = sums.get(i) ?? { x: 0, z: 0, m: 0 }; o.x += x; o.z += z; o.m++; sums.set(i, o);
    }
  }
  return { step, sums }; // plain data: the world is copied to workers, and a function cannot be
}
const centreAt = (cs, a) => { const o = cs.sums.get(Math.round(a / cs.step)); return o?.m ? { x: o.x / o.m, z: o.z / o.m } : null; };

// Put the slope on the highest steep face beside the valley between shares lo and hi of the course, nearest a0.
// want: metres from the sea by water the slope should stand at (the leader's, less SLIDE.ahead): faces are then scored
// by how near they stand to it along the route, and none may stand nearer the leader than want + 1 km.
function placeSlide(world, s, a0, lo, hi, want) {
  const t = world.terrain;
  const cs = (world.slideCentres ??= slideCentres(world)), centre = (a) => centreAt(cs, a), step = cs.step;
  const ground = (x, z) => sampleFilled(t, x, z);
  // The face the rock breaks from, out one side of the valley: the toe where the ground starts to rise, the scar at the
  // top of the steepest stretch (rockfall starts where the slope is steepest, the cliffs of a map's slope
  // distribution: Loye et al. 2009). The relief is how far the scar stands above the floor.
  const face = (c, px, pz) => {
    const floor = ground(c.x, c.z), g = [];
    for (let d = 0; d <= SLIDE.faceReach; d += 100) {
      const k = cellIndex(t, c.x + px * d, c.z + pz * d);
      if (!t.mask[k] || t.filled[k] <= SEA_LEVEL) break;
      const h = ground(c.x + px * d, c.z + pz * d);
      if (d > 1000 && h < floor - 50) break; // over a ridge into the next valley
      g.push(h);
    }
    let best = 0, top = 0;
    for (let i = 1; i + 5 < g.length; i++) if (g[i + 5] - g[i] > best) { best = g[i + 5] - g[i]; top = i + 5; }
    if (best <= 0) return null;
    while (top + 1 < g.length && g[top + 1] - g[top] > best / 10) top++; // on up the face while it still climbs
    let toe = top - 5;
    while (toe > 1 && g[toe - 1] > floor + 40 && g[toe - 1] < g[toe]) toe--; // down the face to its foot
    return { toe: toe * 100, scar: top * 100, relief: g[top] - floor };
  };
  // Where: the valley's own direction there (it winds), a spot in the window with no lake across it, beside the highest
  // face either side (owner, 2026-11-16: the rocks fall from the slopes; on wide floors the old search found no slope
  // within 4 km and broke the rock off the middle of the valley).
  let site = null;
  for (let i = Math.ceil(Math.max(0.05, lo) / step); i * step <= Math.min(0.97, hi) + 1e-9; i++) {
    const a = i * step, c = centre(a), p = centre(a - 0.01), q = centre(a + 0.01);
    if (!c || !p || !q) continue;
    let dx = q.x - p.x, dz = q.z - p.z; const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
    let wet = false;
    // No lake on the line itself, near the valley's middle (within 2.5 km either side ruled out nearly every spot on
    // the lake-filled ski course; the wall is laid across whatever floor it meets).
    for (let o = -200; o <= 200 && !wet; o += 100) for (let sd = -700; sd <= 700 && !wet; sd += 100) if (world.lakeOf[cellIndex(t, c.x + dx * o - dz * sd, c.z + dz * o + dx * sd)] >= 0) wet = true;
    if (wet) continue;
    for (const from of [-1, 1]) {
      const f = face(c, -dz * from, dx * from);
      if (!f) continue;
      const at = world.toBeach[cellIndex(t, c.x, c.z)];
      if (want != null && !(at <= want + 1000)) continue;
      // Height traded for staying near the planned spot: 100 m of relief for each 300 m off it.
      const score = f.relief - (want != null ? Math.abs(at - want) / 3 : Math.abs(a - a0) * 4000);
      if (!site || score > site.score) site = { c, dx, dz, from, score, ...f };
    }
  }
  if (!site) return false;
  const { c, dx, dz, from, toe, scar } = site;
  const px = -dz * from, pz = dx * from; // across the valley, toward the slope
  let d = 0, m = 0;
  for (let o = -t.cell; o <= t.cell; o += t.cell) for (let sd = -1500; sd <= 1500; sd += 100) { const k = cellIndex(t, c.x + dx * o - dz * sd, c.z + dz * o + dx * sd); if (t.mask[k] && world.toBeach[k] < 1e8) { d += world.toBeach[k]; m++; } }
  // The floor just above it, where the pond starts.
  let base = Infinity;
  for (let sd = -1500; sd <= 1500; sd += 100) base = Math.min(base, ground(c.x - dx * 400 - dz * sd, c.z - dz * 400 + dx * sd));
  Object.assign(s, { x: c.x, z: c.z, axis: { x: dx, z: dz }, across: { x: px, z: pz }, from, base, scarAt: scar, toeAt: toe,
    toe: { x: c.x + px * toe, z: c.z + pz * toe }, scar: { x: c.x + px * scar, z: c.z + pz * scar },
    reach: m ? d / m : world.toBeach[cellIndex(t, c.x, c.z)], damCells: null, span: null });
  return true;
}

// The blocks, from the scar: a patch along the valley side, top first; sizes and friction seeded.
function releaseBlocks(world, s) {
  const t = world.terrain, r = stream(t.seed, `slide-blocks:${s.seedR | 0}`), ax = s.axis.x, az = s.axis.z, px = s.across.x, pz = s.across.z;
  for (let i = 0; i < SLIDE.blocks; i++) {
    const along = (r() - 0.5) * 900, up = -r() * 0.5 * (s.scarAt - s.toeAt); // from the scar down the upper half of the face
    const x = s.scar.x + ax * along + px * up, z = s.scar.z + az * along + pz * up;
    s.blocks.push({ x, z, y: sampleFilled(t, x, z) + 20, vx: -px * 260, vz: -pz * 260, vy: 0, size: 25 + r() * r() * 70, mu: 0.03 + r() * 0.17, at: 0, moving: true, air: false });
  }
  // Top first: the higher a block sits, the sooner it goes.
  s.blocks.sort((a, b) => b.y - a.y).forEach((b, i) => { b.at = Math.round((i / s.blocks.length) * SLIDE.release); });
}

// One tick of the blocks. On the ground a block is pushed down the slope and slowed by friction; on steep ground it
// bounces (most of its speed goes in each impact), on gentle ground it rolls; it stops when slow on gentle ground,
// and its pile goes on world.rock, so the dam grows where the debris comes to rest. Ground here is the
// starting terrain plus rock already piled (so blocks ride up on earlier ones), not rivers' channels.
function stepBlocks(world, s, age) {
  const t = world.terrain, g = SLIDE.grav, n = t.size;
  // The ground between cells, not cell by cell: read per cell, a slope is flat inside each 100 m cell and a block
  // stopped dead on the valley side (owner, 2026-11-14: the rocks only made dust on the cliff).
  const h = (x, z) => {
    const gx = Math.min(n - 1.001, Math.max(0, (x / t.worldSize + 0.5) * (n - 1))), gy = Math.min(n - 1.001, Math.max(0, (z / t.worldSize + 0.5) * (n - 1)));
    const x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0, k = y0 * n + x0, v = (j) => t.filled[j] + world.rock[j];
    return (v(k) * (1 - fx) + v(k + 1) * fx) * (1 - fy) + (v(k + n) * (1 - fx) + v(k + n + 1) * fx) * fy;
  };
  let moving = 0;
  for (const b of s.blocks) {
    if (!b.moving || age < b.at) { if (b.moving) moving++; continue; }
    moving++;
    const e = t.cell, gx = (h(b.x + e, b.z) - h(b.x - e, b.z)) / (2 * e), gz = (h(b.x, b.z + e) - h(b.x, b.z - e)) / (2 * e), steep = Math.hypot(gx, gz);
    const floorY = h(b.x, b.z);
    if (b.air) {
      b.vy -= g * DT;
      b.y += b.vy * DT;
      if (b.y <= floorY) { b.y = floorY; b.air = false; b.vx *= 0.4; b.vz *= 0.4; b.vy = 0; } // an impact takes most of its speed
    } else {
      b.vx -= gx * g * DT; b.vz -= gz * g * DT;
      const k = Math.max(0, 1 - b.mu * DT * (steep > 1 ? 0.5 : 1)); b.vx *= k; b.vz *= k;
      // Steep ground throws it: a bounce, higher the faster and steeper.
      if (steep > 1 && Math.hypot(b.vx, b.vz) > 40) { b.air = true; b.vy = Math.min(60, Math.hypot(b.vx, b.vz) * 0.35 * Math.min(2, steep - 0.5)); }
    }
    b.x += b.vx * DT; b.z += b.vz * DT;
    if (!b.air) b.y = h(b.x, b.z);
    // A rock avalanche flows as one mass and leaves debris all along its path (bs flood-117: a lobate tongue from
    // the scar to where it stops), so the valley closes as the front crosses it, not only once the last block stops.
    // Only on the floor: laid on the face, the trails of a hundred blocks stacked into a cone on the slope.
    if (!b.air && (age + (b.size | 0)) % 3 === 0 && steep < 0.6 && floorY - Math.max(0, world.rock[cellIndex(t, b.x, b.z)]) < s.base + 60) settle(world, b, SLIDE.trail);
    const speed = Math.hypot(b.vx, b.vz);
    if ((!b.air && steep < 0.12 && speed < SLIDE.rest) || age - b.at > SLIDE.maxTicks || t.filled[cellIndex(t, b.x, b.z)] <= SEA_LEVEL) { b.moving = false; settle(world, b); }
  }
  return moving;
}

function settle(world, b, share = 1) {
  const t = world.terrain, n = t.size, R = SLIDE.pileR * (0.7 + b.size / 100) * (share < 1 ? 0.7 : 1), H = SLIDE.pile * (0.6 + b.size / 60) * share;
  const gx = (b.x / t.worldSize + 0.5) * (n - 1), gy = (b.z / t.worldSize + 0.5) * (n - 1), reach = Math.ceil(R / t.cell);
  for (let y = Math.round(gy) - reach; y <= Math.round(gy) + reach; y++) for (let x = Math.round(gx) - reach; x <= Math.round(gx) + reach; x++) {
    if (x < 1 || y < 1 || x >= n - 1 || y >= n - 1) continue;
    const k = y * n + x, d = Math.hypot((x - gx) * t.cell, (y - gy) * t.cell);
    if (d > R || world.lakeOf[k] >= 0 || t.filled[k] <= SEA_LEVEL) continue;
    const add = H * (1 - (d / R) ** 2), now = Math.min(SLIDE.cap, Math.max(0, world.rock[k]) + add);
    if (now > world.rock[k]) { world.treeRock[k] += now - world.rock[k]; world.rock[k] = now; world.dirty.push(k); }
  }
  if (share === 1) b.y = sampleFilled(t, b.x, b.z) + world.rock[cellIndex(t, b.x, b.z)];
}

// How far the valley floor runs either way along the dam line: out to where the ground stands above h.
function floorSpan(world, s, h) {
  const t = world.terrain, out = [0, 0];
  for (const [i, dir] of [[0, -1], [1, 1]]) {
    for (let sd = 0; sd <= 12000; sd += 100) {
      const k = cellIndex(t, s.x + s.across.x * sd * dir, s.z + s.across.z * sd * dir);
      out[i] = sd * dir;
      if (t.filled[k] >= h || t.filled[k] <= SEA_LEVEL || !t.mask[k]) break;
    }
  }
  return out;
}
// The dam: one straight wall across the floor with a seeded low saddle. damCells lists each cell and the rock it
// ends with; closeDam(share) raises every cell to that share of it, so the wall grows as the blocks come to rest
// (laid all at once when the last block stopped, it popped up out of nowhere).
function damCells(world, s) {
  const t = world.terrain, n = t.size, top = s.base + SLIDE.damHeight, low = s.base + SLIDE.damHeight * SLIDE.saddle;
  const [from, to] = s.span = floorSpan(world, s, top);
  const sad = from + (to - from) * (0.25 + 0.5 * ((s.seedR % 1000) / 1000)); // where along the crest the low point sits
  const cells = [];
  for (let k = 0; k < n * n; k++) {
    if (t.filled[k] <= SEA_LEVEL) continue;
    const x = ((k % n) / (n - 1) - 0.5) * t.worldSize - s.x, z = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize - s.z;
    const o = Math.abs(x * s.axis.x + z * s.axis.z), sd = x * s.across.x + z * s.across.z;
    if (o > SLIDE.damHalf || sd < from - 200 || sd > to + 200) continue; // the whole floor, wall to wall (a lake on the line too)
    const crest = low + (top - low) * Math.min(1, Math.abs(sd - sad) / 600), want = (crest - t.filled[k]) * (1 - (o / SLIDE.damHalf) ** 2);
    if (want > 0) cells.push(k, want);
  }
  return cells;
}
function closeDam(world, s, share = 1) {
  const c = (s.damCells ??= damCells(world, s));
  for (let i = 0; i < c.length; i += 2) {
    const k = c[i], want = c[i + 1] * share;
    if (want > world.rock[k]) { world.treeRock[k] += want - world.rock[k]; world.rock[k] = want; world.dirty.push(k); }
  }
}

// The dam's low point: across the valley along its line, the lowest top of the debris on the floor (where the pond
// spills first). Only where debris lies: open ground beside it is valley wall or a gap water already runs through.
function lowPoint(world, s) {
  const t = world.terrain;
  let best = null;
  const [from, to] = s.span ?? [-3000, 3000];
  for (let sd = from; sd <= to; sd += 100) {
    let top = -Infinity, rock = 0, fx = 0, fz = 0;
    for (let o = -500; o <= 500; o += 100) {
      const x = s.x + s.axis.x * o + s.across.x * sd, z = s.z + s.axis.z * o + s.across.z * sd, k = cellIndex(t, x, z), v = t.filled[k] + world.rock[k];
      if (v > top) { top = v; fx = x; fz = z; }
      rock = Math.max(rock, world.rock[k]);
    }
    if (t.filled[cellIndex(t, fx, fz)] > s.base + 150) continue; // up the valley side (a gap in the debris on the floor counts: water runs through it)
    if (!best || top < best.top) best = { top, x: fx, z: fz };
  }
  return best;
}

function slideStep(world) {
  const s = world.slide, t = world.terrain;
  if (!s || s.state === 'done') return;
  const age = world.tick - s.tick, set = (state) => { s.state = state; s.tick = world.tick; world.events.push({ type: 'slide', phase: state, x: s.x, z: s.z, by: s.by, target: s.target, tick: world.tick }); };
  if (s.state === 'armed') {
    // Each basin filled once counts for good; enough of them and the slope gives way.
    const need = Math.min(SLIDE.need, Math.ceil(s.basins.length * 2 / 3));
    for (const b of s.basins) {
      if (b.filled) continue;
      const r = world.rivers.find((o) => isRacing(o) && !o.dropping && o.inLake === b.id); // the first river into it latches it
      if (!r) continue;
      b.filled = true; s.filled = (s.filled ?? 0) + 1;
      const by = r.idx;
      if (s.filled < need) world.events.push({ type: 'slide', phase: 'soaking', filled: s.filled, need, basin: b.id, x: b.x, z: b.z, by, tick: world.tick });
      else s.by = by; // the last lake: this river sets the slope off
    }
    s.wet = need ? Math.min(1, (s.filled ?? 0) / need) : 1;
    if (s.wet >= 1) {
      // It comes down ahead of the leader (owner, 2026-11-17: placed on the map, it fell behind the leaders and was
      // just something that happens): on the first steep face from SLIDE.ahead metres down the course from the
      // leading river, so the warning and the fall land in front of it. Whoever reached the last lake rides the burst
      // (a leader-targeting catch-up item should pay the one who used it, bs flood-141).
      // Ahead of the river the race is watched from when there is one (world.slideFocus: the player in a solo race;
      // owner, 2026-11-18: in 9th place they never saw the rocks, as the whole slide, crack to burst, took about 30 s
      // 7 km ahead of the leader while 9th was 7-13 km further back). The leader otherwise (bot races, tools).
      const t = world.terrain, len = t.long * t.worldSize;
      let lead = null;
      const focus = world.rivers.find((o) => o.id === world.slideFocus && isRacing(o) && !o.dropping);
      if (focus) lead = focus;
      else for (const o of world.rivers) if (isRacing(o) && !o.dropping && (!lead || world.toBeach[cellIndex(t, o.x, o.z)] < world.toBeach[cellIndex(t, lead.x, lead.z)])) lead = o;
      if (lead) {
        const a0 = t.along[cellIndex(t, lead.x, lead.z)], want = world.toBeach[cellIndex(t, lead.x, lead.z)] - SLIDE.ahead;
        if (placeSlide(world, s, a0, a0, a0 + 0.35, want) || placeSlide(world, s, a0, a0, 0.97)) s.target = lead.idx;
      }
      s.placed = world.tick + 1;
      // The load it takes to give way scales with the rivers above it, as fieldShare scales it with the field: placed
      // ahead of a river near the back, one or two rivers above it took 40-157 s to bring it down and the river it
      // was placed for had passed it (seeds 126 and 4, 2026-11-18).
      let above = 0;
      for (const o of world.rivers) if (isRacing(o) && !o.dropping && world.toBeach[cellIndex(t, o.x, o.z)] > s.reach) above++;
      s.hold = Math.min(fieldShare(world), Math.max(1, above) / SLIDE.field);
      set('cracking');
    }
    return;
  }
  if (s.state === 'cracking') {
    // The hill gives way by the water above it: every river still upstream of the dam loads it with its volume.
    let up = 0;
    for (const r of world.rivers) if (isRacing(r) && !r.dropping && world.toBeach[cellIndex(t, r.x, r.z)] > s.reach) up += r.volume;
    s.load = (s.load ?? 0) + up;
    s.give = Math.min(1, s.load / (SLIDE.hillLoad * (s.hold ?? fieldShare(world))));
    if (s.give >= 1 || !up) { releaseBlocks(world, s); set('falling'); }
    return;
  }
  if (s.state === 'falling') {
    const moving = stepBlocks(world, s, age);
    // The wall grows with the share of blocks at rest, so the valley closes as the debris arrives.
    const share = 1 - moving / Math.max(1, s.blocks.length);
    if (moving && share > (s.damShare ?? 0) + 0.04) { s.damShare = share; closeDam(world, s, share); }
    if (!moving) { closeDam(world, s); s.saddle = lowPoint(world, s); makeBasin(world, s); set('dammed'); }
    return;
  }
  if (s.state === 'dammed') {
    // The basin fills with the valley's inflow, the lakes above draining into it, and the water pulses pour into it
    // (pulses()); full, it bursts at the low point.
    if (s.cap && s.pondVol < s.cap) {
      let want = Math.min(s.cap / (SLIDE.fillSeconds * TICK_HZ), s.cap - s.pondVol);
      const feeders = s.basins.filter((b) => b.filled), spare = (b) => Math.max(0, world.lakeVol[b.id] - world.lakeCap[b.id] * SLIDE.lakeKeep);
      const pool = feeders.reduce((a, b) => a + spare(b), 0);
      if (pool > 0) for (const b of feeders) { const take = Math.min(spare(b), want * spare(b) / pool); world.lakeVol[b.id] -= take; s.pondVol += take; }
    }
    const lip = s.saddle ? Math.max(0, s.saddle.top - s.base) : 0;
    s.level = s.cap ? Math.min(1, s.pondVol / s.cap) * lip : 0;
    if (!s.cap || s.pondVol >= s.cap) {
      s.breach = s.saddle ? { x: s.saddle.x, z: s.saddle.z } : { x: s.x, z: s.z };
      s.cut = null; s.wave = s.pondVol; // the channels open again; the wave is the basin's water
      for (const idx of Object.keys(s.cutLog ?? {}).map(Number).sort((a, b) => a - b)) {
        const r = world.rivers[idx], e = s.cutLog[idx], left = Math.min(e.lost, s.wave);
        if (!r || !isRacing(r) || left <= 0) continue;
        s.wave -= left; r.damFeed = { at: e.at, per: e.lost / e.n, left, from: world.tick };
        r.pulseAt = Math.min(r.pulseAt, world.tick + 1); // the first one leaves the dam now
      }
      set('burst'); s.front = s.reach; ridePond(world, s);
      const by = world.rivers[s.by]; // whoever set it off rides it, wherever it is
      if (by && isRacing(by) && !by.dropping && !s.rode.has(by.idx)) ride(world, s, by, SLIDE.rideFromPond);
      s.lakesBelow = lakesBelow(world, s);
    }
    return;
  }
  // Bursting: the breach at the low point washes out; the rest of the debris stays and narrows the river (a rapid
  // through the gap, slack water behind the remains: flood-118). The wave runs down the route.
  if (age <= SLIDE.burstTicks) {
    // The breach at the low point washes out; the outburst scours the rest of the dam down to low rubble across
    // the whole floor (it stood 110 m high beside a 600 m gap, and rivers away from the gap sat behind it for a
    // minute: 3 to 6 of 12 on seeds 43 and 99, 2026-11-16). The rubble stays as roughness (flood-118).
    const n = t.size, b = s.breach, f = (age + 1) / (SLIDE.burstTicks + 1);
    const [from, to] = s.span ?? [-3000, 3000];
    const gx = (s.x / t.worldSize + 0.5) * (n - 1), gy = (s.z / t.worldSize + 0.5) * (n - 1);
    const reach = Math.ceil((Math.max(Math.abs(from), Math.abs(to)) + SLIDE.damHalf + 400) / t.cell);
    const bAt = (b.x - s.x) * s.across.x + (b.z - s.z) * s.across.z;
    for (let y = Math.max(1, Math.round(gy) - reach); y <= Math.min(n - 2, Math.round(gy) + reach); y++) for (let x = Math.max(1, Math.round(gx) - reach); x <= Math.min(n - 2, Math.round(gx) + reach); x++) {
      const k = y * n + x, was = world.rock[k];
      if (was <= 0) continue;
      const wxk = (x / (n - 1) - 0.5) * t.worldSize - s.x, wzk = (y / (n - 1) - 0.5) * t.worldSize - s.z;
      const o = Math.abs(wxk * s.axis.x + wzk * s.axis.z), sd = wxk * s.across.x + wzk * s.across.z;
      if (o > SLIDE.damHalf + 300 || sd < from - 400 || sd > to + 400) continue;
      const keep = Math.abs(sd - bAt) <= SLIDE.breachR ? 0 : Math.min(was, SLIDE.rubble);
      const now = was - (was - keep) * f;
      if (now < was) { world.rock[k] = now; world.treeRock[k] += now - was; world.dirty.push(k); }
    }
    for (const bl of s.blocks) if (Math.abs((bl.x - s.x) * s.across.x + (bl.z - s.z) * s.across.z - bAt) < SLIDE.breachR) bl.gone = true;
  }
  s.level = Math.max(0, s.level * (1 - 1 / SLIDE.burstTicks));
  s.front = s.reach - SLIDE.waveSpeed * age * DT;
  const lo = s.front - 200, hi = s.front + SLIDE.waveBand;
  for (const r of world.rivers) {
    if (!isRacing(r) || r.dropping || s.wave <= 0) continue;
    const at = world.toBeach[cellIndex(t, r.x, r.z)];
    if (!s.rode.has(r.idx) && at <= hi && at >= lo) { s.rode.add(r.idx); startGouge(world, r, true); world.events.push({ type: 'flood-gouge', river: r.idx, tick: world.tick }); continue; }
    // A channel the front crosses (a river whose head is further down): the wave pours into it there.
    if (at >= lo || s.fed?.has(r.idx)) continue;
    for (let i = r.path.length - 1; i >= 0; i -= 2) {
      const q = r.path[i], b = world.toBeach[cellIndex(t, q.x, q.z)];
      if (b < lo) continue;
      if (b <= hi) { const give = s.wave * SLIDE.channelShare; s.wave -= give; feed(r, i, give); (s.fed ??= new Set()).add(r.idx); }
      break;
    }
  }
  // Lakes the front reaches fill to their brim and spill.
  while (s.lakesBelow?.length && s.lakesBelow[0].at >= lo && s.wave > 0) {
    const l = s.lakesBelow.shift().id, room = Math.max(0, world.lakeCap[l] * SLIDE.spill - world.lakeVol[l] - world.lakePending[l]), take = Math.min(room, s.wave);
    world.lakePending[l] += take; s.wave -= take;
  }
  if (age >= SLIDE.waveTicks || s.wave <= 0 || s.front <= 0) {
    if (s.wave > 0) (world.water ??= { pumped: 0, sky: 0, ground: 0, sea: 0 }).sea += s.wave; // the rest runs on to the sea
    s.wave = 0; set('done');
  }
}

// Rivers held in the pond when it breaks: they go with the whole lake.
// Every river behind the dam rides the burst; those in the basin take a bigger share of its water.
function ridePond(world, s) {
  for (const r of world.rivers) {
    if (!isRacing(r) || r.dropping) continue;
    if (world.toBeach[cellIndex(world.terrain, r.x, r.z)] >= s.reach - 300) ride(world, s, r, inBasin(world, s, r.x, r.z) ? SLIDE.rideFromPond : 1);
  }
}
// The field against the standard 20 (owner, 2026-11-18: 20 rivers is the base to test on; 12 is easy mode): what the
// whole field pours into the slide's hill and basin grows with the rivers in it, so its timing is scaled by this.
const fieldShare = (world) => Math.max(0.3, world.rivers.length / SLIDE.field);
export const inBasin = (world, s, x, z) => !!s?.pond?.[cellIndex(world.terrain, x, z)];

// The basin behind the dam: every cell connected to the floor just upstream that lies below the dam's low point, and
// the channels the debris cut (cells on the dam line under cutRock of rock).
function makeBasin(world, s) {
  const t = world.terrain, n = t.size, top = s.saddle?.top ?? -Infinity, pond = new Uint8Array(n * n), cut = new Uint8Array(n * n);
  const proj = (k) => (((k % n) / (n - 1) - 0.5) * t.worldSize - s.x) * s.axis.x + ((Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize - s.z) * s.axis.z;
  let cap = 0, cells = 0;
  // From the lowest open ground just upstream of the dam (the floor there can be under debris).
  let seed = -1;
  for (let o = -2500; o <= -100; o += 100) for (let sd = -2000; sd <= 2000; sd += 100) {
    const k = cellIndex(t, s.x + s.axis.x * o + s.across.x * sd, s.z + s.axis.z * o + s.across.z * sd), g = t.filled[k] + Math.max(0, world.rock[k]);
    if (t.mask[k] && g < top && (seed < 0 || g < t.filled[seed] + Math.max(0, world.rock[seed]))) seed = k;
  }
  const q = seed < 0 ? [] : [seed];
  if (seed >= 0) pond[seed] = 1;
  while (q.length && cells < SLIDE.pondCells) {
    const k = q.shift(); cells++;
    cap += (top - t.filled[k] - Math.max(0, world.rock[k])) * SLIDE.pondPerCell;
    const x = k % n;
    for (const j of [k - 1, k + 1, k - n, k + n]) {
      if (j < 0 || j >= n * n || pond[j] || (j === k - 1 && x === 0) || (j === k + 1 && x === n - 1)) continue;
      if (t.filled[j] + Math.max(0, world.rock[j]) >= top || t.filled[j] <= SEA_LEVEL || proj(j) > 300) continue;
      pond[j] = 1; q.push(j);
    }
  }
  for (let k = 0; k < n * n; k++) if (world.rock[k] >= SLIDE.cutRock && Math.abs(proj(k)) < 700) cut[k] = 1;
  // Bigger fields pour in more: the basin's hold scales with the field (and never falls under minCap of it), so it
  // fills in about the same time with 12 rivers or 40 (owner, 2026-11-18: throttle by river count).
  s.pond = pond; s.cut = cut; s.cap = Math.min(Math.max(cap, SLIDE.minCap), SLIDE.maxCap) * fieldShare(world);
}

// The lakes below the dam, nearest first, with how far each lies along the route.
function lakesBelow(world, s) {
  const at = new Map();
  for (let k = 0; k < world.lakeOf.length; k++) { const l = world.lakeOf[k]; if (l >= 0) at.set(l, Math.max(at.get(l) ?? -Infinity, world.toBeach[k])); }
  return [...at].filter(([, a]) => a < s.reach).map(([id, a]) => ({ id, at: a })).sort((a, b) => b.at - a.at || a.id - b.id);
}

// A ride is a surge the river does not pay for: the same machinery (speed floor, lift, hop), more water.
function ride(world, s, r, k) {
  s.rode.add(r.idx);
  const take = Math.min(s.wave ?? 0, TUNE.startVolume * SLIDE.gift * k); // out of the basin's water, never made
  s.wave -= take; grow(r, take);
  r.surgeT = 0; r.surgeBuild = 0; r.surgeFrom = r.speed; r.surgeLen = SLIDE.waveTicks; // carried for the whole wave
  r.surgeSpeed = SLIDE.carry * TUNE.maxSpeed;
  r.surgeAt = Math.max(r.surgeAt ?? 0, world.tick + r.surgeLen);
  world.events.push({ type: 'flood-ride', river: r.idx, pond: k > 1, tick: world.tick });
}
