import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { generateIsland, stats, fingerprint, findLakes, TUTORIAL as COURSE } from '../shared/terrain.js';
import { createWorld, rollIsland, addRiver, isLive, step, predictPath, gougeReady, gougeTarget, gougeCost, surgeReady, surfaceAt, cellIndex, riverFingerprint, standings, isRacing, dropZone, landingCell, keepInZone, skyBase, startLine, pastLine, descentLane, laneHalf, dischargeOf, headOf, widthOf, spawnBand, heatFront, slopeT, lakeLevel, lakeVolAt, skyClouds, isSummit, DT, TICK_HZ, TUNE, SLIDE } from '../shared/river.js';
import { createBot, botSteer, flowFrom } from '../shared/bot.js';
import { decodeFrame, FP_EVERY, FINISH_WINDOW } from '../shared/protocol.js';
import { buildTerrainMesh, buildSeabed, applyCarve, resetCarve, setLakeLevel, highlightZone, markBeach, castTrees, buildDetailPatch, placeDetailPatch, hideDetailPatch, VERT } from './terrainMesh.js';
import { buildSea, buildLakes, makeSurge, makeSpray, updateSpray, burstSpray, tickWater } from './water.js';
import { Ribbon } from './ribbon.js';
import { createInput } from './input.js';
import { createHaptics } from './haptics.js';
import { connect } from './net.js';
import { createAudio } from './audio.js';
import { alphaWanted, createFeedback } from './feedback.js';
import { groupCrossings } from './crossmarks.js';
import { buildTrees, buildRocks, buildCrags, buildArch, clearTrees, clearAround, buildLava, coolLava, pulseLava, treeFade } from './scenery.js';

// Test/debug surface. Tests poll this instead of waiting on wall-clock time.
const dbg = (window.__flood = { ready: false, error: null, frames: 0, steers: [], prints: new Map() });
dbg.pilot = new URLSearchParams(location.search).has('pilot');

const params = new URLSearchParams(location.search);
// Stamped with the commit at deploy (see .github/workflows/pages.yml); shown small, so a stale cache is visible.
const BUILD = '__BUILD__';
document.getElementById('build').textContent = BUILD.startsWith('__') ? 'dev' : `build ${BUILD}`;
// A browser can keep an old index.html for ten minutes (GitHub Pages' cache),
// and with it the old build. Ask, uncached, which build is live; if it's newer,
// load it under a fresh URL (once: the ?v= marks the reload).
if (!BUILD.startsWith('__')) {
  fetch('./version.txt', { cache: 'no-store' }).then((r) => (r.ok ? r.text() : '')).then((live) => {
    live = live.trim();
    if (live && live !== BUILD && params.get('v') !== live) { params.set('v', live); location.replace(`${location.pathname}?${params}`); }
  }).catch(() => {});
}
const PLAYER = 'you';
// Alpha feedback mode (?alpha): logs each race, a form for opinions, a report to copy.
// Opening it pauses a solo race.
const fb = alphaWanted(params) ? createFeedback({ build: BUILD.startsWith('__') ? 'dev' : BUILD }) : null;

function fail(msg) {
  dbg.error = msg;
  const el = document.getElementById('fallback');
  el.textContent = msg;
  el.hidden = false;
}

// Phones and tablets: no MSAA and a lower pixel-ratio cap; fill rate is the bottleneck there.
const lowPower = navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches;
// ?lite (tests on software rendering): quarter-resolution, no trees or boulders.
const lite = new URLSearchParams(location.search).has('lite');
const maxRatio = lite ? 0.5 : lowPower ? 1.5 : 2;
// Adaptive resolution: a device that can't hold about 40 fps renders fewer pixels, in steps,
// never below a pixel ratio of 0.75 (phones) or 1 (desktops). Fill rate grows with the ratio
// squared (Brain seven#E98). Off in automated browsers, whose software GL is always slow.
let ratioScale = 1, slowEma = 1 / 60, slowCheck = 0;
const ratioFloor = lowPower ? 0.75 : 1;
const adaptive = new URLSearchParams(location.search).has('adaptive') || (!lite && !navigator.webdriver);
function adaptResolution(dt) {
  if (!adaptive || dt <= 0 || dt > 1 || document.hidden) return; // over 1 s: a stall or a hidden tab, not the GPU
  slowEma += (dt - slowEma) * 0.05;
  if ((slowCheck += dt) < 2) return;
  slowCheck = 0;
  const ratio = Math.min(window.devicePixelRatio, maxRatio) * ratioScale;
  if (slowEma > 1 / 40 && ratio > ratioFloor + 0.01) {
    ratioScale = Math.max(ratioFloor / Math.min(window.devicePixelRatio, maxRatio), ratioScale * 0.85);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, maxRatio) * ratioScale);
    renderer.setSize(window.innerWidth, window.innerHeight);
    slowEma = 1 / 45; // give the new size a fair start
  }
}

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ antialias: !lowPower, powerPreference: 'high-performance' });
} catch (e) {
  fail('WebGL is not available in this browser.');
  throw e;
}
renderer.setPixelRatio(Math.min(window.devicePixelRatio, maxRatio) * ratioScale);
renderer.setSize(window.innerWidth, window.innerHeight);
document.getElementById('app').appendChild(renderer.domElement);

const SKY = new THREE.Color('#b3cfe0');
const scene = new THREE.Scene();
scene.background = SKY;
// Aerial perspective: haze thickens exponentially with distance, as real air does
// (Koschmieder: contrast exp(-3.912 d / V), 2% left at the visibility V; Brain
// seven#E107: linear fog keeps the middle distance far too clear and flattens depth).
// Three's FogExp2 is exp(-(k d)^2); patch it to the physical exp(-k d).
const VISIBILITY = 30000; // metres
const fogChunk = THREE.ShaderChunk.fog_fragment.replace(
  'float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );',
  'float fogFactor = 1.0 - exp( - fogDensity * vFogDepth );');
const fogPatched = fogChunk !== THREE.ShaderChunk.fog_fragment;
THREE.ShaderChunk.fog_fragment = fogChunk;
// (If a Three update changed the chunk, the squared form still reaches 2% at the visibility.)
scene.fog = new THREE.FogExp2(SKY, fogPatched ? 3.912 / VISIBILITY : Math.sqrt(3.912) / VISIBILITY);
const fogBase = scene.fog.density;
// Haze lives in the lowest air (an aerosol scale height of about 1.5 km), so looking down from
// a falling drop crosses far less of it than a view along the ground: thin the fog with height.
// At 7 km up the island read as a grey wash (descent audit, 2026-11-09).
const HAZE_HEIGHT = 1500;
let hazeK = 1;
function hazeFor(alt, dt) {
  const want = alt > 0 ? HAZE_HEIGHT / (HAZE_HEIGHT + alt) : 1;
  hazeK += (want - hazeK) * Math.min(1, dt * 2);
  if (scene.fog) scene.fog.density = fogBase * hazeK;
}
// A warm, strong sun against a weaker, cool sky fill: the lit side and the shaded side of
// everything read apart (the fill used to be half the sun's strength, which flattened every form).
scene.add(new THREE.HemisphereLight('#cfe2f7', '#4d4638', 0.62));
const sun = new THREE.DirectionalLight('#ffe8c2', 3.9); // strong: at 27 degrees flat ground only catches 45% of it
scene.add(sun);

// The sky: a dome that goes from the haze colour at the horizon (so the fog meets it without a
// seam) to a deeper blue overhead, with a warm glow round the sun. Drawn at the far plane, behind everything.
const skyDome = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 12), new THREE.ShaderMaterial({
  side: THREE.BackSide, depthWrite: false, fog: false,
  uniforms: { uHaze: { value: SKY }, uZenith: { value: new THREE.Color('#4f86c4') }, uSun: { value: new THREE.Vector3(0, 1, 0) }, uGlow: { value: new THREE.Color('#ffe9c8') } },
  vertexShader: 'varying vec3 vDir; void main() { vDir = position; vec4 p = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0); gl_Position = p.xyww; }',
  fragmentShader: `uniform vec3 uHaze, uZenith, uGlow, uSun; varying vec3 vDir;
    void main() {
      vec3 d = normalize(vDir);
      float up = clamp(d.y, 0.0, 1.0);
      vec3 col = mix(uHaze, uZenith, pow(up, 0.55));
      float s = max(dot(d, uSun), 0.0);
      col += uGlow * (0.22 * pow(s, 6.0) + 0.9 * pow(s, 220.0));
      gl_FragColor = vec4(col, 1.0);
      #include <colorspace_fragment>
    }`,
}));
skyDome.frustumCulled = false;
skyDome.renderOrder = -10;
scene.add(skyDome);

// The island changes per race online, so its meshes are rebuilt on demand.
let terrain, terrainMesh, seabed, sea, lakesMesh, W, detail = null, detailStale = false, detailAt = 0; // detail: the fine ground near the camera (Summit Rush)
function useIsland(seed, made) {
  if (terrain?.seed === seed && terrain.course === made?.course) return;
  for (const m of [terrainMesh, seabed, sea, lakesMesh, detail]) if (m) { scene.remove(m); m.geometry.dispose(); m.material.dispose(); }
  detail = null;
  terrain = made ?? generateIsland(seed);
  W = terrain.worldSize;
  terrainMesh = buildTerrainMesh(terrain);
  seabed = buildSeabed(terrain);
  sea = buildSea(terrain);
  lakesMesh = buildLakes(terrain, findLakes(terrain).label);
  scene.add(terrainMesh, seabed, sea, lakesMesh);
  if (terrain.course === 'summit' && !lite) scene.add((detail = buildDetailPatch(terrainMesh)));
  const sd = terrainMesh.userData.sun; // per island: from the side of its course
  sun.position.set(W * sd[0], W * sd[1], W * sd[2]);
  skyDome.material.uniforms.uSun.value.set(sd[0], sd[1], sd[2]);
  Object.assign(dbg, { seed, fingerprint: fingerprint(terrain), stats: stats(terrain) });
}

// Every river has its own colour: its comet in the drop and its line on the map
// (the water itself is the same turquoise for all, as in the trailer).
const PLAYER_COLOR = '#3fd8ff';
const BOT_COLORS = ['#ff5fa2', '#ffd23f', '#7cff6b', '#ff6b3d', '#b36bff', '#ff3f5f', '#3fffbf', '#ffa53f', '#6b8cff', '#e8ff3f', '#ff8fd8', '#9fff3f',
  '#ff4fd8', '#3f9fff', '#ffcf8f', '#8fffe0'];
// Rival names in solo, in the trailer's spirit.
const BOT_NAMES = ['riverboi', 'mizu_chan', 'LaCascade', 'torrent99', 'xX_Delta_Xx', 'drip.exe', 'ruisseau_', 'rio_loco', 'Wasserfall', 'brookling',
  'tide.pod', 'Niagara_fan', 'oxbow', 'rapids_', 'el_arroyo', 'flumen', 'creekz', 'deltaforce', 'h2whoa', 'meander'];
// Past the first twenty, names repeat with a number (at 30 rivers two drops were both xX_Delta_Xx).
const botName = (i) => `${BOT_NAMES[i % BOT_NAMES.length]}${i >= BOT_NAMES.length ? Math.floor(i / BOT_NAMES.length) + 1 : ''}`;
const headGeo = new THREE.SphereGeometry(1, 20, 12);
const UP = new THREE.Vector3(0, 1, 0), tailDir = new THREE.Vector3();
const streakGeo = new THREE.CylinderGeometry(0.15, 1, 1, 8, 1, true).translate(0, 0.5, 0);
// Where your drop will touch down if you keep this heading: a ring on the start contour.
const marker = new THREE.Mesh(
  new THREE.RingGeometry(0.7, 1, 40).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: '#7ff0ff', transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide }),
);
marker.renderOrder = 2;
marker.visible = false;
// Drop guidance, all hidden once you land: a light beam standing on the
// landing spot (visible from the sky), the line your fall will follow, and an
// arrow on your drop showing which way it's heading.
const guideMat = (color, opacity) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false });
const beam = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 24, 1, true).translate(0, 0.5, 0), guideMat('#7ff0ff', 0.28));
beam.material.side = THREE.DoubleSide;
const course = new THREE.Line(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(9), 3)),
  new THREE.LineDashedMaterial({ color: '#eaffff', dashSize: 160, gapSize: 110, transparent: true, opacity: 0.9, depthTest: false }));
course.renderOrder = 3;
// A flat arrow lying level, pointing +z before it's turned to the heading.
const arrowShape = new THREE.Shape([[-0.22, -1], [0.22, -1], [0.22, 0.1], [0.6, 0.1], [0, 1], [-0.6, 0.1], [-0.22, 0.1]].map(([x, y]) => new THREE.Vector2(x, y)));
const arrow = new THREE.Mesh(new THREE.ShapeGeometry(arrowShape).rotateX(Math.PI / 2), guideMat('#ffe36b', 0.95));
arrow.material.side = THREE.DoubleSide;
arrow.renderOrder = 3;
arrow.material.depthTest = false;
// The landing area itself: every start cell glows, a band round the summit.
const zoneDots = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({
  color: '#8ff6ff', size: 140, sizeAttenuation: true, transparent: true, opacity: 0.85, depthWrite: false,
}));
zoneDots.renderOrder = 2;
function buildZoneDots() {
  const n = terrain.size, cells = startLine(world).cells, pos = new Float32Array(cells.length * 3); // the start line
  cells.forEach((k, i) => {
    const x = ((k % n) / (n - 1) - 0.5) * W, z = (Math.floor(k / n) / (n - 1) - 0.5) * W;
    pos.set([x, surfaceAt(world, x, z) * VERT + 25, z], i * 3);
  });
  zoneDots.geometry.dispose();
  zoneDots.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
}
const guides = [marker, beam, course, arrow, zoneDots];
for (const g of guides) g.visible = false;

// One render entry per river: ribbon, head and last-tick position for interpolation.
const shadowGeo = new THREE.CircleGeometry(1, 24).rotateX(-Math.PI / 2), stemGeo = new THREE.CylinderGeometry(1, 1, 1, 6, 1, true).translate(0, 0.5, 0);
const skyY = () => skyBase(world) * VERT; // falling drops and drop clouds count their height from the start line's
function makeEntry(r, i) {
  const mine = r === river;
  const color = mine ? PLAYER_COLOR : BOT_COLORS[i % BOT_COLORS.length];
  const ribbon = new Ribbon(color, mine);
  // Falling, a river is a comet: a bright head in its colour and a glowing tail.
  const head = new THREE.Mesh(headGeo, new THREE.MeshBasicMaterial({ color: new THREE.Color(color).lerp(new THREE.Color('#ffffff'), 0.45) }));
  const streak = new THREE.Mesh(streakGeo, new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: mine ? 0.95 : 0.85, depthWrite: false,
  }));
  // Its course on the map: a line in its colour.
  const line = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color, depthTest: false, side: THREE.DoubleSide }));
  line.renderOrder = 6;
  line.frustumCulled = false;
  line.visible = false;
  scene.add(line);
  // On the ground the head is a foaming surge throwing spray, as in the trailer.
  const surge = makeSurge(mine), spray = makeSpray();
  // Falling: a shadow on the ground under the drop and a thin stem down to it,
  // so where it is over the ground (and over the clouds' shadows) reads at once.
  const shadow = new THREE.Mesh(shadowGeo, new THREE.MeshBasicMaterial({ color: '#000000', transparent: true, opacity: mine ? 0.45 : 0.25, depthWrite: false }));
  const stem = new THREE.Mesh(stemGeo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: mine ? 0.55 : 0.25, depthWrite: false }));
  scene.add(ribbon.mesh, head, streak, surge, spray, shadow, stem);
  return { r, ribbon, head, streak, surge, spray, line, shadow, stem, color, prev: { x: r.x, z: r.z }, mx: r.dx, mz: r.dz };
}

const camera = new THREE.PerspectiveCamera(55, 1, 20, 400000);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.maxPolarAngle = 1.45;
controls.minDistance = 2000;
controls.maxDistance = 48000 * 2.5;
controls.enabled = false;

let baseFov = 55;
function fitCamera() {
  const aspect = window.innerWidth / window.innerHeight;
  camera.aspect = aspect;
  // Keep the horizontal view wide in portrait, so phones see the banks too.
  camera.fov = baseFov = aspect < 1 ? Math.min(85, (2 * Math.atan(Math.tan((55 * Math.PI) / 360) / aspect) * 180) / Math.PI) : 55;
  camera.updateProjectionMatrix();
  // Re-read the pixel ratio: zoom, OS scaling or a new monitor change it after load.
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, maxRatio) * ratioScale);
  renderer.setSize(window.innerWidth, window.innerHeight);
}
fitCamera();
addEventListener('resize', fitCamera);

const input = createInput(renderer.domElement);
// Once a controller shows up, say how to use it.
input.onPad = () => {
  padSeen = true;
  document.getElementById('help').textContent = 'Controller: left stick steers (and the D-pad); falling, its up / down tilts the view · right stick: falling, up dives (speed, then lift when you let go); once landed it looks around, up for a raised view · RB: dash while falling · A: gouge (select / race again in menus) · RB: surge · X: sound';
};
const audio = createAudio();
const muteBtn = document.getElementById('mute');
const showMute = () => { muteBtn.textContent = audio.muted ? '🔇' : audio.blocked ? `🔈 ${lowPower ? 'tap' : 'click'} for sound` : '🔊'; };
// A gamepad press can't start sound in a browser: say so until a click or key wakes it.
setInterval(showMute, 1000);
muteBtn.onclick = () => { audio.toggle(); showMute(); };
document.getElementById('mapbtn').onclick = () => pendingActions.push('map');
showMute();
const hud = {
  dist: document.getElementById('dist'),
  time: document.getElementById('time'),
  litres: document.getElementById('litres'),
  depth: document.getElementById('depth'),
  drain: document.getElementById('drain'),
  drainText: document.getElementById('drain-text'),
  rank: document.getElementById('rank'),
  pop: document.getElementById('pop'),
  feed: document.getElementById('feed'),
  banner: document.getElementById('banner'),
  menu: document.getElementById('menu'),
  status: document.getElementById('status'),
  hint: document.getElementById('hint'),
  skill: document.getElementById('skill'),
  skillNote: document.querySelector('#skill small'),
  surge: document.getElementById('surge'),
  surgeNote: document.querySelector('#surge small'),
};
// The skill button: a tap works like Space / E / pad B.
hud.skill.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); input.pressSkill(); });
hud.surge.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); input.pressSurge(); });
let siltSaid = false, wetSaid = false; // said once a page: silt and wet beds explained in the feed
let gougeShakeAt = 0; // ms: when your own gouge landed (the camera jolts)

// Rivers per race (owner, 2026-11-14): chosen on the start screen, from the ski map's 12 up to 80; ?bots overrides.
const RIVER_STEPS = [12, 20, 30, 40, 60, 80];
// 20 is the standard field (owner, 2026-11-18); 12 stays as the easy choice.
let riversWanted = 20;
try { riversWanted = Number(localStorage.getItem('flood.rivers')) || 20; } catch { /* no storage */ }
if (!RIVER_STEPS.includes(riversWanted)) riversWanted = 20;
// The course (owner, 2026-11-14): the ski slope, or Summit Rush (docs/summit-rush.md); ?course=summit overrides.
const COURSES = [['ski', 'Ski slope'], ['summit', 'Summit Rush (experimental)']];
let courseWanted = 'ski';
try { courseWanted = localStorage.getItem('flood.course') || 'ski'; } catch { /* no storage */ }
if (params.has('course')) courseWanted = params.get('course');
// Training's test maps (owner, 2026-11-14): not in the Course list, started from the menu's Training entries.
// The Landslide: a small map where a slope comes down ahead of the player, dams the valley and bursts.
const TRAINING = { slide: { seed: 11 } }; // 11 on the full-size map: most finishers and fewest knockouts of 12 seeds with six ringed lakes (bot races, 2026-11-16), and its dam fills in about 8 s
let trainingCourse = TRAINING[params.get('course')] ? params.get('course') : null;
if (!COURSES.some(([k]) => k === courseWanted)) courseWanted = 'ski';
const botCount = () => (params.has('bots') ? Math.max(0, Math.min(79, Number(params.get('bots')))) : riversWanted - 1);

// A race: the world plus what draws it. `river` is null when spectating.
let trees, rocks, lava, crags, arch; // scenery for the current race
let world, river, entries = [], bots = [], focus, names = {}, acc = 0, mapView, endShown, mode, raceOver, finalShown;
let recordBanked = false, recordNotes = [];
let paused = false; // solo: the race clock stops; online: just the menu over a running race
// Settings, kept in this browser.
const buzz = createHaptics(() => settings.shake); // vibration follows the shake option
const settings = (() => { try { return { preview: true, shake: true, ...JSON.parse(localStorage.getItem('flood.settings') || '{}') }; } catch { return { preview: true, shake: true }; } })();
const saveSettings = () => { try { localStorage.setItem('flood.settings', JSON.stringify(settings)); } catch { /* no storage */ } }; // this race's results banked into flood.record yet; personal bests it set
// The end of the race: once the first river reaches the sea, the rest have
// FINISH_WINDOW to follow it; whole seconds left (null before that).
const firstFinish = () => Math.min(...world.rivers.filter((r) => r.finished).map((r) => r.finishTick));
function finishLeft() {
  const f = firstFinish();
  return Number.isFinite(f) ? Math.max(0, Math.ceil((FINISH_WINDOW - (world.tick - f)) / TICK_HZ)) : null;
}

// Metres between a river and the heat front behind it (Infinity before it starts).
function heatGap(r) {
  const f = heatFront(world), t = world.terrain;
  return f === -Infinity ? Infinity : (slopeT(world, r.x, r.z) - f) * 2 * t.long * (t.worldSize / 2);
}

// Weather: the heat front as a glowing wall of shimmering air across the
// island, and a storm as a dark cloud with a curtain of rain under it.
let heatWall = null;
function updateWeather(time) {
  const t = world.terrain;
  if (!heatWall) {
    const mat = new THREE.MeshBasicMaterial({ color: '#ff6a2a', transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false, fog: false });
    heatWall = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
    heatWall.renderOrder = 3;
    scene.add(heatWall);
  }
  const front = heatFront(world);
  heatWall.visible = front > -Infinity && front < 1.05 && !mapView;
  if (heatWall.visible) {
    const half = t.worldSize / 2, u = (front * 2 * t.long - t.long + t.shift) * half;
    heatWall.position.set(t.axis.x * u, 2600 * VERT * 0.5, t.axis.y * u);
    heatWall.scale.set(t.worldSize * 0.6, 2600 * VERT, 1);
    heatWall.rotation.set(0, Math.atan2(t.axis.x, t.axis.y), 0);
    heatWall.material.opacity = 0.18 + 0.06 * Math.sin(time * 3);
  }
}
// A flash round the screen edge: gold when you win a hit, red when you lose one.
const edgeEl = document.getElementById('edge');
function flashEdge(color) {
  if (!edgeEl) return;
  edgeEl.style.boxShadow = `inset 0 0 80px 24px ${color}`;
  edgeEl.classList.remove('on'); void edgeEl.offsetWidth; edgeEl.classList.add('on');
}

