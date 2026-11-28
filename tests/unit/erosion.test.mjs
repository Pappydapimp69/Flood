import test from 'node:test';
import assert from 'node:assert/strict';
import { generateIsland, downhill, fingerprint, SEA_LEVEL } from '../../src/shared/terrain.js';

// Plan P1 / GPTBS T184: the stream-power pass is opt-in and must keep every guarantee
// the noise island gives (determinism, drainage to the sea, the designed summits).
const plain = generateIsland(4), eroded = generateIsland(4, { erode: true });

test('erosion is off by default and the default island is unchanged by it', () => {
  assert.equal(plain.eroded, false);
  assert.equal(fingerprint(generateIsland(4, { erode: false })), fingerprint(plain));
  assert.notEqual(fingerprint(eroded), fingerprint(plain));
});

test('an eroded island is deterministic', () => {
  assert.equal(fingerprint(generateIsland(4, { erode: true })), fingerprint(eroded));
});

test('every land cell of an eroded island still drains to the sea', () => {
  const n = eroded.size;
  for (let i = 0; i < n * n; i += 97) {
    let k = i, steps = 0;
    while (eroded.filled[k] > SEA_LEVEL) {
      k = downhill(eroded, k);
      assert.ok(k >= 0, `cell ${i} has no way down at step ${steps}`);
      assert.ok(++steps < n * 4, `cell ${i} loops`);
    }
  }
});

test('erosion only lowers land and leaves the summits standing', () => {
  let lowered = 0;
  for (let i = 0; i < eroded.height.length; i++) {
    assert.ok(eroded.height[i] <= plain.height[i] + 1e-3, `cell ${i} rose`);
    if (eroded.height[i] < plain.height[i] - 1) lowered++;
  }
  assert.ok(lowered > 1000, `only ${lowered} cells lowered by more than 1 m`);
  assert.deepEqual(eroded.summits, plain.summits);
  for (const k of eroded.summits) assert.ok(plain.height[k] - eroded.height[k] < 5, 'a summit was cut down');
});
