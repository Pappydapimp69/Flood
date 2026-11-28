# ADR 0004 — Stream-power erosion is built, measured, and off by default

Status: accepted (orphan plan P1). Bears on GPTBS/Brain tension T184 (uneroded noise slopes vs a
stream-power-eroded island), which stays **open for the owner**.

## Decision
- `generateIsland(seed, { erode: true })` runs a stream-power pass (dh/dt = −K·A^0.5·S,
  implicit, downstream-first, FastScape style; Braun & Willett 2013, Cordonnier et al. 2016) over
  the filled surface, routing on four-way steps, then spreads the lowering over neighbouring
  cells (blur ×2) and fades it out over the summit cones. `ERODE = { iters 30, kdt 0.12, blur 2 }`.
- Off by default. Solo: `?erode`. Online: `FLOOD_ERODE=1 npm run server` (the start message
  carries `erode`, so clients build the same island).

## Evidence (`node tools/erosion-bench.mjs 4,7,10,13,16,19,22,25 12`, 8 islands × 12 bots)
| median | noise | eroded |
|---|---|---|
| Flint concavity θ (real rivers 0.4–0.6) | 0.05 | 0.30 |
| winner time | 212 s | 285 s |
| median finish | 398 s | 623 s |
| finishers within 900 s (of 12) | 12 | 9 |
| head speed, high ground | 149 m/s | 225 m/s |
| head speed, low ground | 155 m/s | 107 m/s |
| generation time (Node, this container) | 0.17 s | 1.9 s |

The eroded island does what T184 predicted: steep, fast headwaters and a slower lowland trunk
(−31%), races ~55% longer, and a quarter of the field still racing at 15 minutes. It also costs
~1.7 s more to build each island on every client.

## What did not work (kept so it isn't re-walked)
- Eight-way routing carved one-cell gorges that stepped diagonally; bilinear sampling reads the
  two banks as a ridge across them and a river pooled for 100+ s. Four-way routing fixed it.
- Unblurred erosion still trapped the 300 m-wide river in 100 m gorges; blur fixed it at the cost
  of concavity (θ 0.43 → 0.30).
- Stronger erosion (40 iterations, kdt 0.2) reached θ 1.2 but flattened the lowland to S ≈ 0.0001.

## Would change it
The owner choosing T184's eroded pole; then retune river speed on low slopes (`flatSlope`, base
glide) so the lower river does not halve the pace, and move generation off the main thread.