// The altimeter: while falling, a bar down the left edge with your height and
// the clouds ahead at theirs, so you can see at a glance whether to dive or float.
const altEl = document.getElementById('alti');
function showAltimeter() {
  if (!altEl) return;
  const me = river, on = !!me?.dropping && !mapView;
  altEl.hidden = !on;
  if (!on) return;
  const base = skyBase(world), gnd = surfaceAt(world, me.x, me.z) - base, top = TUNE.dropAlt * 1.05, bot = Math.min(0, gnd);
  const y = (h) => `${(100 * (1 - (h - bot) / (top - bot))).toFixed(1)}%`;
  const ax = me.dx, az = me.dz;
  const marks = skyClouds(world).filter((c) => !c.low && c.water > 0 && (c.x - me.x) * ax + (c.z - me.z) * az > -200 && Math.hypot(c.x - me.x, c.z - me.z) < 3500)
    .map((c) => { const level = Math.abs(c.alt - me.alt) <= TUNE.cloudDepth; return `<i class="cl${level ? ' lv' : ''}" style="top:${y(c.alt)}" title="cloud"></i>`; }).join('');
  const html = `<b style="top:${y(gnd)}" class="gnd"></b>${marks}<em style="top:${y(me.alt)}">${Math.round(me.alt - gnd)} m${me.draft ? '<br>slipstream' : ''}</em>`;
  if (altEl.innerHTML !== html) altEl.innerHTML = html;
}

// The descent lane's walls: two glowing curtains in the sky narrowing to the
// start line, shown while you fall, so being stopped at an edge reads as a wall.
let laneMesh = null, laneWorld = null;
function updateLane() {
  if (!descentLane(world)) { if (laneMesh) laneMesh.visible = false; return; } // Summit Rush: straight down, no lane
  if (laneWorld !== world) {
    if (laneMesh) { scene.remove(laneMesh); laneMesh.geometry.dispose(); laneMesh.material.dispose(); }
    laneWorld = world;
    const lane = descentLane(world), ax = terrain.axis.x, az = terrain.axis.y, segs = 24, pos = [], idx = [];
    const lo = skyY() - 600, hi = skyY() + TUNE.dropAlt + 1500;
    for (const side of [-1, 1]) for (let i = 0; i <= segs; i++) {
      const d = (lane.run * 1.15 * i) / segs, u = lane.uLine - d, lat = lane.c + side * laneHalf(lane, d);
      const x = ax * u - az * lat, z = az * u + ax * lat, base = pos.length / 3;
      pos.push(x, lo, z, x, hi, z);
      if (i) idx.push(base - 2, base - 1, base, base - 1, base + 1, base);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    laneMesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: '#7fd8ff', transparent: true, opacity: 0.12, side: THREE.DoubleSide, depthWrite: false }));
    scene.add(laneMesh);
  }
  laneMesh.visible = !!river?.dropping && !mapView;
}

// Rain clouds in the sky during the drop: puffs of white, gone once taken.
let skyMeshes = null, skyWorld = null, cloudShadows = [];
let cloudGot = 0, cloudSaidAt = 0;
function updateSkyClouds() {
  if (skyWorld !== world) {
    if (skyMeshes) for (const m of skyMeshes) { scene.remove(m); m.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); }); }
    for (const s of cloudShadows) if (s) { scene.remove(s); s.material.dispose(); }
    skyWorld = world; cloudGot = 0;
    // A drop cloud's shadow on the ground: line your own shadow up with it.
    cloudShadows = skyClouds(world).map((c) => {
      if (c.low) return null;
      const s = new THREE.Mesh(shadowGeo, new THREE.MeshBasicMaterial({ color: '#0a2030', transparent: true, opacity: 0.28, depthWrite: false }));
      scene.add(s);
      return s;
    });
    const mat = new THREE.MeshLambertMaterial({ color: '#f4f8ff', transparent: true, opacity: 0.92 });
    skyMeshes = skyClouds(world).map((c, i) => {
      const g = new THREE.Group();
      for (let j = 0; j < 5; j++) {
        const puff = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 1), mat);
        const a = (j / 5) * Math.PI * 2 + i;
        puff.position.set(Math.cos(a) * 0.45, (j % 2) * 0.25, Math.sin(a) * 0.45);
        puff.scale.setScalar(0.55 + 0.1 * (j % 3));
        g.add(puff);
      }
      g.scale.set(TUNE.cloudRadius, c.low ? 220 : TUNE.cloudDepth, TUNE.cloudRadius);
      if (c.low) {
        // A grey-bellied rain cloud with a shaft of rain to the ground: water here.
        const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.75, 0.9, c.alt / 220, 20, 1, true),
          new THREE.MeshBasicMaterial({ color: '#8fc4ea', transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false }));
        shaft.position.y = -c.alt / 440;
        g.add(shaft);
      }
      g.position.set(c.x, (c.low ? surfaceAt(world, c.x, c.z) * VERT : skyY()) + c.alt, c.z);
      scene.add(g);
      return g;
    });
  }
  const falling = world.rivers.some((r) => r.dropping);
  // (Lite mode, for tests and weak machines, skips the low clouds' big translucent shafts.)
  skyClouds(world).forEach((c, i) => {
    const m = skyMeshes[i];
    if (c.low) { m.visible = c.taken < 0 && !lite; return; }
    // Drop clouds shrink and rise as rivers inside drain them.
    m.visible = c.water > 0 && c.taken < 0 && falling && !mapView;
    const rad = c.radius ?? TUNE.cloudRadius;
    m.scale.set(rad, TUNE.cloudDepth * Math.max(0.4, rad / TUNE.cloudRadius), rad);
    m.position.y = skyY() + c.alt;
    const sh = cloudShadows[i];
    if (sh) { sh.visible = m.visible; sh.position.set(c.x, surfaceAt(world, c.x, c.z) * VERT + 10, c.z); sh.scale.set(rad, 1, rad); }
  });
}

// The map: straight down on the island from above the middle of the run, the
// summits at the top of the screen and the finish beach at the bottom, the
// whole slope in view (it was a far orbit: the island filled a tenth of it).
const mapFog = scene.fog;
function frameMap() {
  const top = spawnBand(world).top, n = terrain.size, round = isSummit(world);
  const sx = ((top % n) / (n - 1) - 0.5) * W, sz = (Math.floor(top / n) / (n - 1) - 0.5) * W;
  const bx = world.beachAt.x, bz = world.beachAt.z, cx = round ? terrain.centre.x : (sx + bx) / 2, cz = round ? terrain.centre.z : (sz + bz) / 2;
  const half = round ? 29000 : Math.hypot(bx - sx, bz - sz) / 2 * 1.35, ax = (bx - sx) / (2 * half / 1.35 || 1), az = (bz - sz) / (2 * half / 1.35 || 1);
  const fov = (camera.fov * Math.PI) / 180, aspect = camera.aspect || 1;
  const fit = Math.max(half, (half * 0.6) / Math.min(1, aspect)); // the run is long; leave the width room on tall screens
  const h = fit / Math.tan(fov / 2);
  const y = surfaceAt(world, cx, cz) * VERT;
  controls.target.set(cx, y, cz);
  // A slight lean from the beach side keeps 'up' on screen pointing to the summits.
  camera.position.set(cx + ax * h * 0.08, y + h, cz + az * h * 0.08);
  camera.lookAt(controls.target);
  controls.update();
}
// On the map, the finish is a big gold disc you can't miss.
const finishDisc = new THREE.Mesh(new THREE.RingGeometry(0.6, 1, 48).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: '#ffd166', transparent: true, opacity: 0.85, depthTest: false, side: THREE.DoubleSide }));
finishDisc.renderOrder = 6;
finishDisc.visible = false;
scene.add(finishDisc);

// The finish: red and white posts along the one beach that ends the race
// (two instanced meshes: one draw call per colour, however long the beach).
let finishFlags = null;
function placeFinishFlags() {
  if (finishFlags) { scene.remove(finishFlags); finishFlags.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); }); }
  finishFlags = new THREE.Group();
  const t = world.terrain, n = t.size, spots = [];
  for (const k of world.beachLand) {
    const x = ((k % n) / (n - 1) - 0.5) * t.worldSize, z = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize;
    if (spots.some((p) => (p.x - x) ** 2 + (p.z - z) ** 2 < 600 ** 2)) continue;
    spots.push({ x, z });
  }
  const geo = new THREE.CylinderGeometry(22, 22, 160, 8), m4 = new THREE.Matrix4();
  for (const [colour, parity] of [['#ffffff', 0], ['#e63946', 1]]) {
    const inst = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ color: colour }), spots.length * 2);
    let i = 0;
    for (const p of spots) {
      const g = surfaceAt(world, p.x, p.z) * VERT;
      for (let j = parity; j < 4; j += 2) inst.setMatrixAt(i++, m4.makeTranslation(p.x, g + 80 + j * 160, p.z));
    }
    inst.count = i;
    finishFlags.add(inst);
  }
  scene.add(finishFlags);
  finishDisc.scale.setScalar(isSummit(world) ? 0.001 : TUNE.beachRadius * 1.1); // the summit's finish is the whole sea
  finishDisc.position.set(world.beachAt.x, 60, world.beachAt.z);
}

// Storm clouds follow their storms across the island (height easing over the hills).
const stormClouds = new Map();
function followStorm() {
  for (const s of world.storms) {
    let c = stormClouds.get(s.id);
    if (!c) {
      c = new THREE.Group();
      const cloud = new THREE.Mesh(new THREE.CylinderGeometry(1, 1.1, 0.18, 32), new THREE.MeshLambertMaterial({ color: '#3d4652', transparent: true, opacity: 0.85 }));
      const rain = new THREE.Mesh(new THREE.CylinderGeometry(0.92, 0.92, 1, 32, 1, true), new THREE.MeshBasicMaterial({ color: '#9fc6e8', transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false }));
      rain.position.y = -0.5;
      c.add(cloud, rain);
      c.scale.set(s.radius, 2600, s.radius);
      c.position.set(s.x, surfaceAt(world, s.x, s.z) * VERT + 2600, s.z);
      scene.add(c);
      stormClouds.set(s.id, c);
    }
    c.scale.x = c.scale.z = s.radius; // shrinks as it rains out
    const ground = surfaceAt(world, s.x, s.z) * VERT, y = c.position.y;
    c.position.set(s.x, y + (ground + 2600 - y) * 0.03, s.z);
  }
  for (const [id, c] of stormClouds) {
    if (world.storms.some((s) => s.id === id)) continue;
    scene.remove(c);
    c.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
    stormClouds.delete(id);
  }
}

// Lake overflow: one water strip per spill channel, shown while it runs.
const spillRibbons = new Map();
// Lake cascades: each wave from a broken lake drawn as a white surge of foam racing down its spill path.
const waveMeshes = [];
function updateWaves() {
  const ws = world?.waves ?? [];
  while (waveMeshes.length < ws.length) {
    const m = makeSurge(false); // the river heads' own foaming water (a flat white disc read as snow on the ground)
    scene.add(m); waveMeshes.push(m);
  }
  waveMeshes.forEach((m, i) => {
    const w = ws[i];
    m.visible = !!w && w.x !== undefined && !mapView;
    if (!m.visible) return;
    const r = TUNE.waveReach * 0.35 * Math.min(1, 0.4 + w.water / 2e6);
    m.scale.set(r, 14 * VERT, r);
    m.position.set(w.x, surfaceAt(world, w.x, w.z) * VERT, w.z);
  });
}

function updateSpills(time) {
  const t = world.terrain, n = t.size;
  for (const [lake, sp] of world.spills) {
    let sr = spillRibbons.get(lake);
    if (!sr) {
      const path = sp.path.map((k) => {
        const x = ((k % n) / (n - 1) - 0.5) * t.worldSize, z = (Math.floor(k / n) / (n - 1) - 0.5) * t.worldSize;
        return { x, z, w: TUNE.spillWidth, water: surfaceAt(world, x, z) + 0.6, tick: 0 };
      });
      if (path.length < 2) continue;
      sr = { ribbon: new Ribbon('#7fd3e0'), river: { path, out: null, idx: -1 } };
      scene.add(sr.ribbon.mesh);
      spillRibbons.set(lake, sr);
    }
    sr.ribbon.mesh.visible = sp.on;
    if (sp.on) { const last = sr.river.path[sr.river.path.length - 1]; sr.ribbon.update(world, sr.river, last.x, last.z, time); }
  }
}

// Online: frames from the server, consumed in order; ids give each char's river.
let net, ids = [], frames = [], nextFrame = 0, endTable = null;

// rolled: a world already built for this seed (solo rolls it), else built here.
function beginRace(seed, raceIds, me, rolled) {
  overflowSaid = null;
  clearSlideFx();
  if (freeCam) { freeCam = null; document.body.classList.remove('freecam'); input.freeze(false); }
  recordBanked = false; recordNotes = [];
  for (const e of entries) {
    scene.remove(e.ribbon.mesh, e.head, e.streak, e.surge, e.spray, e.line, e.shadow, e.stem);
    e.shadow.material.dispose(); e.stem.material.dispose();
    if (e.pond) { scene.remove(e.pond); e.pond.geometry.dispose(); e.pond.material.dispose(); }
    e.line.geometry.dispose(); e.line.material.dispose();
    e.ribbon.geo.dispose(); e.head.material.dispose(); e.streak.material.dispose();
    e.surge.material.dispose(); e.spray.geometry.dispose(); e.spray.material.dispose();
  }
  for (const sr of spillRibbons.values()) { scene.remove(sr.ribbon.mesh); sr.ribbon.geo.dispose(); }

  spillRibbons.clear();
  useIsland(seed, rolled?.terrain);
  world = rolled?.terrain === terrain ? rolled : createWorld(terrain);
  for (const id of raceIds) addRiver(world, id, undefined, { drop: !params.has('nodrop') && !trainingCourse }); // Training maps start on the line (owner) // sorted ids: reproducible spawns
  river = world.rivers.find((r) => r.id === me) ?? null;
  if (world.slide && river) world.slideFocus = river.id; // the Landslide comes down ahead of the player (solo races)
  focus = river ?? world.rivers[0];
  entries = world.rivers.map(makeEntry);
  acc = 0;
  endShown = false;
  endTable = null;
  raceOver = false;
  finalShown = false;
  pendingActions.length = 0; // presses from the menu don't carry into the race
  lakeShown.clear();
  showHint();
  startCoach();
  if (coach) hud.hint.hidden = true; // the coach teaches the same things, one at a time
  document.getElementById('hud').hidden = false;
  resetCarve(terrainMesh);
  detailStale = true;
  markBeach(terrainMesh, world.beachLand);
  placeFinishFlags();
  updateLakes(); // dry basins show as dry from the first frame
  for (const g of guides) if (!g.parent) scene.add(g);
  buildZoneDots();
  for (const m of [trees, rocks, lava, crags, arch]) if (m) {
    scene.remove(m);
    m.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); o.dispose?.(); });
  }
  trees = buildTrees(world, lite ? 0 : lowPower ? 6000 : 12000, terrainMesh.userData.lit);
  rocks = buildRocks(world, lite ? 0 : lowPower ? 1200 : 3500, terrainMesh.userData.lit);
  castTrees(terrainMesh, trees.userData.cells);
  scene.add(rocks);
  // Summit Rush: the mountain's rock (crags on the crests, scree and boulder fields, standing stones, an arch).
  crags = isSummit(world) ? buildCrags(world, lite ? 0 : lowPower ? 1500 : 5000, terrainMesh.userData.lit) : null;
  arch = isSummit(world) && !lite ? buildArch(world) : null;
  if (crags) scene.add(crags);
  if (arch) scene.add(arch);
  lava = buildLava(world);
  scene.add(trees, lava);
  if (river?.dropping) highlightZone(terrainMesh, startLine(world).set, true);
  hud.banner.hidden = true;
  hud.feed.textContent = '';
  fb?.raceStart({ seed, kind: tutorial ? 'tutorial' : 'race', course: world.terrain.course ?? 'ski', of: world.rivers.length });
  audio.track('race');
  finishShown = false;
  finishEl.classList.remove('on');
  // Opening shot: from low on the island, the rivers raining onto the summit.
  introUntil = river?.dropping && !params.has('nointro') ? performance.now() + (TUNE.dropCalm / TICK_HZ) * 1000 : 0;
  const y = surfaceAt(world, focus.x, focus.z) * VERT;
  camDir.set(focus.dx, focus.dz).normalize();
  camYaw = 0;
  camera.position.set(focus.x - focus.dx * 1500, y + 1400, focus.z - focus.dz * 1500);
  camTarget.set(focus.x, y, focus.z);
}

function newRun() {
  if (tutorial) return newTutorial();
  mode = 'solo';
  // A fresh island every race, unless ?seed pins one.
  const want = Number(params.get('seed')) || TRAINING[trainingCourse]?.seed || 1 + Math.floor(Math.random() * 1_000_000);
  const all = [PLAYER, ...Array.from({ length: botCount() }, (_, i) => `bot${String(i + 1).padStart(2, '0')}`)].sort();
  names = Object.fromEntries(all.filter((id) => id !== PLAYER).map((id, i) => [id, botName(i)]));
  // Reroll until the summit ring seats everyone (the ski map seats 15-18 at spawnGap: past 12, the drops spread the rest).
  const course = trainingCourse ?? (courseWanted === 'ski' ? undefined : courseWanted);
  // Every solo ski race has the Landslide (owner, 2026-11-16); multiplayer does not yet.
  const { seed, world: rolled } = rollIsland(want, Math.min(all.length, 12), 40, course, { slide: !course });
  beginRace(seed, all, PLAYER, rolled);
  bots = world.rivers.filter((r) => r !== river).map((r) => createBot(world, r));
  startPlanner();
}

// ?rival=look: one rival is steered by the look-ahead planner (tools/skill-gap.mjs's
// strong agent), thinking in a worker once a second from a copy of the world. Its bot
// still flies the drop and presses the skills; only the steering is the planner's.
let planner = null, raceNo = 0;
function startPlanner() {
  raceNo++;
  if (planner) planner.worker.terminate();
  planner = null;
  if (params.get('rival') !== 'look' || !bots.length) return;
  const worker = new Worker(new URL('./lookWorker.js', import.meta.url), { type: 'module' });
  const p = planner = { river: bots[0].river, worker, busy: false, next: 0, steer: 0, until: 0, replies: 0 };
  names[p.river.id] = 'LOOKAHEAD';
  worker.onmessage = (e) => {
    p.busy = false;
    if (e.data.race !== raceNo || planner !== p) return;
    p.steer = e.data.steer; p.until = world.tick + TICK_HZ; p.replies++;
  };
  worker.onerror = () => { if (planner === p) planner = null; }; // no worker here: it stays an ordinary bot
  dbg.planner = p;
}

function planRival(inputs) {
  const p = planner, r = p.river;
  if (!isRacing(r) || r.dropping) return;
  if (!p.busy && world.tick >= p.next) {
    p.busy = true; p.next = world.tick + TICK_HZ;
    try { p.worker.postMessage({ world, id: r.id, race: raceNo }); } catch { planner = null; return; }
  }
  const b = inputs.get(r.id), s = world.tick < p.until ? p.steer : 0;
  inputs.set(r.id, b && typeof b === 'object' ? { ...b, s } : s);
}

let everOpen = false;
function goOnline(name) {
  mode = 'online';
  input.onChange = (st) => { if (river && isRacing(river)) { const p = dropPitch(); net?.steer(st, performance.now(), true, p.f, p.g); } };
  input.onSkill = () => { if (river && isRacing(river) && !river.dropping) net?.skill(input.sample()); };
  input.onSurge = () => { if (river && isRacing(river) && !river.dropping) net?.surge(input.sample()); };
  if (!terrain) { useIsland(1); camera.position.set(W * 0.45, W * 0.6, W * 0.7); camera.lookAt(0, 0, 0); }
  status('Connecting…');
  net = connect({
    name,
    onStatus: (s) => {
      if (s === 'open') everOpen = true;
      if (s === 'lost') status(everOpen ? 'Connection lost — rejoining…' : 'No game server here — run it with npm run server · retrying…');
    },
    onMessage: (m) => {
      if (m.t === 'lobby') status(`Lobby · ${m.players} player${m.players === 1 ? '' : 's'} · race starts in ${m.startsIn}s`);
      else if (m.t === 'start') {
        status('');
        ids = m.ids;
        names = m.names;
        beginRace(m.seed, ids, m.you);
        bots = [];
        frames = m.log.slice();
        nextFrame = 0;
      } else if (m.t === 'f') {
        // frames[k] is tick k's frame; nextFrame is the next one to apply.
        if (world && m.k === frames.length) frames.push(m.i);
      } else if (m.t === 'end') {
        endTable = m.standings;
      }
    },
  });
}

function status(text) {
  hud.status.textContent = text;
  hud.status.hidden = !text;
}

// The direction a river has been going: from a point `back` metres behind the head, measured
// ALONG its path, to the head. (A straight-line search found a point from before the turn in a
// hairpin, so a new shot could open facing the wrong way.) Falls back to its heading at the start.
function courseOf(r, hx, hz, back = 400) {
  const p = r.path;
  let run = 0, px = hx, pz = hz;
  for (let i = p.length - 1; i >= 0; i--) {
    run += Math.hypot(px - p[i].x, pz - p[i].z); px = p[i].x; pz = p[i].z;
    if (run < back) continue;
    const dx = hx - px, dz = hz - pz, d = Math.hypot(dx, dz);
    if (d > 1) return new THREE.Vector2(dx / d, dz / d);
    break;
  }
  return new THREE.Vector2(r.dx, r.dz);
}

// Where the watched river's head has been, one sample per sim tick ({ t, x, z, run }, run = metres
// travelled so far): the chase camera reads the water's actual MOTION from it. The head's heading
// won't do: water never climbs, so a river steered uphill faces one way and flows another (60-100
// degrees apart after a turn, measured), and a view behind the heading looks away from where you go.
const camTrail = [];
function trackHead(r, tick, reset) {
  let last = camTrail[camTrail.length - 1];
  if (reset || (last && tick < last.t)) { camTrail.length = 0; last = undefined; }
  if (last && tick === last.t) return;
  camTrail.push({ t: tick, x: r.x, z: r.z, run: last ? last.run + Math.hypot(r.x - last.x, r.z - last.z) : 0 });
  while (camTrail[0].t < tick - 3 * TICK_HZ) camTrail.shift();
}
// The way the head moved over the last `ticks` ticks, or null when that says nothing: under half
// a second of trail (a new shot), or water going nowhere (it ended up under 60% as far as it
// travelled, or within 20 m: churning in a hollow, turning round). Null holds the view still.
function motionOver(ticks) {
  const n = camTrail.length, last = camTrail[n - 1];
  if (!last) return null;
  let i = n - 1;
  while (i > 0 && last.t - camTrail[i].t < ticks) i--;
  const q = camTrail[i], dx = last.x - q.x, dz = last.z - q.z, net = Math.hypot(dx, dz);
  if (last.t - q.t < TICK_HZ / 2 || net < 20 || net < 0.6 * (last.run - q.run)) return null;
  return new THREE.Vector2(dx / net, dz / net);
}

const camTarget = new THREE.Vector3();
const camLook = new THREE.Vector3();
const camDir = new THREE.Vector2(0, -1);
// Right stick: a look offset around the head, eased back behind it once released.
let camYaw = 0, lookIdle = 0;
// The opening shot runs until this time (ms). It can't be skipped (owner, 2026-11-11): the sim
// takes no steering until it ends (TUNE.dropCalm), so a skip only showed a drop you couldn't fly.
let introUntil = 0;
let lastCamMode = ''; // the camera's current view; a change is a cut
let camRise = 0; // 0..1: how far the right stick has raised the view
let camTilt = 0; // -1..1: falling, how far the left stick has tilted the view up (+) or down (-)
// 1: cuts deeper than you (touching it drains you), -1: shallower (you drain
// it), 0: too close to call (a display band only: the sim's crossings have no deadband since 2026-11-30).
function threatOf(r) {
  const lead = Math.abs(r.depth - river.depth) / Math.max(Math.min(r.depth, river.depth), 0.5);
  if (lead <= TUNE.siphonDeadband) return 0;
  return r.depth > river.depth ? 1 : -1;
}

// Name tags over the nearest rivals, so you know who is who and who is bigger.
const tagBox = document.getElementById('tags');
const tagPool = [];
const tmpV = new THREE.Vector3();
function placeTags() {
  const near = entries
    .filter((e) => e.screen && e.r !== river)
    .map((e) => ({ e, d: Math.hypot(e.r.x - focus.x, e.r.z - focus.z) }))
    .filter((o) => o.d < (o.e.r.dropping ? 20000 : 5000) && !mapView)
    .sort((a, b) => a.d - b.d)
    .slice(0, river?.dropping ? 14 : 8);
  while (tagPool.length < near.length) {
    const el = document.createElement('div');
    tagBox.append(el);
    tagPool.push(el);
  }
  tagPool.forEach((el, i) => {
    const o = near[i];
    if (!o) { el.hidden = true; return; }
    tmpV.set(...o.e.screen).project(camera);
    if (tmpV.z > 1 || Math.abs(tmpV.x) > 1 || Math.abs(tmpV.y) > 1) { el.hidden = true; return; } // off screen: no tag
    el.hidden = false;
    const t = river ? threatOf(o.e.r) : 0;
    el.className = o.e.r.dropping ? 'drop' : t > 0 ? 'threat' : t < 0 ? 'prey' : '';
    el.textContent = o.e.r.dropping ? nameOf(o.e.r) : `${nameOf(o.e.r)} ${t > 0 ? '▲' : t < 0 ? '▼' : river ? '=' : ''}`;
    placeTag(el, tmpV.x, tmpV.y);
  });
}

// Rain-cloud markers: every untaken slope cloud within 5 km, with its water and
// distance, pinned to the screen edge when it's off screen (Brain: seen at 2 km
// a cloud gave about 6 s to steer for; at 5 km it becomes a detour you can weigh).
const cloudTagPool = [];
function placeCloudTags() {
  const me = river;
  const near = mapView || !me || !isRacing(me) ? [] : skyClouds(world) // none once your race is over
    .filter((c) => (me.dropping ? !c.low && c.water > 0 && c.alt < me.alt + TUNE.cloudDepth : c.low && c.taken < 0))
    .map((c) => ({ c, d: Math.hypot(c.x - me.x, c.z - me.z) }))
    .filter((o) => o.d < 5000)
    .sort((a, b) => a.d - b.d)
    .slice(0, 3);
  while (cloudTagPool.length < near.length) {
    const el = document.createElement('div');
    tagBox.append(el);
    cloudTagPool.push(el);
  }
  cloudTagPool.forEach((el, i) => {
    const o = near[i];
    if (!o) { el.hidden = true; return; }
    tmpV.set(o.c.x, (o.c.low ? surfaceAt(world, o.c.x, o.c.z) * VERT : skyY()) + o.c.alt, o.c.z).project(camera);
    // Behind the camera, or off screen: pin it to the nearest edge, pointing out.
    let x = tmpV.x, y = tmpV.y, edge = '';
    if (tmpV.z > 1) { x = -x; y = -y; }
    if (tmpV.z > 1 || Math.abs(x) > 0.92 || Math.abs(y) > 0.85) {
      const k = Math.max(Math.abs(x) / 0.92, Math.abs(y) / 0.85);
      x /= k; y /= k;
      edge = Math.abs(x) >= 0.91 ? (x > 0 ? ' ▶' : ' ◀') : y > 0 ? ' ▲' : ' ▼';
    }
    el.hidden = false;
    // Falling, say how far below you it is: from above, height can't be seen.
    const dh = me.dropping ? me.alt - o.c.alt : 0, level = me.dropping && Math.abs(dh) <= TUNE.cloudDepth;
    el.className = level ? 'cloud level' : 'cloud';
    el.textContent = me.dropping
      ? `☁ +${Math.round(o.c.water / 1000)}k L · ${level ? 'your height: fly in!' : `${Math.abs(Math.round(dh / 100) * 100)} m ${dh > 0 ? 'below' : 'above'}`}${edge}`
      : `☁ +${Math.round(o.c.water / 1000)}k L · ${(o.d / 1000).toFixed(1)} km${edge}`;
    placeTag(el, x, y);
  });
}

// Put a tag above a screen point (x, y in -1..1), whole on screen: a tag is
// centred on its point, so near an edge half of it used to fall off.
// Tags placed this frame step up past any they would cover, so they never stack into a blur.
let tagFrame = -1;
// (The dive meter and the touch and pad buttons too: on a phone a cloud pinned to the bottom edge hid under the meter.)
// (and the altimeter's height label: a cloud tag sat on it.)
const HUD_BOXES = ['#stats', '#skill', '#surge', '#mute', '#feed', '#divemeter', '#padfly', '#t-left', '#t-right', '#t-float', '#t-dive', '#alti em'];
const tagRects = [];
function placeTag(el, x, y) {
  if (tagFrame !== dbg.frames) {
    tagFrame = dbg.frames; tagRects.length = 0;
    // The HUD's own boxes count as taken: on a phone, lake and cloud tags covered the stats and the skill buttons.
    for (const sel of HUD_BOXES) {
      const b = document.querySelector(sel);
      if (!b || b.hidden || !b.offsetParent) continue;
      const r = b.getBoundingClientRect();
      if (r.width && r.height) tagRects.push({ x: r.left + r.width / 2, y: r.bottom, w: r.width, h: r.height });
    }
  }
  const w = el.offsetWidth, h = el.offsetHeight, m = 8;
  const ml = document.body.classList.contains('falling') ? 56 : m; // falling: clear of the altimeter on the left
  const px = Math.min(innerWidth - m - w / 2, Math.max(ml + w / 2, ((x + 1) / 2) * innerWidth));
  let py = Math.min(innerHeight - m, Math.max(m + h, ((1 - y) / 2) * innerHeight));
  for (let i = 0; i < 8; i++) {
    const hit = tagRects.find((r) => Math.abs(r.x - px) < (r.w + w) / 2 + 2 && Math.abs(r.y - py) < (r.h + h) / 2 + 1);
    if (!hit) break;
    py = hit.y - (hit.h + h) / 2 - 2;
  }
  if (py < m + h) { el.hidden = true; return; } // no room left above: skip it this frame
  tagRects.push({ x: px, y: py, w, h });
  el.style.transform = `translate(${px}px, ${py}px) translate(-50%, -100%)`;
}

// The preview's channel markers (see showFlow): ▲ red, their channel is deeper (it drains you);
// ▼ green, shallower (you drain it); = grey, too close to call. Symbols as well as colour.
let crossMarks = [];
const crossTagPool = [];
function placeCrossTags(on) {
  const marks = on ? crossMarks.slice(0, 4) : []; // one per rival channel ahead, at most four
  while (crossTagPool.length < marks.length) { const el = document.createElement('div'); tagBox.append(el); crossTagPool.push(el); }
  crossTagPool.forEach((el, i) => {
    const m = marks[i];
    if (!m) { el.hidden = true; return; }
    tmpV.set(m.x, surfaceAt(world, m.x, m.z) * VERT + 40, m.z).project(camera);
    if (tmpV.z > 1 || Math.abs(tmpV.x) > 1 || Math.abs(tmpV.y) > 1) { el.hidden = true; return; }
    const lead = (m.theirs - m.mine) / Math.max(m.mine, 0.5), rival = world.rivers[m.o];
    const t = lead > TUNE.siphonDeadband ? 1 : lead < -TUNE.siphonDeadband ? -1 : 0;
    el.hidden = false;
    el.className = t > 0 ? 'threat' : t < 0 ? 'prey' : '';
    el.textContent = `${t > 0 ? '▲ deeper' : t < 0 ? '▼ shallower' : '= even'}${m.n >= 12 ? ' · ride' : ''} · ${nameOf(rival)}`;
    placeTag(el, tmpV.x, tmpV.y);
  });
}

// Lake markers: the lakes ahead, seen through the trees, with how full each
// is and whether it already feeds you. (Bots read the same lakes.)
const lakeTagPool = [];
function placeLakeTags() {
  const t = world.terrain, n = t.size, me = river;
  const near = mapView || !me || me.dropping || !isRacing(me) ? [] : world.lakes
    .map((l) => ({ l, x: (l.gx / (n - 1) - 0.5) * t.worldSize, z: (l.gy / (n - 1) - 0.5) * t.worldSize }))
    .map((o) => ({ ...o, d: Math.hypot(o.x - me.x, o.z - me.z) }))
    // Ahead within about 50 degrees of your heading and 3.5 km, the nearest three: five labels across the whole
    // half-plane ahead crowded the view.
    .filter((o) => o.d < 3500 && o.d > 200 && (o.x - me.x) * me.dx + (o.z - me.z) * me.dz > o.d * 0.64)
    .sort((a, b) => a.d - b.d)
    .slice(0, 3);
  while (lakeTagPool.length < near.length) {
    const el = document.createElement('div');
    tagBox.append(el);
    lakeTagPool.push(el);
  }
  lakeTagPool.forEach((el, i) => {
    const o = near[i];
    if (!o) { el.hidden = true; return; }
    tmpV.set(o.x, surfaceAt(world, o.x, o.z) * VERT + 60, o.z).project(camera);
    if (tmpV.z > 1) { el.hidden = true; return; }
    const full = world.lakeVol[o.l.id] / world.lakeCap[o.l.id], mine = me.via.has(o.l.id);
    // What it's worth to you: the water standing above an outlet you'd cut
    // now (your depth below its surface), which drains out to you.
    const worth = Math.max(0, world.lakeVol[o.l.id] - lakeVolAt(world, o.l.id, lakeLevel(world, o.l.id) - me.depth));
    el.hidden = false;
    el.className = `lake${full < 0.5 ? ' dry' : ''}${mine ? ' mine' : ''}`;
    el.textContent = mine ? `your lake · feeding you · ${Math.round(full * 100)}%` : `lake ≈ +${fmtL(worth)} · ${(o.d / 1000).toFixed(1)} km`;
    placeTag(el, tmpV.x, tmpV.y);
  });
}

let overflowSaid = null; // lakes whose overflow was announced this race
const nameOf = (r) => (r === river ? 'You' : names[r.id] ?? r.id);
// The same line again does not stack: it moves to the top, counts up and stays its 5 s from now (four copies of
// one lake message filled the corner for whole races).
function feed(text) {
  let li = [...hud.feed.children].find((el) => el.dataset.text === text);
  if (li) { li.dataset.n = String(Number(li.dataset.n) + 1); clearTimeout(Number(li.dataset.timer)); }
  else { li = document.createElement('div'); li.dataset.text = text; li.dataset.n = '1'; }
  li.textContent = Number(li.dataset.n) > 1 ? `${text} ×${li.dataset.n}` : text;
  hud.feed.prepend(li);
  while (hud.feed.children.length > 3) hud.feed.lastChild.remove();
  li.dataset.timer = String(setTimeout(() => li.remove(), 5000));
}

// ---- The Tutorial's training course ----
// Its own fixed map (terrain.js TUTORIAL), three bots, and stations down the
// middle: reach each one's trigger and the race stops, the camera flies to it
// and a card explains what to do there; gold beacons lead the way.
const TUT_SIZE = { size: 400, worldSize: 40000 };
let tcourse = { next: 0, beacons: null };
const coursePoint = (t, v = 0) => {
  const T = world.terrain, half = T.worldSize / 2, u = (t * 2 * T.long - T.long + T.shift) * half;
  return { x: T.axis.x * u - T.axis.y * v, z: T.axis.y * u + T.axis.x * v };
};
const STATIONS = [
  { key: 'lake', at: COURSE.lake, trig: COURSE.lake - 0.07, title: 'Station 1 · The lake',
    html: () => 'Straight ahead is a <b>lake</b>. Flow into it: your water pours in and raises it until it spills over the far bank. Cut the outlet and <b>everything that drains through it feeds you</b>. Lakes are the biggest source of water.' },
  { key: 'unlock:surge', at: COURSE.surge, trig: COURSE.surge - 0.04, unlock: 'surge', title: 'Station 2 · Surge',
    html: () => `On the flat, water slows down. <b>SURGE</b> (${key('RB', 'Q', 'the SURGE button')}) builds up for a moment (longer the bigger you are), then gives a 2 s burst of speed on top of what you have. It costs a little water. Out on the real course it unlocks once you hold ${(TUNE.surgeUnlock / 1e6).toFixed(1)}M L; here it's yours now. <b>Use it now.</b>` },
  { key: 'unlock:gouge', at: COURSE.ridge, trig: COURSE.ridge - 0.05, unlock: 'gouge', title: 'Station 3 · Gouge',
    html: () => `A <b>rock ridge</b> blocks the run. Its only gap is far off by the left wall. <b>GOUGE</b> (${key('A', 'Space', 'the GOUGE button')}) lets you climb over rises for 3 s. Press it <b>as you reach the ridge</b>. Using either skill puts <b>both</b> on cooldown, so time it. (Real course: it unlocks at ${(TUNE.gougeUnlock / 1e6).toFixed(1)}M L.)` },
  { key: 'storm', at: COURSE.storm, trig: COURSE.storm - 0.06, storm: true, title: 'Station 4 · A storm',
    html: () => 'Storms build from water that evaporates off the rivers. Under one, rain pours into <b>your head and your channel</b>. It shrinks as it rains out and drifts as it goes. <b>Steer under it.</b>' },
  { key: 'finish-run', at: 0.97, trig: 0.88, title: 'Last stretch',
    html: () => 'The <b>gold beach</b> is the finish: the only one. Get there first. Other rivers can cut your channel and steal your water, and you can steal theirs, so keep your channel deeper.' },
];
function newTutorial() {
  mode = 'solo';
  const all = [PLAYER, 'bot01', 'bot02', 'bot03'].sort();
  names = Object.fromEntries(all.filter((id) => id !== PLAYER).map((id, i) => [id, botName(i)]));
  const t = terrain?.seed === COURSE.seed ? terrain : generateIsland(COURSE.seed, { course: 'tutorial', ...TUT_SIZE });
  const tw = createWorld(t, { lava: false }); // no lava on the training course
  tw.dropScale = 0.5; // and a 40 s descent: the drop lessons take about 20 s (Brain flood#E126: no dead air)
  beginRace(COURSE.seed, all, PLAYER, tw);
  bots = world.rivers.filter((r) => r !== river).map((r) => createBot(world, r));
  tcourse = { next: 0, beacons: new THREE.Group() };
  for (const s of STATIONS) {
    const p = coursePoint(s.at), g = surfaceAt(world, p.x, p.z) * VERT;
    const b = new THREE.Mesh(new THREE.CylinderGeometry(70, 70, 2400, 16, 1, true),
      new THREE.MeshBasicMaterial({ color: '#ffcf3a', transparent: true, opacity: 0.35, depthWrite: false, side: THREE.DoubleSide }));
    b.position.set(p.x, g + 1200, p.z);
    tcourse.beacons.add(b);
  }
  scene.add(tcourse.beacons);
}
function clearCourse() {
  if (!tcourse.beacons) return;
  scene.remove(tcourse.beacons);
  tcourse.beacons.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
  tcourse.beacons = null;
}
// Each frame: reach a station's trigger and its lesson plays.
function watchCourse() {
  if (!tcourse.beacons) return;
  if (!tutorial || world.terrain.course !== 'tutorial') { clearCourse(); return; }
  if (!river || river.dropping) return;
  if (river.finished || river.out) { tutorial = false; return; } // "Race again" after it is a normal race
  const t = slopeT(world, river.x, river.z);
  // A beacon stands until you pass its station; the next one pulses.
  const nextUp = STATIONS.findIndex((s) => s.at > t - 0.01);
  tcourse.beacons.children.forEach((b, i) => {
    b.visible = STATIONS[i].at > t - 0.01;
    b.material.opacity = i === nextUp ? 0.4 + 0.2 * Math.sin(performance.now() / 300) : 0.18;
  });
  const s = STATIONS[tcourse.next];
  if (!s || t < s.trig) return;
  tcourse.next++;
  if (coach) coach.stage = tcourse.next;
  if (s.unlock) { river[`${s.unlock}On`] = true; river.gougeAt = river.surgeAt = world.tick; }
  const p = coursePoint(s.at);
  if (s.storm) {
    // A storm over the station, drifting slowly across it (tutorial-made: not from the sky store).
    const water = TUNE.stormMaxWater, life = 20 * 70;
    world.storms.push({ id: world.tick * 4 + 3, x: p.x - 1500, z: p.z, vx: 30, vz: 10, until: world.tick + life, radius: TUNE.stormRadius, water, water0: water, drizzle: water / life });
  }
  taught.delete(s.key);
  teach(s.key, s.title, s.html(), p.x, p.z, s.storm ? 3.2 : 1); // a storm is seen from above its cloud
}

// Gamepad actions that work outside a race too: menu focus and confirm,
// "Race again" on the results card, mute.
function menuActions() {
  const keep = [];
  for (const a of input.takeActions()) {
    const menuOpen = !hud.menu.hidden;
    const again = document.getElementById('again');
    if (!splash.hidden) { if (a === 'confirm') leaveSplash(); continue; }
    if (lesson && a === 'confirm') { endLesson(); continue; }
    if (a === 'mute') { audio.toggle(); showMute(); }
    else if (!pauseEl.hidden && (a === 'up' || a === 'down' || a === 'confirm')) {
      // Pause menu on a pad: up / down move between its controls, A presses (ticks a box, presses a button).
      const ctl = [...pauseEl.querySelectorAll('button:not([hidden]), input')];
      const i = ctl.indexOf(document.activeElement);
      if (a === 'confirm') { if (i >= 0) ctl[i].click(); else ctl[0]?.focus(); }
      else ctl[i < 0 ? 0 : (i + (a === 'down' ? 1 : ctl.length - 1)) % ctl.length]?.focus();
    }
    else if (menuOpen && (a === 'up' || a === 'down')) {
      const btns = [...hud.menu.querySelectorAll('button:not([hidden])')];
      const i = btns.indexOf(document.activeElement);
      btns[i < 0 ? 0 : (i + (a === 'down' ? 1 : btns.length - 1)) % btns.length].focus();
    } else if (a === 'confirm' && menuOpen) {
      const focused = hud.menu.contains(document.activeElement) && document.activeElement.tagName === 'BUTTON';
      (focused ? document.activeElement : document.getElementById('play-solo')).click();
    } else if (a === 'confirm' && again && !hud.banner.hidden) again.click();
    else if (a !== 'confirm' && a !== 'up' && a !== 'down') keep.push(a);
  }
  pendingActions.push(...keep);
}
const pendingActions = [];

// Phones: steer with ◀ ▶ under the left thumb; while falling, ▲ DASH / ▼ DIVE under the right.
// On a button an arrow reads as the way you go, so phones show ▼ for dive (owner, 2026-11-11);
// keys and pads keep the plane stick's push-forward-to-dive.
const touchUI = lowPower;
document.body.classList.toggle('touch', touchUI);
const tpad = document.getElementById('tpad'), tfly = document.getElementById('tfly');
const diveMeter = document.getElementById('divemeter');
const padFly = document.getElementById('padfly'), padDive = document.getElementById('pf-dive'), padDash = document.getElementById('pf-dash');
input.bind(document.getElementById('t-left'), 'left');
input.bind(document.getElementById('t-right'), 'right');
input.bindToggle(document.getElementById('t-dive'), 'fwd'); // a tap turns diving on or off: the thumb stays free for DASH
input.bind(document.getElementById('t-float'), 'back');
const calmNow = () => performance.now() < introUntil; // the opening shot: nobody steers yet

// Landscape only on phones (owner, 2026-11-11). Browsers can lock it only in fullscreen
// (Android); everywhere else a "turn your phone" card covers the game and a solo race waits.
const portrait = matchMedia('(orientation: portrait)');
const mustRotate = () => touchUI && portrait.matches;
function goLandscape() {
  if (!touchUI) return;
  const el = document.documentElement;
  const full = document.fullscreenElement ? Promise.resolve() : (el.requestFullscreen?.({ navigationUI: 'hide' }) ?? Promise.reject());
  full.then(() => screen.orientation?.lock?.('landscape')).catch(() => { /* iPhone: no fullscreen; the card asks instead */ });
}
const showRotate = () => document.body.classList.toggle('rotate', mustRotate());
portrait.addEventListener?.('change', showRotate);
showRotate();

// Pause: Esc / P / Start. Resume, restart (solo), volumes, preview and shake.
const pauseEl = document.getElementById('pause');
function setPaused(on) {
  paused = on && !!world;
  pauseEl.hidden = !paused;
  if (paused) {
    const v = audio.volumes;
    document.getElementById('vol-music').value = v.music;
    document.getElementById('vol-sfx').value = v.sfx;
    document.getElementById('opt-preview').checked = settings.preview;
    document.getElementById('opt-shake').checked = settings.shake;
    document.getElementById('restart').hidden = mode !== 'solo';
    document.getElementById('resume').focus();
  }
}
document.getElementById('resume').onclick = () => setPaused(false);
document.getElementById('restart').onclick = () => { setPaused(false); newRun(); };
document.getElementById('to-menu').onclick = () => location.reload();
if (fb) {
  const b = document.createElement('button');
  b.id = 'fb-pause'; b.textContent = 'Send feedback';
  b.onclick = () => { setPaused(false); fb.open(); };
  document.getElementById('to-menu').before(b);
}
document.getElementById('vol-music').oninput = (e) => audio.setVolumes({ music: Number(e.target.value) });
document.getElementById('vol-sfx').oninput = (e) => audio.setVolumes({ sfx: Number(e.target.value) });
document.getElementById('opt-preview').onchange = (e) => { settings.preview = e.target.checked; saveSettings(); };
document.getElementById('opt-shake').onchange = (e) => { settings.shake = e.target.checked; saveSettings(); };

function handleActions() {
  for (const a of pendingActions.splice(0)) {
    if (a === 'pause') { if (!freeCam) setPaused(!paused); continue; }
    if (a === 'select') { if (trainingCourse && mode === 'solo' && river && !paused && !lesson) toggleFreeCam(); continue; }
    // (The map, Y / M, is off for now: the right stick's raised view does its job. frameMap stays for later.)
    if (a === 'map') continue;
    if ((a === 'restart' || a === 'tap') && mode === 'solo' && river && !isRacing(river)) {
      newRun();
      return true;
    }
  }
  return false;
}

// Falling, up and down mean the same on every input (owner, 2026-11-11): keys ↑ ↓, either
// stick or the D-pad up / down, a drag up / down. Up dives: full throttle, falling faster.
// Down dashes: a burst across the ground, then a recharge. Neither: cruise at full glide like the bots
// (players cruised at half and were passed and out-landed by every bot, owner 2026-11-09).
function dropPitch(aim = null) {
  if (!river?.dropping) return { f: 0, g: 0 };
  const p = Math.sign(aim ? aim.f : dbg.forceFwd ?? (input.forward() + input.glide()));
  return { f: p, g: 1 }; // always full glide: down no longer slows it (float is gone)
}

// This tick's input: steer, plus dive / dash while falling.
let touchTurn = 0;
function sampleSteer() {
  let steer = dbg.forceSteer ?? input.sample();
  // Falling, the drag stick flies the drop (see dragAim).
  const aim = river?.dropping && dbg.forceSteer === undefined ? dragAim() : null;
  if (aim) steer = aim.s;
  // Phones turn 20% slower (owner, 2026-11-11): every fifth tick of a held touch turn goes
  // straight. Steering stays an integer per tick, the sim's rule, so replays and online agree.
  if (steer && !aim && dbg.forceSteer === undefined && input.touchSteer()) { if (++touchTurn % 5 === 0) steer = 0; }
  else touchTurn = 0;
  const { f, g } = dropPitch(aim);
  input.takeDash(); // this tick has read the latched dash tap
  dbg.steers.push(steer);
  watchCoach(steer);
  if (dbg.steers.length > 200) dbg.steers.shift();
  const k = dbg.forceSkill ? 1 : input.takeSkill(), u = k ? 0 : input.takeSurge();
  // Falling, the Surge button (a bumper, Q) is the dash: the sim's dash input is down (f < 0).
  if (u && river?.dropping) return { s: steer, f: -1, g, k: 0, u: 0 };
  return f || g || k || u ? { s: steer, f, g, k, u } : steer;
}

// Draw the drag stick while it aims the drop.
const stickEl = document.getElementById('stick'), knobEl = stickEl.firstElementChild;
function showStick() {
  const d = river?.dropping && !mapView ? input.drag() : null;
  stickEl.classList.toggle('on', !!d);
  if (!d) return;
  const len = Math.hypot(d.dx, d.dy), k = Math.min(1, 56 / (len || 1));
  stickEl.style.transform = `translate(${d.x0}px, ${d.y0}px)`;
  knobEl.style.transform = `translate(${d.dx * k}px, ${d.dy * k}px)`;
  stickEl.classList.toggle('far', len > STICK_FAR);
}

// The drag stick on a phone: left / right turns, up dives, down dashes (see dropPitch),
// the same as the keys and the pad; let go and it cruises.
const STICK_MIN = 18, STICK_FAR = 70; // pixels
function dragAim() {
  const d = input.drag();
  if (!d) return null;
  if (Math.hypot(d.dx, d.dy) < STICK_MIN) return { s: 0, f: 0, g: 0 }; // finger down, barely moved: cruise
  const nx = Math.max(-1, Math.min(1, d.dx / STICK_FAR)), ny = Math.max(-1, Math.min(1, -d.dy / STICK_FAR)); // ny: up is +
  const s = Math.abs(nx) > 0.35 ? Math.sign(nx) : 0; // right turns right (+1), as the keys and the pad do
  const pitch = ny > 0.4 ? 1 : ny < -0.4 ? -1 : 0;
  return { s, f: pitch };
}

let pilot = null;
function soloTick() {
  if (handleActions() || raceOver || freeCam) return;
  // Bots decide from the same start-of-tick state, then everyone steps together.
  // ?pilot (screenshots and watching): a bot steers the player's river too.
  if (dbg.pilot && river && pilot?.river !== river) pilot = createBot(world, river);
  const inputs = new Map([[PLAYER, dbg.pilot && river ? botSteer(world, pilot) : sampleSteer()]]);
  for (const b of bots) inputs.set(b.river.id, dbg.botsOff ? 0 : botSteer(world, b));
  if (planner) planRival(inputs);
  advance(inputs);
  if (raceIsOver(world)) raceOver = true;
}

function onlineTick() {
  advance(decodeFrame(ids, frames[nextFrame++]));
  if (world.tick % FP_EVERY === 0) {
    const fp = riverFingerprint(world);
    dbg.prints.set(world.tick, fp);
    net.fingerprint(world.tick, fp);
  }
}

// Same rule as the server: everyone stops once nobody is racing, or 3 min
// after the first river reaches the sea.
function raceIsOver(w) {
  if (!w.rivers.some(isRacing)) return true;
  const first = Math.min(...w.rivers.filter((r) => r.finished).map((r) => r.finishTick));
  return Number.isFinite(first) && w.tick - first >= FINISH_WINDOW;
}

// Water won and lost to rivals since the last feedback update, by rival index.
const tug = { gain: new Map(), loss: new Map(), lastTick: -1, shownAt: 0 };

// Every half second: a pop for water you siphoned, a red edge and a warning
// while someone is siphoning you.
let steamed = 0;
// Only the net counts: with each rival, water won minus water lost, so you never
// see "gaining" and "draining" from the same contact at once.
let tugNet = 0;
function tugFeedback(now) {
  if (now - tug.shownAt >= 500) {
    tug.shownAt = now;
    const net = new Map();
    for (const [k, v] of tug.gain) net.set(k, (net.get(k) ?? 0) + v);
    for (const [k, v] of tug.loss) net.set(k, (net.get(k) ?? 0) - v);
    tugNet = 0;
    let best = null, worst = null;
    for (const [k, v] of net) {
      tugNet += v;
      if (!best || v > best[1]) best = [k, v];
      if (!worst || v < worst[1]) worst = [k, v];
    }
    if (tugNet < 0 && worst) hud.drainText.textContent = `${nameOf(world.rivers[worst[0]])} is cutting deeper — it's draining you`;
    if (steamed > 0) { showPop(`Lava! Boiling off ${fmtL(steamed)}`); steamed = 0; }
    else if (tugNet > 0 && best) showPop(`+${fmtL(tugNet)} from ${nameOf(world.rivers[best[0]])}`);
    tug.gain.clear();
    tug.loss.clear();
  }
  const draining = river && isRacing(river) && world.tick - tug.lastTick < 12 && tugNet < 0;
  hud.drain.classList.toggle('on', !!draining);
}

// Lake levels follow the water each holds; redrawn in small steps.
const lakeShown = new Map();
// The free camera (Training, owner 2026-11-14): Select pauses the race and frees the view. Left stick moves over
// the ground, right stick turns and tilts, the triggers lower and raise; nothing on screen but the world. Select
// again flies back to the held view over 2 s and the race resumes. Keys: C toggles, arrows move, Q E raise and lower.
let freeCam = null;
dbg.slideFx = () => slideFx;
dbg.freeCam = () => freeCam; // dev (tools/event-shots.mjs): open, aim and close the free camera from a script
dbg.freeCamOn = () => { if (!freeCam && world) toggleFreeCam(); return !!freeCam; };
dbg.freeCamOff = () => { if (freeCam) { freeCam = null; document.body.classList.remove('freecam'); input.freeze(false); acc = 0; } };
dbg.freeCamAim = (x, z, dist, yaw, pitch) => Object.assign(freeCam, { dist, yaw, pitch }) && freeCam.target.set(x, surfaceAt(world, x, z) * VERT, z);
dbg.waveAt = () => { const f = slideFx, s = world?.slide; if (!f || !s) return null; const near = f.below.filter((k) => Math.abs(world.toBeach[k] - s.front) < 150).map(f.at);
  if (!near.length) return null; near.sort((a, b) => a.x - b.x); return near[near.length >> 1]; };
dbg.camState = () => ({ lesson: !!lesson, paused, mode, training: trainingCourse, pending: pendingActions.length });
const camKeys = new Set();
addEventListener('keydown', (e) => { if (freeCam) camKeys.add(e.code); });
addEventListener('keyup', (e) => camKeys.delete(e.code));
function toggleFreeCam() {
  if (!freeCam) {
    const look = camLook.clone(), off = camera.position.clone().sub(look), dist = off.length();
    freeCam = { phase: 'free', home: { pos: camera.position.clone(), look }, target: look.clone(), dist: Math.max(600, dist),
      yaw: Math.atan2(off.x, off.z), pitch: Math.asin(Math.min(1, Math.max(0.1, off.y / Math.max(1, dist)))) };
    document.body.classList.add('freecam');
    input.freeze(true);
  } else if (freeCam.phase === 'free') {
    freeCam.phase = 'back'; freeCam.from = { pos: camera.position.clone(), look: camLook.clone() }; freeCam.at = performance.now();
  }
}
function updateFreeCam(dt, now) {
  const f = freeCam;
  if (f.phase === 'back') {
    const u = Math.min(1, (now - f.at) / 2000), k = u * u * (3 - 2 * u);
    camera.position.lerpVectors(f.from.pos, f.home.pos, k);
    camera.lookAt(camLook.lerpVectors(f.from.look, f.home.look, k));
    if (u >= 1) { freeCam = null; document.body.classList.remove('freecam'); input.freeze(false); acc = 0; }
    return;
  }
  let mx = 0, my = 0, rx = 0, ry = 0, zoom = 0;
  const dz = (v) => (Math.abs(v) < 0.15 ? 0 : (v - Math.sign(v) * 0.15) / 0.85);
  for (const gp of navigator.getGamepads?.() ?? []) {
    if (!gp) continue;
    mx += dz(gp.axes[0] ?? 0); my += dz(gp.axes[1] ?? 0); rx += dz(gp.axes[2] ?? 0); ry += dz(gp.axes[3] ?? 0);
    zoom += (gp.buttons[7]?.value ?? 0) - (gp.buttons[6]?.value ?? 0); // RT raises, LT lowers
  }
  const key = (c) => (camKeys.has(c) ? 1 : 0);
  mx += key('ArrowRight') + key('KeyD') - key('ArrowLeft') - key('KeyA');
  my += key('ArrowDown') + key('KeyS') - key('ArrowUp') - key('KeyW');
  zoom += key('KeyE') - key('KeyQ');
  rx += key('KeyL') - key('KeyJ'); ry += key('KeyK') - key('KeyI');
  f.yaw -= rx * 1.8 * dt;
  f.pitch = Math.min(1.45, Math.max(0.05, f.pitch + ry * 1.1 * dt));
  f.dist = Math.min(W * 1.2, Math.max(250, f.dist * Math.exp(zoom * 1.3 * dt)));
  const speed = Math.max(600, f.dist * 1.1), fx = -Math.sin(f.yaw), fz = -Math.cos(f.yaw); // forward: the way the camera looks
  f.target.x = Math.min(W / 2, Math.max(-W / 2, f.target.x + (fx * -my + -fz * mx) * speed * dt));
  f.target.z = Math.min(W / 2, Math.max(-W / 2, f.target.z + (fz * -my + fx * mx) * speed * dt));
  f.target.y += (surfaceAt(world, f.target.x, f.target.z) * VERT - f.target.y) * Math.min(1, dt * 6);
  const cp = Math.cos(f.pitch);
  camera.position.set(f.target.x + Math.sin(f.yaw) * cp * f.dist, f.target.y + Math.sin(f.pitch) * f.dist, f.target.z + Math.cos(f.yaw) * cp * f.dist);
  camera.position.y = Math.max(camera.position.y, surfaceAt(world, camera.position.x, camera.position.z) * VERT + 60);
  camera.lookAt(camLook.copy(f.target));
}

// The Landslide as it happens (look only): boulders tumbling off the valley side onto the dam line with dust
// rising over it, and once it bursts, a band of white water across the valley at the wave's front.
let slideFx = null;
const roundDot = (() => { const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d'), gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.5, 'rgba(255,255,255,0.6)'); gr.addColorStop(1, 'rgba(255,255,255,0)'); g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c); })();
// Line segments (x,y,z pairs) as flat ribbons lying on the ground, wide enough to read from across a valley
// (WebGL draws lines one pixel wide).
function ribbon(seg, w) {
  const v = [];
  for (let i = 0; i < seg.length; i += 6) {
    const [ax, , az, bx, , bz] = seg.slice(i, i + 6), l = Math.hypot(bx - ax, bz - az) || 1, nx = -(bz - az) / l * w / 2, nz = (bx - ax) / l * w / 2;
    const P = (x, z) => [x, surfaceAt(world, x, z) * VERT + 60, z], a0 = P(ax - nx, az - nz), a1 = P(ax + nx, az + nz), b1 = P(bx + nx, bz + nz), b0 = P(bx - nx, bz - nz);
    v.push(...a0, ...a1, ...b1, ...a0, ...b1, ...b0); // each corner on the ground, so it lies along a steep face too
    // (lifted 60 m: the terrain mesh's triangles stand above the bilinear height on a steep face, and buried it)
  }
  return new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
}
function clearSlideFx() {
  if (!slideFx) return;
  for (const o of [slideFx.rocks, slideFx.dust, slideFx.wave, slideFx.cracks, slideFx.split, slideFx.slabs, slideFx.trickle, slideFx.fresh, slideFx.slump, slideFx.slumpDust, ...slideFx.rings.map((g) => g.m)]) if (o) { scene.remove(o); o.geometry.dispose(); o.material.dispose(); }
  slideFx = null;
}
// A share of the way up the slide's face, as metres out from the valley's middle: 0 at the toe, where the side starts
// to rise, 1 at the scar on top (owner, 2026-11-16: the rocks fall from the slopes, not the middle of the valley).
const faceUp = (s, u) => (s.toeAt ?? 0) + u * (s.scarAt - (s.toeAt ?? 0));
// Built once a race has a slide: the cracks that mark the slope, the blocks (drawn where the sim has them), their
// dust, and the wave's white water.
function makeSlideFx() {
  const s = world.slide, t = world.terrain, n = t.size;
  // The cracked slope, marked along its whole 2.5 km (bs flood-120: readable by colour, light and motion): dark
  // cracks running along it, pale broken slabs on its face, and a glowing split at its foot that brightens as the
  // hill soaks up the basins' water.
  const r = (() => { let v = s.seedR | 1; return () => ((v = Math.imul(v ^ (v >>> 15), 0x2c1b3c6d) ^ (v + 0x6d2b79f5)) >>> 0) / 4294967296; })();
  const L = SLIDE.slopeLong, onSlope = (up, along) => ({ x: s.x + s.across.x * up + s.axis.x * along, z: s.z + s.across.z * up + s.axis.z * along });
  const seg = [], glow = [];
  for (let c = 0; c < 14; c++) {
    const up = faceUp(s, 0.3 + 0.65 * (c / 13));
    let p = onSlope(up, -L * 0.8 + r() * 200);
    for (let j = 0; j < Math.round(L / 120); j++) {
      const q = onSlope(up + (r() - 0.5) * 80, ((p.x - s.x) * s.axis.x + (p.z - s.z) * s.axis.z) + 90 + r() * 60);
      seg.push(p.x, surfaceAt(world, p.x, p.z) * VERT + 6, p.z, q.x, surfaceAt(world, q.x, q.z) * VERT + 6, q.z);
      p = q;
    }
  }
  const toeUp = faceUp(s, 0.25);
  for (let along = -L * 0.8; along < L * 0.2; along += 70) {
    const p = onSlope(toeUp + Math.sin(along / 90) * 30, along), q = onSlope(toeUp + Math.sin((along + 70) / 90) * 30, along + 70);
    glow.push(p.x, surfaceAt(world, p.x, p.z) * VERT + 10, p.z, q.x, surfaceAt(world, q.x, q.z) * VERT + 10, q.z);
  }
  const cracks = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(seg, 3)),
    new THREE.LineBasicMaterial({ color: '#2a1d14', transparent: true, opacity: 0.9 }));
  const split = new THREE.Mesh(ribbon(glow, 90), new THREE.MeshBasicMaterial({ color: '#ff8a2a', transparent: true, opacity: 0.4, depthWrite: false, side: THREE.DoubleSide, fog: false }));
  split.renderOrder = 3;
  const SL = 40, slabs = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial({ color: '#cfc6b6', flatShading: true }), SL);
  for (let i = 0; i < SL; i++) {
    const p = onSlope(faceUp(s, 0.4 + r() * 0.55), -L * 0.8 + r() * L), y = surfaceAt(world, p.x, p.z) * VERT;
    tmpM.compose(tmpP.set(p.x, y + 15, p.z), tmpQ.setFromEuler(tmpE.set(r() * 0.6, r() * 6, r() * 0.6)), tmpS.set(160 + r() * 200, 40 + r() * 50, 90 + r() * 120));
    slabs.setMatrixAt(i, tmpM);
  }
  // Stones trickling down the face, more as the hill soaks: a stream once it cracks.
  const TN = 36, trickle = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 0), new THREE.MeshLambertMaterial({ color: '#6d6358', flatShading: true }), TN);
  trickle.frustumCulled = false;
  const drips = Array.from({ length: TN }, (_, i) => ({ along: -L * 0.8 + r() * L, phase: r(), size: 8 + r() * 14 }));
  // The basins: a ring on each rim, pulsing until a river reaches it.
  const rings = s.basins.map((b) => {
    let cells = 0; for (let k = 0; k < n * n; k++) if (world.lakeOf[k] === b.id) cells++;
    const rad = Math.sqrt(cells / Math.PI) * t.cell + 60;
    const m = new THREE.Mesh(new THREE.RingGeometry(rad, rad + 45, 48).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: '#ff9a3a', transparent: true, opacity: 0.6, depthWrite: false, side: THREE.DoubleSide }));
    m.position.set(b.x, world.lakeBrim[b.id] * VERT + 12, b.z); m.renderOrder = 3;
    scene.add(m);
    return { m, b };
  });
  // Each lake reached gives the slope a moment (owner, 2026-11-16): a stretch of the face slumps (a burst of stones
  // and dust down it), a new crack opens across it glowing, and the split at its foot steps brighter, so by the
  // last basin the slope looks ready to go. One stretch per basin, spread along the slope.
  const NB = Math.max(1, s.basins.length), stretches = Array.from({ length: NB }, (_, i) => -L * 0.8 + L * (i + 0.2 + r() * 0.6) / NB);
  const fseg = [], FS = 9; // segments per new crack
  for (const a0 of stretches) {
    let p = onSlope(faceUp(s, 0.92), a0);
    for (let j = 0; j < FS; j++) {
      const up = faceUp(s, 0.92 - 0.6 * (j + 1) / FS), q = onSlope(up, a0 + (r() - 0.5) * 140 + (j - FS / 2) * 12);
      fseg.push(p.x, surfaceAt(world, p.x, p.z) * VERT + 8, p.z, q.x, surfaceAt(world, q.x, q.z) * VERT + 8, q.z);
      p = q;
    }
  }
  const fresh = new THREE.Mesh(ribbon(fseg, 70), new THREE.MeshBasicMaterial({ color: '#ffb347', transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide, fog: false }));
  fresh.geometry.setDrawRange(0, 0); fresh.frustumCulled = false; fresh.renderOrder = 3;
  const SN = 48, slump = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 0), new THREE.MeshLambertMaterial({ color: '#6d6358', flatShading: true }), SN);
  slump.frustumCulled = false; slump.count = 0;
  const slumpDust = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(SN * 3), 3)),
    new THREE.PointsMaterial({ color: '#b39b80', size: 700, map: roundDot, transparent: true, opacity: 0, depthWrite: false }));
  slumpDust.frustumCulled = false;
  const slumpRocks = Array.from({ length: SN }, () => ({ along: (r() - 0.5) * 700, up: 0.85 + r() * 0.15, delay: r() * 0.5, speed: 0.55 + r() * 0.5, size: 30 + r() * 50, drift: (r() - 0.5) * 120 }));
  scene.add(split, slabs, trickle, fresh, slump, slumpDust);
  if (s.basins.length && !s.placed) feed(`Ringed lakes: the river that reaches the ${['', 'first', 'second', 'third', 'fourth'][Math.min(SLIDE.need, Math.ceil(s.basins.length * 2 / 3))] ?? 'last'} brings a landslide down ahead of you, and rides its flood`);
  const rocks = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 0), new THREE.MeshLambertMaterial({ color: '#5e554c', flatShading: true }), SLIDE.blocks);
  rocks.frustumCulled = false; rocks.count = 0;
  const D = SLIDE.blocks * 3, dust = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(D * 3), 3)),
    new THREE.PointsMaterial({ color: '#a8927a', size: 380, map: roundDot, transparent: true, opacity: 0.7, depthWrite: false }));
  dust.frustumCulled = false;
  const below = [];
  for (let k = 0; k < n * n; k++) { const tb = world.toBeach[k]; if (t.mask[k] && tb < s.reach && tb > s.reach - SLIDE.waveSpeed * SLIDE.waveTicks * DT - 500) below.push(k); }
  below.sort((a, b) => world.toBeach[a] - world.toBeach[b]);
  const WN = 4000, wave = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(WN * 3), 3)),
    new THREE.PointsMaterial({ color: '#f2fbff', size: 170, map: roundDot, transparent: true, opacity: 0.95, depthWrite: false }));
  wave.frustumCulled = false;
  scene.add(cracks, rocks, dust, wave);
  const at = (k) => ({ x: ((k % n) / (n - 1) - 0.5) * W, z: (Math.floor(k / n) / (n - 1) - 0.5) * W });
  slideFx = { slide: s, placed: s.placed, cracks, rocks, dust, wave, below, at, spin: [], puff: [], split, slabs, trickle, drips, rings, onSlope, toeUp, fresh, FS, slump, slumpDust, slumpRocks, stretches, latched: s.filled ?? 0, latchAt: -1e9, slumpAlong: 0 };
}
const tmpM = new THREE.Matrix4(), tmpQ = new THREE.Quaternion(), tmpE = new THREE.Euler(), tmpP = new THREE.Vector3(), tmpS = new THREE.Vector3();
function tickSlideFx(now) {
  const s = world?.slide;
  if (!s) { if (slideFx) clearSlideFx(); return; }
  if (slideFx?.slide !== s || slideFx.placed !== s.placed) { const keep = slideFx?.slide === s ? { latched: slideFx.latched, latchAt: slideFx.latchAt } : null; clearSlideFx(); makeSlideFx(); if (keep) Object.assign(slideFx, keep); }
  const f = slideFx, show = !mapView;
  // The face is only known once the slope is set off, ahead of the leader: before that nothing marks a slope.
  const onFace = !!s.placed;
  // Cracks: there from the start; widening (darker, flickering) through the countdown; gone once it falls.
  const before = s.state === 'armed' || s.state === 'cracking', cracking = s.state === 'cracking', wet = cracking ? 1 : s.wet ?? 0;
  f.cracks.visible = show && before && onFace;
  f.cracks.material.opacity = cracking ? 0.6 + 0.4 * Math.sin(now / 60) : 0.5 + 0.4 * wet;
  f.split.visible = show && before && onFace;
  f.split.material.opacity = cracking ? 0.7 + 0.3 * Math.sin(now / 45) : 0.25 + 0.6 * wet + 0.1 * Math.sin(now / 300);
  f.slabs.visible = show && before && onFace;
  // A new lake reached: rumble, slump one stretch of the face, open its crack, flash the split.
  const filled = s.filled ?? 0;
  if (filled > f.latched) {
    f.slumpAlong = f.stretches[Math.min(f.stretches.length - 1, filled - 1)]; f.latched = filled; f.latchAt = now;
    const p = onFace ? f.onSlope(faceUp(s, 0.6), f.slumpAlong) : (river ?? { x: 0, z: 0 }), d = river && onFace ? Math.hypot(p.x - river.x, p.z - river.z) : 0;
    audio.slump(Math.max(0.35, 1 - d / 12000)); buzz(Math.max(0.3, 1 - d / 12000), 350);
    if (d < 6000) gougeShakeAt = now - 150;
  }
  const since = (now - f.latchAt) / 1000, flash = Math.max(0, 1 - since / 1.5);
  f.fresh.geometry.setDrawRange(0, f.latched * f.FS * 6); f.fresh.visible = show && before && onFace && f.latched > 0;
  f.fresh.material.opacity = cracking ? 0.7 + 0.3 * Math.sin(now / 50) : 0.55 + 0.45 * flash;
  f.fresh.material.color.setRGB(1, 0.55 + 0.4 * flash, 0.2 + 0.6 * flash);
  f.split.material.opacity = Math.min(1, f.split.material.opacity + 0.5 * flash);
  f.split.material.color.setRGB(1, 0.42 + 0.35 * wet + 0.2 * flash, 0.12 + 0.3 * wet * wet + 0.3 * flash); // orange to near white as it soaks
  // The slump: stones break off the top of the stretch and pour down the face for about 2.5 s, dust behind them.
  let sn = 0;
  const sd = f.slumpDust.geometry.attributes.position;
  if (show && onFace && since < 3.5) {
    f.slumpRocks.forEach((k, i) => {
      const u = Math.min(1, Math.max(0, (since - k.delay) * k.speed)), up = faceUp(s, k.up - 0.7 * u * u), p = f.onSlope(up, f.slumpAlong + k.along + k.drift * u);
      const y = surfaceAt(world, p.x, p.z) * VERT;
      if (since >= k.delay && u < 1) {
        tmpQ.setFromEuler(tmpE.set(u * 25 + i, u * 17, 0));
        f.slump.setMatrixAt(sn++, tmpM.compose(tmpP.set(p.x, y + k.size, p.z), tmpQ, tmpS.set(k.size, k.size * 0.8, k.size)));
      }
      sd.setXYZ(i, p.x, y + 60 + since * 90, p.z);
    });
    sd.needsUpdate = true;
  }
  f.slump.count = sn; f.slump.instanceMatrix.needsUpdate = true; f.slump.visible = sn > 0;
  f.slumpDust.material.opacity = since < 3.5 ? 0.75 * Math.min(1, since * 3) * Math.max(0, 1 - since / 3.5) : 0; f.slumpDust.visible = show && onFace && f.slumpDust.material.opacity > 0.01;
  // Rings: pulsing orange until a river reaches the lake; solid gold once it has counted.
  for (const g of f.rings) {
    g.m.visible = show && s.state === 'armed';
    if (g.b.filled) { g.m.material.color.set('#ffd23f'); g.m.material.opacity = 0.9; } else g.m.material.opacity = 0.35 + 0.3 * Math.sin(now / 250);
  }
  // Trickling stones: a few at first, more as it soaks, all of them and fast while it cracks.
  let tn = 0;
  if (before && onFace) {
    const live = cracking ? f.drips.length : Math.max(4, Math.round(f.drips.length * wet * 0.6)), speed = cracking ? 0.9 : 0.35;
    for (let i = 0; i < live; i++) {
      const d = f.drips[i], u = (now / 1000 * speed + d.phase) % 1, up = faceUp(s, 0.95 - 0.5 * u), p = f.onSlope(up, d.along);
      tmpQ.setFromEuler(tmpE.set(u * 20, u * 13, 0));
      f.trickle.setMatrixAt(tn++, tmpM.compose(tmpP.set(p.x, surfaceAt(world, p.x, p.z) * VERT + d.size, p.z), tmpQ, tmpS.set(d.size, d.size, d.size)));
    }
  }
  f.trickle.count = tn; f.trickle.instanceMatrix.needsUpdate = true; f.trickle.visible = show && tn > 0;
  // Blocks: where the sim has them, turning as they travel; gone where the breach washed them out.
  let m = 0;
  s.blocks.forEach((b, i) => {
    const sp = (f.spin[i] ??= { x: b.x, z: b.z, a: 0 });
    sp.a += Math.hypot(b.x - sp.x, b.z - sp.z) / Math.max(10, b.size); sp.x = b.x; sp.z = b.z;
    if (b.gone || (b.moving && world.tick - s.tick < b.at)) return;
    tmpQ.setFromEuler(tmpE.set(sp.a, sp.a * 0.7, i));
    tmpP.set(b.x, b.y * VERT + b.size * 0.6, b.z); tmpS.set(b.size, b.size * 0.8, b.size * 1.1);
    f.rocks.setMatrixAt(m++, tmpM.compose(tmpP, tmpQ, tmpS));
  });
  f.rocks.count = m; f.rocks.instanceMatrix.needsUpdate = true; f.rocks.visible = show && m > 0;
  // Dust: puffs behind each moving block, thinning once everything has stopped.
  const dp = f.dust.geometry.attributes.position;
  let movingN = 0;
  s.blocks.forEach((b, i) => {
    if (b.moving && world.tick - s.tick >= b.at) movingN++;
    for (let j = 0; j < 3; j++) {
      const q = (f.puff[i * 3 + j] ??= { x: b.x, z: b.z, y: b.y, age: 9 });
      q.age += 1 / 60;
      if (b.moving && world.tick - s.tick >= b.at && q.age > 0.8 + j * 0.3) Object.assign(q, { x: b.x, z: b.z, y: b.y, age: 0 });
      dp.setXYZ(i * 3 + j, q.x, q.y * VERT + 30 + q.age * 140, q.z);
    }
  });
  dp.needsUpdate = true;
  f.dustK = Math.max(0, Math.min(1, (f.dustK ?? 0) + (movingN ? 0.05 : -0.01)));
  f.dust.material.opacity = 0.7 * f.dustK; f.dust.visible = show && f.dustK > 0.01 && s.state !== 'armed';
  // The wave's front: white water across the valley, low on the ground.
  const wp = f.wave.geometry.attributes.position;
  let w = 0;
  if (s.state === 'burst' && world.tick - s.tick < SLIDE.waveTicks) {
    const lo = s.front - 120, hi = s.front + 230;
    let a = 0, b = f.below.length;
    while (a < b) { const c = (a + b) >> 1; if (world.toBeach[f.below[c]] < lo) a = c + 1; else b = c; }
    for (let i = a; i < f.below.length && w < wp.count; i++) {
      const k = f.below[i]; if (world.toBeach[k] > hi) break;
      const p = f.at(k);
      for (let j = 0; j < 4 && w < wp.count; j++) { const jx = p.x + (Math.random() - 0.5) * 100, jz = p.z + (Math.random() - 0.5) * 100; wp.setXYZ(w++, jx, surfaceAt(world, jx, jz) * VERT + 8 + Math.random() * 30, jz); }
    }
  }
  f.wave.geometry.setDrawRange(0, w); wp.needsUpdate = true; f.wave.visible = show && w > 0;
}

// The Landslide's pond: a flat sheet above the dam that the valley's own sides cut to shape as it rises.
let slidePond = null;
function showSlidePond() {
  const s = world.slide;
  if (!s) { if (slidePond) slidePond.visible = false; return; }
  if (!slidePond) {
    const g = new THREE.PlaneGeometry(9000, SLIDE.pondArea, 1, 1).rotateX(-Math.PI / 2).translate(0, 0, -SLIDE.pondArea / 2);
    slidePond = new THREE.Mesh(g, new THREE.MeshPhongMaterial({ color: '#2a9fb4', transparent: true, opacity: 0.88, shininess: 80, specular: '#bfefff' }));
    slidePond.renderOrder = 2;
    scene.add(slidePond);
  }
  slidePond.visible = s.level > 1 && !mapView;
  slidePond.position.set(s.x, (s.base + s.level) * VERT + 2, s.z);
  slidePond.rotation.y = Math.atan2(s.axis.x, s.axis.z);
}

function updateLakes() {
  const { lakes, lakeVol, lakeCap } = world;
  for (let i = 0; i < lakes.length; i++) {
    const full = Math.min(1, lakeVol[i] / lakeCap[i]);
    const was = lakeShown.get(i) ?? 1;
    if (Math.abs(was - full) < 0.03 && !(full >= 0.999 && was < 0.999) && !(full === 0 && was !== 0)) continue;
    lakeShown.set(i, full);
    setLakeLevel(terrainMesh, world.lakeOf, world.carve, i, full);
    detailStale = true;
  }
}

function advance(inputs) {
  for (const e of entries) { e.prev = { x: e.r.x, z: e.r.z }; e.prevAlt = e.r.alt; }
  step(world, inputs);
  const dirty = world.dirty.splice(0);
  applyCarve(terrainMesh, world.carve, dirty, world.rock, world.silt);
  if (dirty.length) detailStale = true;
  clearTrees(trees, world.felled.splice(0));
  clearTrees(rocks, dirty, world.carve);
  if (crags) clearTrees(crags, dirty, world.carve);
  const cooled = world.cooled.splice(0);
  if (cooled.length) { coolLava(lava, cooled); clearTrees(trees, cooled, world.rock); }
  if (world.tick % 10 === 0) updateLakes();
  showSlidePond();
  for (const e of world.events.splice(0)) {
    if (e.type === 'land') {
      const en = entries[e.river], lr = world.rivers[e.river];
      if (en) burstSpray(en.spray, lr.x, surfaceAt(world, lr.x, lr.z) * VERT, lr.z, 1.2, 70);
      if (river && e.river === river.idx) {
        highlightZone(terrainMesh, startLine(world).set, false); audio.splash(1.2);
        if (isSummit(world)) teach('summit-sea', 'The finish', 'You landed, and now you are a <b>river</b>. Run down your ravine: it joins others into one of three <b>valleys</b>, each leaving the mountains through a <b>gorge</b> to the sea. Swallow the lakes on the way. Any sea finishes.', river.x, river.z);
        else teach('beach', 'The finish', 'You landed, and now you are a <b>river</b>. Race downhill to <b>the gold beach</b>: it is the only finish. Other beaches just carry you here on the current.', world.beachAt.x, world.beachAt.z);
        teach('ribbon', 'Your route', 'The <b>white ribbon</b> ahead of you shows where your water will run if you hold this heading. Steer to change it.', lr.x, lr.z);
      }
    } else if (e.type === 'offcourse') {
      if (river && e.river === river.idx) showPop('Wrong beach — the current carries you to the finish');
    } else if (e.type === 'surge-wind') {
      if (river && e.river === river.idx && coach) coach.surged = true;
      if (river && e.river === river.idx) showPop(`Surge! −${fmtL(e.cost)}`);
    } else if (e.type === 'surge') {
      const en = entries[e.river], gr = world.rivers[e.river];
      if (en) { en.slamAt = performance.now(); burstSpray(en.spray, gr.x, surfaceAt(world, gr.x, gr.z) * VERT, gr.z, 1.2 * gr.size, 40); }
      if (river && e.river === river.idx) { audio.splash(1.4); gougeShakeAt = performance.now() - 250; }
    } else if (e.type === 'gouge-wind') {
      if (river && e.river === river.idx && coach) coach.gouged = true;
      const en = entries[e.river];
      if (en) en.gougeAt = performance.now();
      if (river && e.river === river.idx) showPop(`Gouge! −${fmtL(e.cost)}`);
    } else if (e.type === 'gouge') {
      // The slam: spray thrown up all round, the camera jolts, the boost is on.
      const en = entries[e.river], gr = world.rivers[e.river];
      if (en) { en.slamAt = performance.now(); burstSpray(en.spray, gr.x, surfaceAt(world, gr.x, gr.z) * VERT, gr.z, 1.8 * gr.size, 60); }
      if (river && e.river === river.idx) { audio.gouge(gr.size); gougeShakeAt = performance.now(); buzz(0.8, 180); showPop('Boosted — climb anything for 3 s'); }
      else if (river && en && Math.hypot(gr.x - river.x, gr.z - river.z) < 3000) audio.gouge(0.5);
    } else if (e.type === 'pool') {
      if (river && e.river === river.idx) { showPop('Lake — your water pours in and raises it'); teach('lake', 'A lake', 'Your water pours into the lake and raises it until it spills over the far bank. Cut the outlet and <b>everything that drains through it feeds you</b>. Lakes are the biggest source of water.', river.x, river.z); }
    } else if (e.type === 'pond') {
      if (river && e.river === river.idx) showPop('Stuck — your water fills the hollow until it spills');
    } else if (e.type === 'overflow') {
      // Only a lake near you is news: its spill is water you can reach.
      const l = world.lakes.find((q) => q.id === e.lake), t = world.terrain, n = t.size;
      // A lake's spill flickers on and off as its level hovers at the brim: one word per lake a race (it counted to 49).
      if (e.on && l && river && !(overflowSaid ??= new Set()).has(l.id) && Math.hypot((l.gx / (n - 1) - 0.5) * t.worldSize - river.x, (l.gy / (n - 1) - 0.5) * t.worldSize - river.z) < 3000) { overflowSaid.add(l.id); feed('A lake near you is overflowing — its spill is free water'); }
    } else if (e.type === 'join') {
      if (river && e.river === river.idx) { showPop('Outlet cut · what drains through it feeds you'); audio.lake(); }
    } else if (e.type === 'junction') {
      const from = world.rivers[e.from], to = world.rivers[e.to];
      // A crossing (2026-11-30): a live depth contest. The deeper channel there takes a share of the other's water,
      // more the deeper it is, and erosion keeps changing who that is.
      if (to === river) showPop(`You cut across ${nameOf(from)} — the deeper channel here takes the other's water`);
      if (from === river) showPop(`${nameOf(to)} cut across your channel — dig deeper there or cut back across theirs`);
      if (to === river) teach(`cut:${e.from}>${e.to}`, `You cut across ${nameOf(from)}`, `Your channels cross right here. Whichever is <b>deeper</b> here takes a share of the other's water, more the deeper it is. Channels keep eroding, so grow (lakes, clouds) and yours wins more. If they cut back across your channel, the crossing closes.`, e.x, e.z);
      if (from === river) teach(`cut:${e.from}>${e.to}`, `${nameOf(to)} cut your channel`, `<b>${nameOf(to)}</b>'s channel crosses yours right here. Whichever is <b>deeper</b> here takes a share of the other's water. Grow to dig yours deeper, or <b>cut back across their channel</b> to close the crossing.`, e.x, e.z);
      feed(`${nameOf(to)} cut into ${nameOf(from)}`);
    } else if (e.type === 'steam') {
      if (river && e.river === river.idx) { steamed += e.amount; audio.hiss(); }
    } else if (e.type === 'siphon' && river) {
      // Tally the tug-of-war; the render loop turns it into feedback.
      if (e.to === river.idx) { tug.gain.set(e.from, (tug.gain.get(e.from) ?? 0) + e.amount); audio.bubble(); }
      if (e.from === river.idx) tug.loss.set(e.to, (tug.loss.get(e.to) ?? 0) + e.amount);
      tug.lastTick = world.tick;
    } else if (e.type === 'press') {
      // A skill pressing through a rise: spray thrown up ahead, and the ground gives.
      const pr = world.rivers[e.river], en = entries[e.river];
      if (en) burstSpray(en.spray, pr.x + pr.dx * 60, surfaceAt(world, pr.x, pr.z) * VERT, pr.z + pr.dz * 60, 1.6 * pr.size, 50);
      if (river && e.river === river.idx) { showPop('Pressing through — eroding the rise'); audio.gouge(pr.size); gougeShakeAt = performance.now() - 150; }
    } else if (e.type === 'bump') {
      // Two drops collided: spray where they met, and say what it cost you.
      const ra = world.rivers[e.a], rb = world.rivers[e.b], en = entries[e.a];
      if (en) burstSpray(en.spray, e.x, e.landed ? surfaceAt(world, e.x, e.z) * VERT + 20 : skyY() + (ra.alt ?? 0), e.z, 1.4, 50);
      if (e.landed) {
        // Two heads collided: they bounce apart, no water changes hands (owner, 2026-11-16).
        const other = river === ra ? rb : river === rb ? ra : null;
        if (other) {
          const knocked = e.hitter !== river.idx;
          showPop(knocked ? `${nameOf(other)} knocked you aside` : `You knocked ${nameOf(other)} aside`);
          flashEdge(knocked ? '#ff9a4a' : '#ffcf3a');
          audio.splash(1.1); gougeShakeAt = performance.now() - 250; buzz(knocked ? 0.7 : 0.45, 140);
          teach('headbump', 'Collisions', 'River heads that touch <b>bounce apart</b>: the deeper river keeps its line and the shallower is knocked aside. No water is lost. You only lose water by running in a rival\'s channel while it is deeper than you.', e.x, e.z);
        }
        continue;
      }
      const mine = river === ra ? [rb, e.lossA, e.lossB, e.gainA ?? 0] : river === rb ? [ra, e.lossB, e.lossA, e.gainB ?? 0] : null;
      if (mine) {
        const won = mine[3] > 0;
        showPop(won ? `You hit ${nameOf(mine[0])}! +${fmtL(mine[3] - mine[1])}` : `${nameOf(mine[0])} hit you! −${fmtL(mine[1])}`);
        flashEdge(won ? '#ffcf3a' : '#ff5a4a');
        audio.splash(1.3); gougeShakeAt = performance.now() - 200; buzz(won ? 0.45 : 0.7, 140);
        teach('bump', 'Bumping', '<b>DASH</b> into another drop to ram it: whoever hits with more momentum (more water, more speed into the other) <b>wins</b>, and the loser spills 15% of its water, most of it into the winner. Drops that only cross pass by. Ram lighter drops; <b>dive</b> out of a heavier one\'s height to dodge.', e.x, e.z);
      }
    } else if (e.type === 'slide') {
      if (e.phase === 'soaking') {
        const who = e.by >= 0 ? world.rivers[e.by] : null;
        feed(`${who ? nameOf(who) : 'A river'} reached a ringed lake: ${e.filled} of ${e.need} to bring the slope down`);
        if (who === river) showPop(`LAKE REACHED — ${e.filled} of ${e.need}`);
      }
      else if (e.phase === 'cracking') {
        const who = e.by >= 0 ? world.rivers[e.by] : null, lead = e.target >= 0 ? world.rivers[e.target] : null;
        const km = river ? ((world.toBeach[cellIndex(world.terrain, river.x, river.z)] - world.slide.reach) / 1000).toFixed(1) : '?';
        if (who === river) showPop(lead === river ? 'YOU SET OFF THE SLOPE — it falls ahead of you' : `YOU SET OFF THE SLOPE — it falls ahead of ${nameOf(lead)}; you ride its flood`);
        else if (lead === river) showPop(`${nameOf(who)} SET OFF THE SLOPE — it falls ${km} km ahead of you: get through or wait for the flood`);
        else showPop(`THE SLOPE IS GIVING WAY ${km} km ahead`);
        feed(`${who ? nameOf(who) : 'A river'} reached the last ringed lake: the slope ahead of ${lead ? nameOf(lead) : 'the leader'} gives way`);
        audio.splash(0.6);
      } else if (e.phase === 'falling') { showPop('LANDSLIDE — the valley is closing'); feed('The slope is coming down across the valley'); audio.splash(1); buzz(0.9, 900); }
      else if (e.phase === 'dammed') feed('The landslide has dammed the valley and cut every channel through it: the basin behind it fills with the water of every river held there or cut off. Full, it bursts and carries the rivers in it down the valley');
      else if (e.phase === 'burst') {
        const who = e.by >= 0 ? world.rivers[e.by] : null;
        showPop(who === river ? 'THE DAM BURST — your flood carries you' : 'THE DAM BURST — ride the flood');
        feed(`The dam burst${who ? `: ${nameOf(who)}, who set it off, rides the flood` : ''}; its water is running down the valley, into every lake and channel below`);
        audio.splash(1);
      }
    } else if (e.type === 'capture') {
      // River capture: a deep cut takes all of a rival's source for a minute (owner, 2026-11-28).
      const from = world.rivers[e.from], to = world.rivers[e.to];
      if (to === river) { showPop(`CAPTURED ${nameOf(from)}'s source — most of its water runs to you`); flashEdge('#ffcf3a'); buzz(0.6, 300); audio.lake(); }
      if (from === river) { showPop(`${nameOf(to)} CAPTURED YOUR SOURCE — cut back across their channel to take it back`); flashEdge('#ff5a4a'); buzz(0.9, 400); }
      feed(`${nameOf(to)} captured ${nameOf(from)}'s source`);
    } else if (e.type === 'recapture') {
      const who = world.rivers[e.river], from = world.rivers[e.from];
      if (who === river) { showPop('You cut back — that crossing is closed'); flashEdge('#7cff6b'); }
      if (from === river) showPop(`${nameOf(who)} cut back — your crossing with them is closed`);
      feed(`${nameOf(who)} cut back across ${nameOf(from)}`);
    } else if (e.type === 'breach') {
      // Lake cascades: a gouged lake breaks and sends a wave down its spill path; an overfilled one breaks in turn.
      const who = e.river >= 0 ? world.rivers[e.river] : null, near = river && Math.hypot(e.x - river.x, e.z - river.z) < 4000;
      if (who === river) { showPop('YOU BROKE THE LAKE — its water runs down the slope as a wave'); buzz(0.9, 500); audio.splash(1.2); }
      else if (near && isRacing(river)) { showPop(e.chain ? 'ANOTHER LAKE GIVES WAY — the wave keeps coming' : 'A LAKE HAS BROKEN near you — a wave is coming'); audio.splash(0.8); }
      feed(who ? `${nameOf(who)} gouged out of a lake: it breaks and floods down the slope` : 'The wave overfilled a lake below: it breaks too');
    } else if (e.type === 'wave-ride') {
      if (river && e.river === river.idx) { showPop(`RIDING THE WAVE +${fmtL(e.amount)}`); buzz(1, 500); flashEdge('#45d2ff'); }
    } else if (e.type === 'silt') {
      if (river && e.river === river.idx && !siltSaid) { siltSaid = true; feed('Slowing, your river drops the silt it carries as a bar behind you: a rise for anyone following your channel'); }
    } else if (e.type === 'flood-gouge') {
      if (river && e.river === river.idx) { showPop('THE FLOOD LIFTS YOU — free GOUGE'); buzz(0.9, 400); }
      else feed(`The flood wave lifts ${nameOf(world.rivers[e.river])} over the ground ahead`);
    } else if (e.type === 'flood-ride') {
      if (river && e.river === river.idx) { showPop(e.pond ? 'RIDING THE FLOOD — the basin carries you out' : 'CARRIED BY THE FLOOD — 150% top speed'); buzz(1, 600); }
      else feed(`${nameOf(world.rivers[e.river])} ${e.pond ? 'rides the lake out' : 'is caught by the wave'}`);
    } else if (e.type === 'unlock') {
      if (river && e.river === river.idx && world.terrain.course !== 'tutorial') teach(`unlock:${e.skill}`, e.skill === 'gouge' ? 'Gouge unlocked' : 'Surge unlocked', e.skill === 'gouge' ? `You're big enough for <b>GOUGE</b> (${key('A', 'Space', 'the GOUGE button')}): for 3 s you climb over rises that would stop you. It costs some water, and using it puts <b>both</b> skills on cooldown.` : `You're big enough for <b>SURGE</b> (${key('RB', 'Q', 'the SURGE button')}): it builds up for a moment (longer the bigger you are), then gives a 2 s burst of speed on top of what you have. It costs some water, and using it puts <b>both</b> skills on cooldown.`, river.x, river.z);
      if (river && e.river === river.idx) { showPop(e.skill === 'gouge' ? 'GOUGE unlocked — A / SPACE to boost over a rise' : 'SURGE unlocked — RB / Q for a speed burst'); audio.splash(1); }
    } else if (e.type === 'cloud') {
      // A cloud drains a little every tick: add it up, say it twice a second.
      if (river && e.river === river.idx) {
        if (coach) coach.clouded = true;
        if (river.dropping) teach('cloud', 'A rain cloud', 'Inside a cloud its water <b>pours into you</b>, shared equally with anyone else inside. It shrinks and rises as it empties. Water you carry makes you heavier: you fall faster and turn slower.', river.x, river.z);
        cloudGot += e.amount;
        const now = performance.now();
        if (now - cloudSaidAt > 500) { cloudSaidAt = now; showPop(`+${fmtL(cloudGot)} from a rain cloud`); audio.splash(0.5); }
      }
    } else if (e.type === 'heat') {
      showPop('A heat wave is rolling down the mountain — the lakes behind it are drying up');
      feed('The heat front is coming: lakes behind it dry out');
    } else if (e.type === 'storm') {
      if (e.on) teach('storm', 'A storm', 'Storms form from water that evaporates off the rivers. Under one, rain pours into <b>your head and your channel</b>. It shrinks as it rains out and drifts as it goes, so chase it.', e.x, e.z);
      if (e.on) { feed('A storm breaks over the slope ahead — free water'); if (river && isRacing(river)) showPop('Storm ahead! Get under it to soak up the rain'); }
    } else if (e.type === 'swell') {
      // A pulse reached a head: it swells, more for a bigger slug of water.
      const en = entries[e.river];
      if (en && e.amount > 0) { en.swellAt = performance.now(); en.swell = Math.min(0.5, e.amount / (en.r.volume * 0.04 + 1)); }
      // A lake's water reaching you is the payoff: say so, loudly.
      if (en && river && e.river === river.idx && e.lake >= 0 && e.amount > 20_000) {
        showPop(`+${fmtL(e.amount)} from a lake`);
        burstSpray(en.spray, en.r.x, surfaceAt(world, en.r.x, en.r.z) * VERT, en.r.z, 1 + Math.min(2, e.amount / 500_000), 90);
        audio.lake();
      }
    } else if (e.type === 'soak') {
      const en = entries[e.river];
      if (en && river && e.river === river.idx && e.amount > 50_000) showPop('A low lake on your channel is soaking up your water');
    } else if (e.type === 'merge') {
      const w = world.rivers[e.winner], l = world.rivers[e.loser];
      if (w === river) { showPop(`You drained ${nameOf(l)} dry`); audio.merge(true); teach(`merge:${e.loser}`, `You drained ${nameOf(l)}`, `All of <b>${nameOf(l)}</b>'s water ran into you: it is out of the race.`, l.x, l.z); }
      if (l === river) teach('drained', 'You were drained', `<b>${nameOf(w)}</b> took all your water. Next time, stay out of a deeper river\'s channel until you have grown.`, river.x, river.z);
      if (l === river) { audio.merge(false); buzz(1, 500); }
      feed(`${nameOf(w)} drained ${nameOf(l)} dry`);
      // Spectate whoever drained the river we were watching.
      if (l === focus) focus = w;
    }
  }
  if (focus.out) focus = world.rivers.find((r) => r.id === focus.out.by) ?? focus;
}

const fmtL = (v) => `${Math.round(v).toLocaleString('en-US')} L`;

// The skill button reads the same two gates the sim and the bots do: ready
// (recharged, enough water) and a target (ground ahead to cut).
let gougeHintAt = -1e9;
function updateSkill() {
  const show = !!river && isRacing(river) && !river.dropping && !mapView;
  if (touchUI) {
    tpad.hidden = !river || !isRacing(river) || mapView || calmNow();
    tfly.hidden = !river?.dropping || mapView || calmNow();
    if (!river?.dropping) input.untoggle('fwd'); // landed (or a new race): diving is off again
  }
  // The dive meter while falling, on every input: what is left of the drop's one store of dive.
  diveMeter.hidden = !river?.dropping || !isRacing(river) || mapView || calmNow() || isSummit(world);
  if (!diveMeter.hidden) {
    const left = Math.max(0, Math.min(1, (river.diveLeft ?? TUNE.diveMeter) / TUNE.diveMeter));
    diveMeter.style.setProperty('--left', left.toFixed(3));
    diveMeter.classList.toggle('empty', left <= 0);
    diveMeter.classList.toggle('on', (river.diveK ?? 0) > 0.05 && left > 0);
  }
  // A pad while falling: the two descent controls on screen, the dash with its recharge.
  padFly.hidden = touchUI || !padSeen || !river?.dropping || !isRacing(river) || mapView || calmNow();
  if (!padFly.hidden) {
    const wait = Math.max(0, (river.dashAt ?? 0) - world.tick), dashing = river.dashT > 0;
    padDash.dataset.state = dashing ? 'on' : wait ? 'cool' : 'ready';
    padDash.style.setProperty('--cool', dashing || !wait ? 0 : Math.min(1, wait / TUNE.dashCool).toFixed(3));
    padDash.lastElementChild.textContent = dashing ? 'DASHING' : wait ? `${Math.ceil(wait / TICK_HZ)} s` : 'DASH';
    padDive.classList.toggle('on', (river.diveK ?? 0) > 0.05);
  }
  hud.skill.hidden = !show;
  hud.surge.hidden = !show || !TUNE.surgeOn;
  if (!show) return;
  const left = Math.max(0, river.gougeAt - world.tick);
  const busy = river.gougeT >= 0 || river.boost > 0, ready = gougeReady(world, river);
  const state = !river.gougeOn ? 'dry' : busy ? 'busy' : left ? 'cool' : !ready ? 'dry' : 'go';
  hud.skill.dataset.state = state;
  hud.skill.style.setProperty('--cool', river.gougeOn && left && !busy ? Math.min(1, left / (river.coolLen ?? TUNE.gougeCool)).toFixed(3) : 0);
  const note = !river.gougeOn ? `unlocks at ${fmtL(TUNE.gougeUnlock)}` : river.boost > 0 ? `boosted · ${(river.boost / TICK_HZ).toFixed(1)} s`
    : state === 'cool' ? `ready in ${Math.ceil(left / TICK_HZ)} s` : state === 'dry' ? 'need more water'
    : `climb boost · −${Math.round(gougeCost(river) / 1000)}k L`;
  if (hud.skillNote.textContent !== note) hud.skillNote.textContent = note;
  // Surge: its own button, same two gates.
  const sLeft = Math.max(0, (river.surgeAt ?? 0) - world.tick), sBusy = river.surgeT >= 0, sReady = surgeReady(world, river);
  const sState = !river.surgeOn ? 'dry' : sBusy ? 'busy' : sLeft ? 'cool' : !sReady ? 'dry' : 'go';
  hud.surge.hidden = !show || !TUNE.surgeOn;
  hud.surge.dataset.state = sState;
  hud.surge.style.setProperty('--cool', river.surgeOn && sLeft && !sBusy ? Math.min(1, sLeft / (river.coolLen ?? TUNE.surgeCool)).toFixed(3) : 0);
  const sNote = !river.surgeOn ? `unlocks at ${fmtL(TUNE.surgeUnlock)}` : sBusy ? 'surging!' : sState === 'cool' ? `ready in ${Math.ceil(sLeft / TICK_HZ)} s`
    : sState === 'dry' ? 'need more water' : `speed burst · −${Math.round(Math.max(TUNE.gougeMinCost, river.volume * TUNE.surgeCost) / 1000)}k L`;
  if (hud.surgeNote.textContent !== sNote) hud.surgeNote.textContent = sNote;
  // A rise the boost would carry you over: say so, the moment it stops you.
  if (state === 'go' && river.speed < TUNE.climbSpeed && gougeTarget(world, river) && performance.now() - gougeHintAt > 8000) {
    gougeHintAt = performance.now();
    showPop(lowPower ? 'Blocked — tap GOUGE to climb over' : 'Blocked — press SPACE / A to GOUGE over it');
  }
}
let popTimer;
function showPop(text) {
  hud.pop.textContent = text;
  hud.pop.classList.remove('show');
  void hud.pop.offsetWidth; // restart the animation
  hud.pop.classList.add('show');
  clearTimeout(popTimer);
  popTimer = setTimeout(() => hud.pop.classList.remove('show'), 1600);
}

function showResults(table, final) {
  if (final || !river || !isRacing(river)) audio.track('menu');
  const secs = (river?.finished ? river.finishTick : world.tick) / TICK_HZ;
  const place = river ? table.indexOf(river) + 1 : 0;
  let head = 'Race over';
  if (river?.finished) head = place === 1 ? 'You reached the sea first!' : `You reached the sea ${ordinal(place)}`;
  else if (river?.out) head = `Drained dry by ${nameOf(world.rivers.find((r) => r.id === river.out.by))}`;
  else if (river && final) head = `Time's up — ${ordinal(place)}`;
  const status = (r) => r.finished ? `sea · ${fmtTime(r.finishTick / TICK_HZ)}`
    : r.out ? `drained by ${nameOf(world.rivers.find((o) => o.id === r.out.by))}` : 'still flowing';
  const rows = table.slice(0, 5);
  if (river && place > 5) rows.push(river);
  const list = rows.map((r) => `<li class="${r === river ? 'me' : ''}"><span>${ordinal(table.indexOf(r) + 1)} ${escapeHtml(nameOf(r))}</span><span>${status(r)}</span></li>`).join('');
  const sub = river ? `<span>${ordinal(place)} of ${world.rivers.length} · ${fmtTime(secs)} · ${fmtL(river.volume)} · ${river.lakes} lake${river.lakes === 1 ? '' : 's'}</span>` : '';
  // Stars against paired baselines from this very race (Brain: anchor stars to
  // named baselines, not a pooled cut): 1 reached the beach, 2 beat the middle
  // bot to it, 3 first to the beach. Records are banked once per race.
  let stars = '', recordLine = '';
  if (river) {
    const botTimes = world.rivers.filter((r) => r !== river && r.finished).map((r) => r.finishTick).sort((a, b) => a - b);
    const midBot = botTimes.length ? botTimes[botTimes.length >> 1] : Infinity;
    const n = !river.finished ? 0 : place === 1 ? 3 : river.finishTick <= midBot ? 2 : 1;
    stars = `<span class="stars" title="1: reached the beach · 2: beat the middle of the field · 3: first">${'★'.repeat(n)}${'☆'.repeat(3 - n)}</span>`;
    if (!recordBanked) { recordBanked = true; bankRecord({ place, finished: river.finished, secs, volume: river.volume, stars: n }); }
    const rec = loadRecord(), pb = recordNotes.length ? `<em>${recordNotes.join(' · ')}</em>` : '';
    recordLine = `<span class="record">${pb}${rec.races} race${rec.races === 1 ? '' : 's'} · ${rec.wins} win${rec.wins === 1 ? '' : 's'} · best ${rec.bestPlace ? ordinal(rec.bestPlace) : '—'}${rec.bestTime ? ` · fastest ${fmtTime(rec.bestTime)}` : ''} · ★ ${rec.stars}</span>`;
  }
  const again = mode === 'solo'
    ? `<button id="again">Race again</button>`
    : `<small>${final ? 'Next race starts soon' : 'The race goes on — watch it out'}</small>`;
  if (river && fb) {
    const result = river.finished ? 'sea' : river.out ? 'drained' : final ? 'time' : null;
    if (result) fb.raceEnd({ result, place, of: world.rivers.length, secs, volume: river.volume, lakes: river.lakes,
      by: river.out ? nameOf(world.rivers.find((r) => r.id === river.out.by)) : undefined });
  }
  const fbBtn = fb ? '<button id="fb-results" class="fb-results">Send feedback</button>' : '';
  hud.banner.innerHTML = `<b>${head}</b>${stars}${sub}${recordLine}<ol>${list}</ol>${final || !river ? '' : '<small>Final results when the race ends</small>'}${again}${fbBtn}`;
  hud.banner.hidden = false;
  document.getElementById('again')?.addEventListener('click', () => newRun());
  document.getElementById('fb-results')?.addEventListener('click', () => fb.open());
}
const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Your record across races, kept in this browser (flood.record). Personal bests
// are noted on the results the race they're set.
function loadRecord() {
  const blank = { races: 0, wins: 0, finishes: 0, stars: 0, bestPlace: 0, bestTime: 0, mostWater: 0 };
  try { return { ...blank, ...JSON.parse(localStorage.getItem('flood.record') || '{}') }; } catch { return blank; }
}
function bankRecord({ place, finished, secs, volume, stars }) {
  const r = loadRecord();
  recordNotes = [];
  r.races++; r.stars += stars;
  if (finished) r.finishes++;
  if (place === 1 && finished) r.wins++;
  if (!r.bestPlace || place < r.bestPlace) { if (r.races > 1) recordNotes.push('best place yet!'); r.bestPlace = place; }
  if (finished && (!r.bestTime || secs < r.bestTime)) { if (r.bestTime) recordNotes.push('fastest yet!'); r.bestTime = secs; }
  if (volume > r.mostWater) { if (r.mostWater) recordNotes.push('most water yet!'); r.mostWater = Math.round(volume); }
  try { localStorage.setItem('flood.record', JSON.stringify(r)); } catch { /* private mode: nothing kept */ }
}

let hintTimer;
function showHint() {
  let seen = false;
  try { seen = localStorage.getItem('flood.hint') === '1'; localStorage.setItem('flood.hint', '1'); } catch { /* no storage */ }
  if (seen || params.has('nohint')) return;
  hud.hint.hidden = false;
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => { hud.hint.hidden = true; }, 9000);
}

// The trailer's lines, each shown once, at the moment it describes.
const captionEl = document.getElementById('caption'), finishEl = document.getElementById('finish');
const captionSeen = new Set();
let captionOff = 0;
function caption(key, html) {
  if (captionSeen.has(key) || params.has('nocaptions')) return;
  captionSeen.add(key);
  captionEl.innerHTML = html;
  captionEl.classList.add('on');
  captionOff = performance.now() + 2800;
}
// Tutorial lessons (owner, 2026-11-14): the race stops and the view stays exactly where it is while a card
// explains. A press then flies the camera from there to the thing the card is about (the finish, a lake
// ahead); the next press flies it back to where it was, and only then does the race carry on. A lesson about
// something right where the player is has nowhere to fly: one press carries on.
const LESSON_NEAR = 900; // metres: nearer than this, the card is about where the player already is
// The flight out takes 1.2 s plus 1 s per 20 km, to 2.4 s (the finish is 20-odd km off); home takes 0.7 of that.
const lessonMs = (l, at) => 1200 + Math.min(1200, Math.hypot(l.x - at.x, l.z - at.z) / 20);
const lessonEl = document.getElementById('lesson');
let lesson = null; const lessonQueue = [], taught = new Set();
function teach(key, title, html, x, z, far = 1) {
  if (!tutorial || mode !== 'solo' || taught.has(key)) return;
  taught.add(key);
  lessonQueue.push({ title, html, x, z, far });
  if (!lesson) nextLesson();
}
function nextLesson() {
  lesson = lessonQueue.shift() ?? null;
  lessonEl.hidden = !lesson;
  if (!lesson) return;
  coachEl.hidden = true; // one thing at a time
  lessonEl.querySelector('h3').textContent = lesson.title;
  lessonEl.querySelector('p').innerHTML = lesson.html;
  const at = focus ?? river;
  lesson.fly = lesson.x !== undefined && !!at && Math.hypot(lesson.x - at.x, lesson.z - at.z) > LESSON_NEAR;
  lesson.ms = lesson.fly ? lessonMs(lesson, at) : 0;
  lesson.phase = 'read'; // read (view held) -> show (flown to the spot) -> back (flying home) -> the race resumes
  lessonEl.querySelector('small').textContent = `${key('A', 'Space / Enter', 'Tap')} ${lesson.fly ? 'to see it' : 'to carry on'}`;
  lesson.shownAt = performance.now();
}
function endLesson() {
  if (!lesson || lesson.phase === 'back' || performance.now() - lesson.shownAt < 600) return; // a held button doesn't skip it
  input.takeSkill(); input.takeSurge(); // the press that closed it fires nothing
  if (lesson.phase === 'read' && lesson.fly && !mapView) {
    lesson.phase = 'show'; lesson.shownAt = performance.now();
    lessonEl.querySelector('small').textContent = `${key('A', 'Space / Enter', 'Tap')} to carry on`;
  } else if (lesson.phase === 'show') {
    lesson.phase = 'back'; lesson.shownAt = performance.now();
    lessonEl.hidden = true; // the flight home is watched without the card over it
  } else nextLesson();
}
lessonEl.onclick = endLesson;
addEventListener('keydown', (e) => { if (lesson && (e.code === 'Enter' || e.code === 'Space')) { endLesson(); e.preventDefault(); } });

// First-race coach: one step at a time; each step's words and its pass test
// live together (Brain: a prompt and its check derived from one source can't
// drift apart). Done once per browser (flood.coached); ?nocoach skips it.
// The Tutorial (menu) runs the longer TUTORIAL list every time.
const key = (pad, kb, touch) => (lowPower ? touch : padSeen ? pad : kb);
const COACH = [
  { text: () => `Steer with <b>${key('the left stick', '← →', 'the ◀ ▶ buttons')}</b>`, pass: (c) => c.steered > 8 },
  { text: () => 'The <b>white ribbon</b> shows where your water will go', pass: (c) => c.secs > 5 },
  { text: () => `Only the <b>gold beach</b> ends the race${key(' · <b>right stick</b> looks around, <b>up</b> for a view ahead', '', ' · <b>drag the screen</b> to look around, <b>up</b> for a view ahead')}`, pass: (c) => c.secs > 8 },
  { text: () => 'Flow into <b>lakes</b> and out over their bank: their water feeds you', pass: (c) => river.lakes > 0 || c.secs > 14 },
  { text: () => `A rise in the way? <b>GOUGE</b> (${key('A', 'Space', 'tap')}) climbs over it`, pass: (c) => c.gouged || c.secs > 16 },
  { text: () => `Slow on the flat? <b>SURGE</b> (${key('RB', 'Q', 'tap')}) bursts ahead`, pass: (c) => c.surged || c.secs > 16 },
];
const TUTORIAL = [
  { drop: true, text: () => `${key('Turn with the <b>left stick ← →</b>', 'Turn your falling drop with <b>← →</b>', 'Turn your falling drop with <b>◀ ▶</b>')}`, pass: (c) => c.steered > 8 },
  // Dive and dash are taught one at a time, each passed by doing it (the one combined step passed on either,
  // and its first half passed by itself, so nobody was ever asked to dash). Each also passes after a while:
  // a step nobody completes must not hide the ones after it for the whole fall.
  { drop: true, text: () => key('<b>Right stick ↑</b> dives: you fall faster, to reach low clouds, from a meter that never refills', 'Hold <b>↑</b> (or W) to dive: you fall faster, to reach low clouds, from a meter that never refills', 'Tap <b>▼ DIVE</b> to fall faster and reach low clouds, from a meter that never refills · tap it again to stop'),
    pass: (c) => (river.diveK ?? 0) > 0.5 || c.secs > 20 },
  { drop: true, text: () => `${key('<b>RB</b> dashes', 'Press <b>↓</b> (or S) to dash', 'Tap <b>▲ DASH</b>')}: a ${Math.round(TUNE.dashTicks / TICK_HZ)} s burst ahead, then a ${Math.round((TUNE.dashCool - TUNE.dashTicks) / TICK_HZ)} s recharge`,
    pass: (c) => (river.dashAt ?? 0) - TUNE.dashCool >= c.since || c.secs > 25 },
  { drop: true, text: () => 'Fly into a <b>white cloud</b> for free water', pass: (c) => c.clouded },
  { text: () => `Steer with <b>${key('the left stick', '← →', 'the ◀ ▶ buttons')}</b>: follow the <b>gold beacon</b>`, pass: (c) => c.steered > 8 || c.stage >= 1 },
  { text: () => 'Follow the <b>gold beacons</b> down the course', pass: (c) => c.stage >= 2 },
  { text: () => `<b>SURGE</b> now: <b>${key('RB', 'Q', 'tap SURGE')}</b>`, pass: (c) => c.surged || c.stage >= 3 },
  { text: () => 'Follow the beacon to the <b>rock ridge</b>', pass: (c) => c.stage >= 3 },
  { text: () => `At the ridge: <b>GOUGE</b> with <b>${key('A', 'Space', 'tap GOUGE')}</b>`, pass: (c) => c.gouged || c.stage >= 4 },
  { text: () => 'Steer <b>under the storm</b>', pass: (c) => river.rained > c.since || c.stage >= 5 },
  { text: () => 'Race to the <b>gold beach</b>!', pass: () => false },
];
let padSeen = false, tutorial = false, coachSteps = COACH;
const coachEl = document.getElementById('coach');
let coach = null; // { step, since (tick), steered, mapped, gouged, surged, clouded }
function startCoach() {
  let done = params.has('nocoach') && !tutorial;
  try { done ||= !tutorial && localStorage.getItem('flood.coached') === '1'; } catch { /* no storage */ }
  coachSteps = tutorial ? TUTORIAL : COACH;
  taught.clear(); lessonQueue.length = 0; lesson = null; lessonEl.hidden = true;
  coach = done ? null : { stage: 0, step: 0, since: 0, steered: 0, mapped: false, gouged: false, surged: false, clouded: false };
  coachEl.hidden = true;
}
function watchCoach(steer) {
  if (!coach || !river || !isRacing(river) || lesson) { coachEl.hidden = true; return; }
  // Drop steps show while falling; once landed, any left are skipped.
  while (!river.dropping && coachSteps[coach.step]?.drop) { coach.step++; coach.since = world.tick; coach.steered = 0; }
  const s = coachSteps[coach.step];
  if (!s || (river.dropping && !s.drop)) { coachEl.hidden = true; if (s) return; }
  if (!s) { coach = null; return; }
  if (!coach.since) coach.since = world.tick;
  if (steer) coach.steered++;
  const c = { ...coach, secs: (world.tick - coach.since) / TICK_HZ };
  if (s.pass(c)) {
    coach.step++; coach.since = world.tick; coach.steered = 0;
    if (coach.step >= coachSteps.length) {
      coach = null; coachEl.hidden = true; tutorial = false;
      try { localStorage.setItem('flood.coached', '1'); } catch { /* no storage */ }
      return;
    }
    if (river.dropping && !coachSteps[coach.step].drop) { coachEl.hidden = true; return; }
  }
  const html = `${coachSteps[coach.step].text()}<small>${tutorial ? 'Tutorial · ' : ''}${coach.step + 1} / ${coachSteps.length}</small>`;
  if (coachEl.innerHTML !== html) coachEl.innerHTML = html;
  coachEl.hidden = false;
}

let finishShown = false;
function watchCaptions(now, place) {
  if (now > captionOff) captionEl.classList.remove('on');
  if (!river) return;
  if (!river.dropping && river.path.length > 1 && world.tick - river.born > 10) caption('goal', 'Be the first <b>to the sea</b>');
  if (river.lakes > 0) caption('lakes', 'Swallow lakes to grow <b>stronger</b>');
  if (!river.dropping && isRacing(river) && world.tick - river.born > 200) {
    for (const r of world.rivers) {
      if (r === river || !isRacing(r) || r.dropping) continue;
      if (Math.hypot(r.x - river.x, r.z - river.z) < 1800 && threatOf(r) > 0) { caption('rivals', 'Plan your route well or rivals <b>cut you off</b>'); break; }
    }
  }
  // Reaching the sea: the place, huge, as in the trailer's ending.
  if (river.finished && !finishShown) {
    finishShown = true;
    finishEl.textContent = `#${place}`;
    finishEl.classList.toggle('other', place !== 1);
    finishEl.classList.add('on');
    audio.finish(place === 1);
    setTimeout(() => finishEl.classList.remove('on'), 3200);
  }
}

const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const ordinal = (n) => `#${n}`;

// Which way is downhill? The game never steers, so when your heading is more than 45 deg off the map's grade
// (summits to the sea) a green chevron on the ground and an arrow on screen say which way to turn.
const downEl = document.getElementById('downhill');
const chevron = new THREE.Mesh(new THREE.ShapeGeometry(new THREE.Shape([[-0.8, -0.2], [0, 0.6], [0.8, -0.2], [0.8, -0.65], [0, 0.15], [-0.8, -0.65]].map(([x, y]) => new THREE.Vector2(x, y)))).rotateX(Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: '#9cff7a', transparent: true, opacity: 0.85, depthTest: false, depthWrite: false, side: THREE.DoubleSide }));
chevron.renderOrder = 3;
chevron.visible = false;
scene.add(chevron);
let downAt = 0, downTurn = 0;
// Route preview: where your water will actually go in the next 10 s if you
// let go of the stick, from the real movement rules run on a copy of your
// river (median error 9 m at 1 km, 45 m at 3 km). A ribbon on the ground:
// white where it runs, yellow where it slows, orange where it finds its way
// round a rise, red where it would stall.
const PREVIEW_PTS = 50;
const flowLine = (() => {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(PREVIEW_PTS * 2 * 3), 3));
  geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(PREVIEW_PTS * 2 * 3), 3));
  const idx = [];
  for (let i = 1; i < PREVIEW_PTS; i++) idx.push(2 * i - 2, 2 * i - 1, 2 * i, 2 * i - 1, 2 * i + 1, 2 * i);
  geo.setIndex(idx);
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55, depthTest: false, side: THREE.DoubleSide }));
  mesh.renderOrder = 5;
  mesh.frustumCulled = false;
  mesh.visible = false;
  scene.add(mesh);
  return mesh;
})();
const KIND = { run: [1, 1, 1], slow: [1, 0.85, 0.3], route: [1, 0.55, 0.15], stuck: [1, 0.2, 0.15] };
let flowAt = 0;
function showFlow(now) {
  const me = river;
  const on = !!me && isRacing(me) && !me.dropping && me.gougeT < 0 && !mapView && settings.preview;
  flowLine.visible = on;
  placeCrossTags(on);
  if (!on || now - flowAt < 250) return;
  flowAt = now;
  const path = [{ x: me.x, z: me.z, kind: 'run' }, ...predictPath(world, me, (PREVIEW_PTS - 1) * 4, 4)].slice(0, PREVIEW_PTS);
  // Rival channels ahead: one marker per channel, held in place between re-runs (see crossmarks.js).
  crossMarks = groupCrossings(path, crossMarks);
  const pos = flowLine.geometry.attributes.position, col = flowLine.geometry.attributes.color;
  const half = Math.max(18, widthOf(me) * 0.18);
  for (let i = 0; i < path.length; i++) {
    const a = path[Math.max(0, i - 1)], b = path[Math.min(path.length - 1, i + 1)];
    const dx = b.x - a.x, dz = b.z - a.z, l = Math.hypot(dx, dz) || 1, p = path[i];
    const y = surfaceAt(world, p.x, p.z) * VERT + 14, fade = 1 - (i / PREVIEW_PTS) * 0.6;
    pos.setXYZ(2 * i, p.x - (dz / l) * half, y, p.z + (dx / l) * half);
    pos.setXYZ(2 * i + 1, p.x + (dz / l) * half, y, p.z - (dx / l) * half);
    const c = KIND[p.kind] ?? KIND.run;
    col.setXYZ(2 * i, c[0] * fade, c[1] * fade, c[2] * fade);
    col.setXYZ(2 * i + 1, c[0] * fade, c[1] * fade, c[2] * fade);
  }
  flowLine.geometry.setDrawRange(0, Math.max(0, (path.length - 1) * 6));
  pos.needsUpdate = col.needsUpdate = true;
}

function showDownhill(now) {
  const me = river;
  const on = !!me && isRacing(me) && !me.dropping && me.pooled < 0 && !mapView;
  chevron.visible = on && downTurn !== 0 && !freeCam;
  if (!on) { downEl.hidden = true; return; }
  if (now - downAt > 200) {
    downAt = now;
    // Downhill is the map's grade toward the sea, never the bumps (owner, 2026-11-30: the local fall line pointed at
    // the walls most of the time). The island's axis runs from the summits to the sea end; past 45 deg off it, say so.
    const t = world.terrain, away = isSummit(world) ? Math.hypot(me.x - t.centre.x, me.z - t.centre.z) || 1 : 0; // Summit Rush: away from the peak
    const fx = away ? (me.x - t.centre.x) / away : t.axis.x, fz = away ? (me.z - t.centre.z) / away : t.axis.y;
    const dot = me.dx * fx + me.dz * fz, cross = me.dx * fz - me.dz * fx;
    // Steering left (-1) turns the heading toward negative cross.
    downTurn = dot > 0.707 ? 0 : cross < 0 ? -1 : 1;
    chevron.userData.dir = [fx, fz];
    downEl.hidden = downTurn === 0;
    downEl.textContent = downTurn < 0 ? '◀ downhill' : downTurn > 0 ? 'downhill ▶' : '';
  }
  if (downTurn) {
    const [fx, fz] = chevron.userData.dir, sc = 150 * me.size;
    const x = me.x + fx * 260 * me.size, z = me.z + fz * 260 * me.size;
    chevron.position.set(x, surfaceAt(world, x, z) * VERT + 30, z);
    chevron.scale.set(sc, sc, sc);
    chevron.rotation.set(0, Math.atan2(fx, fz), 0);
  }
}

// The map view draws every river's course as a line in its colour.
let mapLinesAt = 0;
function updateMapLines(now) {
  for (const e of entries) e.line.visible = mapView && e.r.path.length > 1;
  if (!mapView || now - mapLinesAt < 400) return;
  mapLinesAt = now;
  for (const e of entries) {
    const p = e.r.path;
    if (p.length < 2) continue;
    // A flat strip wide enough to read at map scale.
    const half = e.r === river ? 420 : 300, pos = new Float32Array(p.length * 6), idx = [];
    for (let i = 0; i < p.length; i++) {
      const a = p[Math.max(0, i - 1)], b = p[Math.min(p.length - 1, i + 1)];
      const dx = b.x - a.x, dz = b.z - a.z, l = Math.hypot(dx, dz) || 1;
      const y = surfaceAt(world, p[i].x, p[i].z) * VERT + 120;
      pos.set([p[i].x - (dz / l) * half, y, p[i].z + (dx / l) * half, p[i].x + (dz / l) * half, y, p[i].z - (dx / l) * half], i * 6);
      if (i) idx.push(2 * i - 2, 2 * i - 1, 2 * i, 2 * i - 1, 2 * i + 1, 2 * i);
    }
    e.line.geometry.dispose();
    e.line.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(pos, 3));
    e.line.geometry.setIndex(idx);
    e.line.geometry.computeBoundingSphere();
  }
}

// While falling: ring the start-contour cell you'd land on holding this
// heading, stand a beam on it, draw your course there and point your drop.
let markerAt = 0;
function showMarker(now, hx, hy, hz) {
  const on = !!river?.dropping && isRacing(river) && !mapView && now >= introUntil;
  for (const g of guides) g.visible = on;
  beam.visible = false; // (the tall beam blocked the comet chase view; the ring on the ground marks the touchdown)
  if (!on) return;
  // The arrow follows the drop every frame, just ahead of it.
  const sz = 220;
  arrow.position.set(hx + river.dx * 380, hy - 60, hz + river.dz * 380);
  arrow.scale.set(sz, sz, sz);
  arrow.rotation.set(0, Math.atan2(river.dx, river.dz), 0);
  const pulse = 1 + 0.12 * Math.sin(now / 160);
  if (now - markerAt < 120) { marker.scale.x = marker.scale.z = marker.userData.sc * pulse; return; }
  markerAt = now;
  const left = river.dropping / TICK_HZ;
  const n = terrain.size;
  // Fly on straight on this heading until it crosses the start line: that's where it touches down.
  let q = { x: river.x, z: river.z };
  const stepM = (river.glideV ?? TUNE.glideSpeed) * DT * 4;
  if (isSummit(world)) { const k = landingCell(world, river.x, river.z); q = { x: ((k % n) / (n - 1) - 0.5) * W, z: (Math.floor(k / n) / (n - 1) - 0.5) * W }; } // straight down onto the ring
  else for (let i = 0; i < 400 && !pastLine(world, q.x, q.z); i++) q = { x: q.x + river.dx * stepM, z: q.z + river.dz * stepM };
  const px = q.x, pz = q.z, x = px, z = pz;
  const gy = surfaceAt(world, x, z) * VERT;
  marker.position.set(x, gy + 30, z);
  marker.userData.sc = 250 + 900 * Math.min(1, left / 10); // shrinks as touchdown nears
  marker.scale.set(marker.userData.sc * pulse, 1, marker.userData.sc * pulse);
  beam.position.set(x, gy, z);
  beam.scale.set(90, Math.max(800, hy - gy + 600), 90);
  // Course: from under the drop, along its heading, then to where it lands.
  const pos = course.geometry.attributes.position;
  const ux = river.x, uz = river.z;
  pos.setXYZ(0, ux, surfaceAt(world, ux, uz) * VERT + 40, uz);
  pos.setXYZ(1, px, surfaceAt(world, px, pz) * VERT + 40, pz);
  pos.setXYZ(2, x, gy + 40, z);
  pos.needsUpdate = true;
  course.geometry.computeBoundingSphere();
  course.computeLineDistances();
  dbg.marker = { x, z };
}

let last = performance.now(), sendAcc = 0;
renderer.setAnimationLoop(() => {
  // One clock for both ends (the rAF timestamp can predate a performance.now() start).
  const now = performance.now();
  const frameDt = Math.max(0, Math.min(0.25, (now - last) / 1000));
  adaptResolution((now - last) / 1000);
  last = now;
  input.poll();
  menuActions();
  if (!world) { renderer.render(scene, camera); return; }
  // Fixed-step sim, decoupled from frame rate; render interpolates between ticks.
  acc += frameDt;
  if (mode === 'solo') {
    if (paused || lesson || freeCam || fb?.isOpen || mustRotate()) { handleActions(); acc = 0; }
    else while (acc >= DT && !lesson && !freeCam) { soloTick(); acc -= DT; }
    for (; dbg.ff > 0 && !lesson && !raceOver && !freeCam; dbg.ff--) soloTick(); // dev: run ahead this many ticks at once (screenshots)
    if (lesson) acc = 0;
  } else {
    handleActions();
    // Online: one frame per tick of time, but only frames we have. A backlog
    // (joining late, reconnecting, a stall) is replayed fast, a bounded chunk per frame.
    const backlog = frames.length - nextFrame;
    if (backlog > 4) { for (let i = 0; i < Math.min(backlog - 2, 400); i++) onlineTick(); acc = 0; }
    while (acc >= DT && nextFrame < frames.length) { onlineTick(); acc -= DT; }
    if (nextFrame >= frames.length) acc = Math.min(acc, DT); // starved: wait, don't bank time
    sendAcc += frameDt;
    if (sendAcc >= DT) {
      sendAcc = 0;
      if (river && isRacing(river)) { const v = sampleSteer(); net.steer(v.s ?? v, now, false, v.f ?? 0, v.g ?? 0); }
    }
  }
  const alpha = Math.min(1, acc / DT);

  let fx = 0, fz = 0, fy = 0;
  const intro0 = now < introUntil && !mapView; // comets drawn fat for the long opening shot
  for (const e of entries) {
    const r = e.r;
    const hx = e.prev.x + (r.x - e.prev.x) * alpha, hz = e.prev.z + (r.z - e.prev.z) * alpha;
    // A falling drop sits its altitude above the ground (true metres, not exaggerated).
    const ground = surfaceAt(world, hx, hz, r.idx) * VERT;
    const hy = r.dropping ? skyY() + (r.alt - (r.alt - (e.prevAlt ?? r.alt)) * (1 - alpha)) : ground;
    e.shadow.visible = e.stem.visible = !!r.dropping && !r.out && !mapView;
    if (e.shadow.visible) {
      const s = 110 * Math.max(1, r.size);
      e.shadow.position.set(hx, ground + 12, hz); e.shadow.scale.set(s, 1, s);
      e.stem.position.set(hx, ground, hz); e.stem.scale.set(r === river ? 9 : 5, Math.max(1, hy - ground), r === river ? 9 : 5);
    }
    const big = mapView ? 6 : 1; // heads read as markers on the map
    // Falling: a stretched drop with its streak. Flowing: the surge.
    e.head.visible = !r.out && (!!r.dropping || mapView);
    e.head.position.set(hx, hy + 8, hz);
    e.streak.visible = !!r.dropping && !mapView;
    if (r.dropping) {
      // The tail points back along the fall: up, and against the glide.
      // (Your own tail is short and trails back along the flight: seen from behind, a long one stood up as a pillar.)
      tailDir.set(-r.dx * (r.glideV ?? TUNE.glideSpeed), Math.max(-120, Math.min(260, 60 - (r.swoop ?? 0))), -r.dz * (r.glideV ?? TUNE.glideSpeed)).normalize(); // along the real flight: steep in a dive, flat in the pull-out
      e.streak.quaternion.setFromUnitVectors(UP, tailDir);
      e.streak.position.set(hx, hy, hz);
      const mine = r === river && !intro0, wide = intro0 ? 110 : mine ? 22 : 26;
      e.streak.scale.set(wide, mine ? 260 : 1200, wide);
    }
    if (r.dropping) e.head.scale.set((intro0 ? 120 : 40) * big, (intro0 ? 120 : 40) * big, (intro0 ? 120 : 40) * big);
    else {
      // A pulse arriving swells the head for a moment.
      const sw = e.swellAt ? Math.max(0, 1 - (now - e.swellAt) / 700) * (e.swell ?? 0) : 0;
      e.head.scale.set(55 * r.size * big * (1 + sw), 30 * r.size * big * (1 + 1.6 * sw), 55 * r.size * big * (1 + sw));
    }
    const flowing = !r.dropping && !r.out && !mapView;
    e.surge.visible = flowing;
    if (flowing) {
      // Face the way the water actually moves (eased), not the raw heading.
      const vx = r.x - e.prev.x, vz = r.z - e.prev.z, vl = Math.hypot(vx, vz);
      if (vl > 0.5) { e.mx += (vx / vl - e.mx) * 0.2; e.mz += (vz / vl - e.mz) * 0.2; }
      const ml = Math.hypot(e.mx, e.mz) || 1;
      const s = r.size * (r.finished ? 1.4 : 1);
      // Gouge: the water rears up and draws back while it winds up, then
      // slams flat and long when the blow lands.
      const wind = 0; // (Gouge no longer winds up: it adds to the head at once)
      const slam = e.slamAt ? Math.max(0, 1 - (now - e.slamAt) / 450) : 0;
      const rear = wind * wind, quiver = wind > 0.6 ? Math.sin(now / 22) * 0.06 * wind : 0;
      const lift = r.boost > 0 ? Math.min(1, r.boost / 10) * (0.9 + 0.1 * Math.sin(now / 60)) : 0; // boosted: a tall standing wave
      const dash = r.surgeT >= 0 ? 1 : 0; // surging: long and low
      e.surge.position.set(hx - e.mx * 40 * s * rear, hy + 6 * s + 70 * s * rear * (1 - slam) + 40 * s * lift, hz - e.mz * 40 * s * rear);
      e.surge.scale.set(95 * s * (1 - 0.25 * rear + 0.35 * slam + quiver + 0.3 * lift - 0.15 * dash), 46 * s * (1 + 1.8 * rear - 0.5 * slam + 1.6 * lift - 0.3 * dash), 120 * s * (1 - 0.3 * rear + 0.8 * slam + 0.3 * lift + 1.2 * dash));
      e.surge.rotation.set(0, Math.atan2(e.mx / ml, e.mz / ml), 0);
    }
    updateSpray(e.spray, hx, hy, hz, e.mx, e.mz, 1 + (r.size - 1) * 2, Math.min(1, r.speed / 200), frameDt, flowing && !r.finished);    e.screen = isRacing(r) ? [hx, hy + 30 * r.size, hz] : null;
    e.ribbon.update(world, r, hx, hz, now / 1000);
    // A stuck river's water pools round its head, rising until it spills.
    if (r.filling && !r.dropping) {
      if (!e.pond) {
        e.pond = new THREE.Mesh(new THREE.CircleGeometry(1, 28).rotateX(-Math.PI / 2), new THREE.MeshLambertMaterial({ color: '#3fb6cf', transparent: true, opacity: 0.85 }));
        scene.add(e.pond);
      }
      const depth = Math.max(0, r.low - surfaceAt(world, r.x, r.z, r.idx));
      const rad = widthOf(r) * (0.8 + Math.min(2.5, depth / 6));
      e.pond.visible = true;
      e.pond.position.set(hx, r.low * VERT + 1, hz);
      e.pond.scale.set(rad, 1, rad);
    } else if (e.pond) e.pond.visible = false;
    // Nothing stands in the water: clear trees and boulders along each new stretch.
    while ((e.cleared ?? 0) < r.path.length) {
      const q = r.path[e.cleared ?? 0];
      clearAround(crags ? [rocks, crags] : [rocks], terrain, q.x, q.z, q.w * 0.7); // trees fall only where the game knocks them down
      e.cleared = (e.cleared ?? 0) + 1;
    }
    if (r === focus) { fx = hx; fz = hz; fy = hy; }
  }

  placeTags();
  placeLakeTags();
  placeCloudTags();
  pulseLava(lava, now / 1000);
  updateSpills(now / 1000);
  updateWaves();
  updateWeather(now / 1000);
  updateSkyClouds();
  updateLane();
  followStorm();
  tickWater([sea, lakesMesh, ...entries.map((e) => e.surge), ...waveMeshes], now / 1000);
  showMarker(now, fx, fy, fz);
  showDownhill(now);
  showFlow(now);
  showStick();
  watchCourse();
  const intro = now < introUntil && !mapView && !!river?.dropping;
  document.body.classList.toggle('intro', intro);
  updateMapLines(now);
  // Changing view (map, a lesson, the drop, landing, spectating someone else,
  // the finish) is a hard CUT, never a camera flight across the island: the
  // new shot starts already in place (owner: "none of that weird zooming
  // around"; Brain FILM kernel: a view swap is a cut). Within a view the
  // camera still eases as it follows.
  const camMode = mapView ? 'map' : intro ? 'intro'
    : `${focus.dropping ? 'drop' : focus.finished ? 'done' : 'chase'}:${focus.id}`;
  const cut = camMode !== lastCamMode;
  lastCamMode = camMode;
  tickSlideFx(now);
  // The altimeter is only drawn by the falling camera below; every other view hides it (it stayed on, frozen at the
  // landing height, through the whole race and the results).
  if (camMode.slice(0, 4) !== 'drop' || freeCam || lesson) altEl.hidden = true;
  if (freeCam) updateFreeCam(frameDt, now);
  else if (lesson && !mapView) {
    // A lesson holds the view where it was. Shown its spot, the camera flies there (high and to the south of
    // it, looking down on it) and, on the next press, back to the held view; then the race carries on.
    lesson.home ??= { pos: camera.position.clone(), look: camTarget.clone() };
    if (lesson.phase !== 'read') {
      const g = surfaceAt(world, lesson.x, lesson.z) * VERT, f = lesson.far ?? 1;
      const spot = new THREE.Vector3(lesson.x + 700 * f, g + 1500 * f, lesson.z + 1700 * f), at = new THREE.Vector3(lesson.x, g, lesson.z);
      const out = lesson.phase === 'show', t = Math.min(1, (performance.now() - lesson.shownAt) / (out ? lesson.ms : lesson.ms * 0.7));
      const k = t * t * (3 - 2 * t), u = out ? k : 1 - k; // eased; u: 0 at the held view, 1 over the spot
      if (out) lesson.reach = u; // a press before it arrives flies home from wherever it got to
      const w = out ? u : (lesson.reach ?? 1) * (1 - k);
      camera.position.lerpVectors(lesson.home.pos, spot, w);
      camera.lookAt(camLook.lerpVectors(lesson.home.look, at, w));
      if (!out && t >= 1) nextLesson(); // home again: the race resumes (or the next card shows, from this same view)
    }
  } else if (mapView) {
    controls.update();
  } else if (intro) {
    // The opening shot: high behind the comets as they come in over the far
    // side of the mountains, looking ahead along their path to the peaks and
    // the slope beyond. It closes in on the pack, then the chase view takes over.
    const top = spawnBand(world).top, n = terrain.size;
    const tx = ((top % n) / (n - 1) - 0.5) * W, tz = (Math.floor(top / n) / (n - 1) - 0.5) * W, th = terrain.height[top] * VERT;
    const ax = terrain.axis.x, az = terrain.axis.y; // down the slope
    const t = 1 - (introUntil - now) / ((TUNE.dropCalm / TICK_HZ) * 1000), run = TUNE.cometRun * TUNE.glideSpeed * TUNE.dropTicks / TICK_HZ * (world.dropScale ?? 1);
    if (isSummit(world)) {
      // Summit Rush: from low on the mountain's flank, looking up at the comets raining onto the peak (the trailer's shot).
      const px = terrain.centre.x, pz = terrain.centre.z, d = 16000 - 5000 * t, a = 0.6 + 0.25 * t;
      const cx = px + Math.cos(a) * d, cz = pz + Math.sin(a) * d;
      camera.position.set(cx, surfaceAt(world, cx, cz) * VERT + 900, cz);
      camera.lookAt(px, th + 2200 - 1200 * t, pz);
    } else {
      const back = run + 5000 - 3500 * t, above = skyY() + TUNE.dropAlt + 2600 - 1600 * t;
      camera.position.set(tx - ax * back, above, tz - az * back);
      camera.lookAt(tx + ax * 2000, th, tz + az * 2000);
    }
    camTarget.set(tx, th, tz);
  } else if (focus.dropping) {
    // Falling: a comet chase. Behind the drop and a little above it, always
    // looking down the slope (it never turns with the drop: no yaw, Brain T182),
    // so the clouds ahead sit at their true height beside you and the ground
    // shadows (yours and theirs) show where you are over it.
    // It turns with the drop again, so steering reads, but never faster than
    // 52 deg/s, matched to how fast a drop turns (Brain T182: visually induced sickness peaks at 60 deg/s).
    if (cut) camDir.set(focus.dx, focus.dz).normalize();
    else {
      const ang = Math.atan2(camDir.x * focus.dz - camDir.y * focus.dx, camDir.x * focus.dx + camDir.y * focus.dz);
      const turn = Math.sign(ang) * Math.min(Math.abs(ang) * (1 - Math.exp(-frameDt * 6)), 0.91 * frameDt); // up to 52 deg/s: as fast as a drop turns, under T182's 60
      camDir.rotateAround(new THREE.Vector2(0, 0), turn).normalize();
      dbg.dropYawRate = Math.max(dbg.dropYawRate ?? 0, Math.abs(turn) / Math.max(frameDt, 1e-3));
    }
    const ax = camDir.x, az = camDir.y, back = 800, up = 280; // close behind: the ground and the clouds rush past
    const k = cut ? 1 : 1 - Math.exp(-frameDt * 4);
    // Descending tilts the view down at the ground (owner, 2026-11-13), on every device: it follows the
    // sim's own dive, so keys, sticks and the phone's DIVE button all do it. The left stick's up / down
    // tilts it by hand on a pad, over that. Let go and it eases back.
    const stickTilt = input.tilt(), tiltIn = cut ? 0 : stickTilt || Math.max(-0.85, Math.min(0.35, (focus.swoop ?? 0) / 140)); // nose down into the dive, up through the pull-out
    camTilt += (tiltIn - camTilt) * (1 - Math.exp(-frameDt * (tiltIn ? 4 : 2.5)));
    camera.position.lerp(new THREE.Vector3(fx - ax * back, fy + up, fz - az * back), k);
    camTarget.lerp(new THREE.Vector3(fx + ax * 900, fy - 220 + camTilt * (camTilt > 0 ? 700 : 900), fz + az * 900), k);
    camera.lookAt(camLook.copy(camTarget));
    camYaw = 0;
    showAltimeter();
    // A bump jolts the view.
    const jolt = gougeShakeAt ? Math.max(0, 1 - (now - gougeShakeAt) / 500) : 0;
    if (jolt > 0 && settings.shake) { camera.position.x += (Math.random() - 0.5) * 90 * jolt; camera.position.y += (Math.random() - 0.5) * 60 * jolt; }
    if (Math.abs(camera.fov - baseFov) > 0.05) { camera.fov += (baseFov - camera.fov) * k; camera.updateProjectionMatrix(); }
  } else {
    // Chase camera: behind the water's MOTION, and it must never fight the player (Brain flood#E13).
    // It follows where the head has actually gone over the last 2 s (not its heading, which the
    // player and gravity tug every tick, and which the water often isn't flowing along at all),
    // ignores small changes, turns at a capped rate, and only its height reacts quickly (up fast,
    // down slowly, so it doesn't bob).
    // Right stick swings the camera round; let go and it eases back behind.
    // Right stick (once landed): sideways looks up to 30 degrees left or right
    // and drifts back to centre when let go; up raises the camera and tilts it
    // down for a look far ahead.
    const look = input.look(), riseIn = focus.dropping ? 0 : input.rise(); // landed only: falling, the right stick tilts the view instead (no raise on top)
    const yawWant = look * 0.52;
    camYaw += (yawWant - camYaw) * (1 - Math.exp(-frameDt * (look ? 5 : 2.5)));
    camRise += (riseIn - camRise) * (1 - Math.exp(-frameDt * (riseIn > camRise ? 4 : 3)));
    // Falling, the camera swings with every turn so aiming reads at once.
    const falling = !!focus.dropping;
    // Reaching the sea, it rises high over the surf, as in the trailer's ending.
    const done = !!focus.finished;
    trackHead(focus, world.tick, cut);
    if (cut) { const course = courseOf(focus, fx, fz, done ? 400 : 150); camDir.set(course.x, course.y).normalize(); camYaw = 0; } // a new shot starts behind the river
    const off = (v) => (v ? Math.atan2(camDir.x * v.y - camDir.y * v.x, camDir.x * v.x + camDir.y * v.y) : 0);
    // Two readings of the motion. Over 2 s is the course: a wiggle on the stick (left, right, left)
    // cancels out inside it, so the view doesn't swing under the player's own corrections (E13's
    // test: alternate left/right every second; the old instantaneous-heading camera reversed 24
    // times in 20 s). Over 1 s is where the water is going right now.
    const ang = off(motionOver(2 * TICK_HZ)), lag = off(motionOver(TICK_HZ));
    // Never faster than 55 deg/s: under the 60 deg/s where view yaw sickens (Brain MOTION/camera
    // kernel "budget-the-view-yaw-rate"), and as fast as a phone turns a starting river (0.8 x 69
    // deg/s; Brain flood#E148: match the camera's turn limit to the thing it follows).
    const CAP = 0.96 * frameDt;
    const DEAD = falling ? 0 : 0.14; // ~8 degrees on the ground (was 12, with a 1.2/s ease and no limit: the view sat 76-90 degrees off the motion 4 s after a held turn)
    const LIMIT = 0.61; // ~35 degrees
    let turn = 0;
    // Easing alone lets the subject leave the frame (Brain sandbox-combined-brain-viz-growth#E14),
    // so it is paired with a limit: more than 35 degrees off the water's present motion, the view
    // turns back at the full rate, not waiting for the 2 s course to catch up. The limit is against
    // the motion, never the heading, and is itself rate-capped: the water can swing 120 degrees in
    // a few ticks when it gives up a climb, and snapping the view after it would be a whip-pan.
    if (Math.abs(lag) > LIMIT) turn = Math.sign(lag) * Math.min(Math.abs(lag) - LIMIT, CAP);
    else if (Math.abs(ang) > DEAD) turn = Math.sign(ang) * Math.min((Math.abs(ang) - DEAD) * (1 - Math.exp(-frameDt * (falling ? 6 : 4))), CAP);
    if (turn) camDir.rotateAround(new THREE.Vector2(0, 0), turn).normalize();
    const view = camDir.clone().rotateAround(new THREE.Vector2(0, 0), camYaw);
    // Low and close behind the surge, like the trailer; it pulls back as the
    // river grows, and sits high while falling.
    const sz = focus.size ?? 1;
    // Pulls back only a little as the river grows, so a big river fills more
    // of the screen and the ground rushes past faster.
    // On the ground it sits low (about 10 degrees down) so the land recedes to the horizon.
    // (Closer than it was, 1.2 km: the ground near the river now slides past fast enough to read as speed.)
    // Summit Rush sits down among the water (docs/summit-rush.md): about 150 m behind and 40 m up, kept clear
    // of the ground by a smaller margin; the ski race keeps its high chase.
    const low = isSummit(world) && !falling && !done;
    const back = (falling ? 1300 : done ? 700 : low ? 200 + 30 * sz : 330 + 40 * sz) + 900 * camRise, up = (falling ? 1100 : done ? 2600 : low ? (55 + 12 * sz) * VERT : 110 + 25 * sz) + 2400 * camRise;
    const want = new THREE.Vector3(fx - view.x * back, Math.max(fy, 0) + up, fz - view.y * back);
    // Stay above the ground along the whole sightline, not just at the camera.
    for (let f = 0.25; f <= 1; f += 0.25) {
      const g = surfaceAt(world, fx - view.x * back * f, fz - view.y * back * f) * VERT;
      want.y = Math.max(want.y, g + (low ? 15 + 25 * f : 45 + 70 * f) * (low ? VERT : 1));
    }
    const kXZ = cut ? 1 : 1 - Math.exp(-frameDt * 5);
    camera.position.x += (want.x - camera.position.x) * kXZ;
    camera.position.z += (want.z - camera.position.z) * kXZ;
    const kY = cut ? 1 : 1 - Math.exp(-frameDt * (want.y > camera.position.y ? 3 : 0.6));
    camera.position.y += (want.y - camera.position.y) * kY;
    camera.position.y = Math.max(camera.position.y, surfaceAt(world, camera.position.x, camera.position.z) * VERT + (low ? 12 * VERT : 150));
    const ahead = (falling ? 600 : done ? 2200 : low ? 260 + 40 * sz : 420 + 60 * sz) + 2600 * camRise;
    camTarget.lerp(new THREE.Vector3(fx + view.x * ahead, fy, fz + view.y * ahead), cut ? 1 : 1 - Math.exp(-frameDt * 6));
    camera.lookAt(camLook.copy(camTarget));
    // Summit Rush, down among the water: the fine ground covers what the camera sees close up (1 km ahead of it,
    // so from just behind the camera to 2 km out). Moved when the view has gone 150 m from its middle, rebuilt
    // when a channel or lake under it changes, at most about three times a second.
    if (detail) {
      if (low && !mapView) {
        const fl = Math.hypot(camTarget.x - camera.position.x, camTarget.z - camera.position.z) || 1;
        const px = camera.position.x + ((camTarget.x - camera.position.x) / fl) * 1000, pz = camera.position.z + ((camTarget.z - camera.position.z) / fl) * 1000;
        const at = detail.userData.at, far = !at || Math.hypot(px - at.x, pz - at.z) > 150;
        if (far || (detailStale && now - detailAt > 300)) { placeDetailPatch(detail, terrainMesh, far || !at ? px : at.x, far || !at ? pz : at.z, world.carve); detailStale = false; detailAt = now; }
      } else hideDetailPatch(detail, terrainMesh);
    }
    // Trees standing between the camera and the head fade out (not while falling or finished).
    treeFade.cam.value.copy(camera.position);
    treeFade.focus.value.set(fx, fy + 30, fz);
    treeFade.radius.value = falling || done ? 0 : 220 + 60 * sz;
    // Power: the view widens with speed, and a big, fast river shakes it.
    const fast = falling || done ? 0 : Math.min(1, (focus.speed ?? 0) / 260);
    const fov = baseFov * (1 + (low ? 0.15 : 0.22) * fast); // low down, a smaller widening: about 10 degrees
    if (Math.abs(camera.fov - fov) > 0.05) { camera.fov += (fov - camera.fov) * (cut ? 1 : 1 - Math.exp(-frameDt * 3)); camera.updateProjectionMatrix(); }
    const jolt = gougeShakeAt ? Math.max(0, 1 - (now - gougeShakeAt) / 500) : 0;
    const shake = falling || done ? 0 : Math.max(Math.min(18, 14 * Math.max(0, sz - 1) * fast + 3 * fast * fast), 45 * jolt * jolt);
    if (shake > 0.5 && settings.shake) {
      camera.position.x += (Math.random() - 0.5) * shake;
      camera.position.y += (Math.random() - 0.5) * shake;
      camera.position.z += (Math.random() - 0.5) * shake;
    }
  }

  const table = standings(world);
  const alive = world.rivers.filter(isRacing).length;
  const me = river ?? focus;
  const place = table.indexOf(me) + 1;
  // Trailer HUD: big rank (#4/12), km to sea, litres.
  // Falling, a place means nothing yet (you are last until you land): show who has landed instead.
  const landed = world.rivers.filter((r) => !r.dropping).length;
  const rankHtml = !river ? `<small>SPECTATING</small><em>${alive} flowing</em>`
    : river.dropping ? `<small>IN THE SKY</small><em>${landed} of ${world.rivers.length} landed</em>`
    : `#${place}<small>/${world.rivers.length}</small><em>${alive} flowing</em>`;
  if (hud.rank.innerHTML !== rankHtml) hud.rank.innerHTML = rankHtml;
  hud.rank.className = !river || river.dropping ? '' : place === 1 ? 'top' : place <= 4 ? 'mid' : 'low';
  document.body.classList.toggle('falling', !!river?.dropping); // the footer's race controls hide while falling
  const toSea = world.toBeach[cellIndex(terrain, focus.x, focus.z)];
  const distHtml = focus !== river ? `<small>WATCHING</small> ${escapeHtml(nameOf(focus))}`
    : river.dropping ? `FALLING<small> · ${Math.ceil(river.dropping / TICK_HZ)} S</small>`
    : toSea >= 1e8 ? `<small>FIND A WAY DOWN</small>` : `${(toSea / 1000).toFixed(2)}<small> KM TO THE ${isSummit(world) ? 'SEA' : 'BEACH'}</small>`;
  if (hud.dist.innerHTML !== distHtml) hud.dist.innerHTML = distHtml;
  const secs = (river?.finished ? river.finishTick : world.tick) / TICK_HZ;
  hud.time.textContent = fmtTime(secs);
  hud.litres.textContent = fmtL(me.volume);
  // The water network feeding you: lakes through your outlets, rivers you cut into.
  const feeds = me.via.size;
  let tribs = 0;
  for (const j of world.junctions.values()) if (j.to === me) tribs++;
  const fedBy = [feeds && `${feeds} lake${feeds === 1 ? '' : 's'}`, tribs && `${tribs} river${tribs === 1 ? '' : 's'}`].filter(Boolean).join(' + ');
  const basin = me.inLake;
  if (!wetSaid && !me.dropping && me.wet > 0.3) { wetSaid = true; showPop('WET BED — a rival\'s fresh channel runs fast, but riding it leaks your water to them'); }
  hud.depth.textContent = me.dropping ? (me.dashT > 0 ? 'DASHING' : world.tick >= (me.dashAt ?? 0) ? 'dash ready' : `dash in ${Math.ceil((me.dashAt - world.tick) / TICK_HZ)} s`) // no controls text on screen (owner, 2026-11-30)
    : basin >= 0
    ? `pouring into the lake · ${Math.floor(100 * world.lakeVol[basin] / world.lakeCap[basin])}% full` + (world.lakeVol[basin] > world.lakeCap[basin] ? ' · overflowing' : '')
    : finishLeft() !== null && isRacing(me) ? `${nameOf(world.rivers.find((r) => r.finished && r.finishTick === firstFinish()))} reached the sea · ${finishLeft()} s left to get there`
    : me.inLake >= 0 && heatGap(me) < 0 ? 'the heat front is drying this lake'
    : `pouring ${fmtL(dischargeOf(me) * TICK_HZ + me.inflow * TICK_HZ)}/s · head ${headOf(me).toFixed(1)} m · cutting ${me.depth.toFixed(1)} m` + (fedBy ? ` · fed by ${fedBy}` : '') + (me.wet > 0.05 ? ` · wet bed +${Math.round(TUNE.wetBoost * me.wet * 100)}%` : '');
  updateSkill();
  // In a rival's live channel: say once that it's slower, not a slipstream
  // (Brain: following the leader finished 8 of 24 against 20 of 24).
  if (river && isRacing(river) && !river.dropping) {
    const k = cellIndex(terrain, river.x, river.z), o = world.owner[k];
    if (o >= 0 && o !== river.idx && isLive(world, k)) caption('draft', `In ${escapeHtml(nameOf(world.rivers[o]))}'s channel: <b>their water drags at you</b>, it's no slipstream`);
  }
  watchCaptions(now, place);
  tugFeedback(now);
  if (river && !isRacing(river) && !endShown && (!river.finished || world.tick - river.finishTick > 3 * TICK_HZ)) {
    endShown = true;
    showResults(table, false);
  }
  const over = mode === 'solo' ? raceOver : endTable && nextFrame >= frames.length;
  if (over && !finalShown) {
    finalShown = true;
    showResults(table, true);
  }
  audio.update(Math.min(1, (river?.speed ?? 0) / 220), !!river && isRacing(river) && !river.dropping, river?.size ?? 1, river?.dropping ? river.dropping / TUNE.dropTicks : 0);

  const hazeView = river ?? focus;
  hazeFor(hazeView?.dropping && !mapView ? hazeView.alt ?? 0 : 0, frameDt);
  renderer.render(scene, camera);
  if (river && isRacing(river)) fb?.frame(frameDt);
  dbg.frames++;
  dbg.calls = renderer.info.render.calls;
  if (dbg.frames === 2) dbg.ready = true;
});

Object.assign(dbg, {
  renderer, scene, camera, audio,
  nameOf: (id) => names[id] ?? id, // display name for a river id (rivals have names in solo)
  riverFingerprint: () => riverFingerprint(world),
  newRun,
  fb,
});

// Start: ?seed / ?solo / ?bots go straight to a solo race, ?online joins the server,
// otherwise show the menu.
const splash = document.getElementById('splash');
// The studio card shows from page load (over the load itself); a direct start skips it.
const studio = document.getElementById('studio');
if (params.has('online') || params.has('seed') || params.has('solo') || params.has('bots')) studio.hidden = true;
let splashLeftAt = -1e9;
function leaveSplash() {
  // Nothing goes through until the studio card has faded all the way out (owner, 2026-11-11).
  if (splash.hidden || !studio.hidden) return;
  goLandscape(); // a key or mouse press is the gesture fullscreen needs (a finger only on lift: the menu taps retry)
  splash.hidden = true;
  splashLeftAt = performance.now();
  audio.music();
  hud.menu.hidden = false;
  // New players land on the Tutorial; anyone who has played lands on Play solo.
  let played = false;
  try { played = localStorage.getItem('flood.coached') === '1'; } catch { /* no storage */ }
  const first = document.getElementById(played ? 'play-solo' : 'play-tutorial');
  first.focus(); markSel(first);
}
const nameBox = document.getElementById('name');
try { nameBox.value = localStorage.getItem('flood.name') ?? ''; } catch { /* no storage */ }
const pickName = () => {
  const n = nameBox.value.trim().slice(0, 12);
  try { localStorage.setItem('flood.name', n); } catch { /* no storage */ }
  return n;
};
// The selected menu button is marked by a class, not :focus, so it shows even
// when the window itself isn't focused (a pad user who never clicked).
const markSel = (el) => { for (const b of hud.menu.querySelectorAll('button')) b.classList.toggle('sel', b === el); };
hud.menu.addEventListener('focusin', (e) => { if (e.target.tagName === 'BUTTON') markSel(e.target); });
hud.menu.addEventListener('mouseover', (e) => { if (e.target.tagName === 'BUTTON') e.target.focus(); });
// Arrow keys move through the menu too (the pad's D-pad already does).
addEventListener('keydown', (e) => {
  if (hud.menu.hidden || (e.code !== 'ArrowUp' && e.code !== 'ArrowDown')) return;
  const btns = [...hud.menu.querySelectorAll('button:not([hidden])')];
  const i = btns.indexOf(document.activeElement);
  btns[i < 0 ? 0 : (i + (e.code === 'ArrowDown' ? 1 : btns.length - 1)) % btns.length].focus();
  e.preventDefault();
});
const fresh = () => performance.now() - splashLeftAt < 500; // the press that left the splash
const riversBtn = document.getElementById('rivers');
const showRivers = () => { riversBtn.textContent = `Rivers: ${riversWanted}${riversWanted === 12 ? ' · easy' : ''}`; };
showRivers();
riversBtn.onclick = () => {
  if (fresh()) return; // the tap that left the splash lands here on a phone: it changed the field to 30 unasked
  riversWanted = RIVER_STEPS[(RIVER_STEPS.indexOf(riversWanted) + 1) % RIVER_STEPS.length];
  try { localStorage.setItem('flood.rivers', String(riversWanted)); } catch { /* no storage */ }
  showRivers();
};
const courseBtn = document.getElementById('course');
const showCourse = () => { courseBtn.textContent = `Course: ${COURSES.find(([k]) => k === courseWanted)[1]}`; };
showCourse();
courseBtn.onclick = () => {
  if (fresh()) return;
  courseWanted = COURSES[(COURSES.findIndex(([k]) => k === courseWanted) + 1) % COURSES.length][0];
  try { localStorage.setItem('flood.course', courseWanted); } catch { /* no storage */ }
  showCourse();
};
document.getElementById('play-solo').onclick = () => {
  if (fresh()) return; goLandscape(); tutorial = false; trainingCourse = null; hud.menu.hidden = true; newRun(); };
document.getElementById('play-slide').onclick = () => {
  if (fresh()) return; goLandscape(); tutorial = false; trainingCourse = 'slide'; hud.menu.hidden = true; newRun(); };
document.getElementById('play-tutorial').onclick = () => {
  if (fresh()) return; goLandscape(); tutorial = true; trainingCourse = null; hud.menu.hidden = true; newTutorial(); };
document.getElementById('play-online').onclick = () => { if (fresh()) return; hud.menu.hidden = true; goOnline(pickName()); };
if (params.has('online')) { hud.menu.hidden = true; goOnline(params.get('name') ?? ''); }
else if (params.has('seed') || params.has('solo') || params.has('bots')) { hud.menu.hidden = true; newRun(); }
else {
  // Splash first: the press that leaves it starts the music, then the menu.
  useIsland(1 + Math.floor(Math.random() * 1_000_000));
  camera.position.set(W * 0.45, W * 0.6, W * 0.7); camera.lookAt(0, 0, 0);
  splash.hidden = false;
  // The studio card plays over it first; presses wait until it has faded out. It shows from the
  // HTML (Brain flood#E116), so its fade may already be over by the time this runs.
  const studioDone = () => { studio.hidden = true; };
  if (getComputedStyle(studio).visibility === 'hidden') studioDone();
  studio.addEventListener('animationend', studioDone);
  setTimeout(studioDone, 3200); // cleanup, if the animation event never comes
  for (const ev of ['keydown', 'pointerdown']) addEventListener(ev, leaveSplash);
}
// Live getters (Object.assign would copy today's values, not the getters).
Object.defineProperties(dbg, {
  world: { get: () => world },
  river: { get: () => river },
  focus: { get: () => focus },
  camYaw: { get: () => camYaw },
  camRise: { get: () => camRise },
  camTilt: { get: () => camTilt },
  padTilt: { get: () => input.tilt() },
  crossMarks: { get: () => crossMarks },
  cam: { get: () => ({ x: camera.position.x, y: camera.position.y, z: camera.position.z, tx: camTarget.x, ty: camTarget.y, tz: camTarget.z, fov: camera.fov }) },
});
