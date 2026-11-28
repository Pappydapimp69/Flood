# Four river mechanics (2026-11-28)

The owner asked how to make the ski slope more exciting. Forks don't fit this map design, and neither does a gap
readout; these four ideas, taken from how real rivers behave, were approved and built. Each works through the one
control a river has, its route, and none needs a fixed place on the map. Every litre still comes from a real
volume and goes into a real one: rides come out of a wave, captured water is the rival's own flow, and silt is
ground, not water.

| Mechanic | Rule (`TUNE` in `src/shared/river.js`) | Source it rests on |
|---|---|---|
| **Wet beds** | A rival's channel dug within `wetTicks` (10 s) is wet: a head in it runs up to `wetBoost` (15%) faster, fading as it dries. Riding it still leaks 4% a second to its owner, and a deeper owner still drains you. | Manning's formula: velocity falls with the channel's roughness coefficient *n* ([Manning formula](https://en.wikipedia.org/wiki/Manning_formula), "Gauckler–Manning coefficient"). A worn wet bed is smoother than fresh ground. A game reading, not a model. |
| **Silt** | A river carries `siltKeep` (8%) of the ground it digs. Its capacity goes with speed squared (`siltCarry`, `siltSpeed`). Slowing below its load, it drops the excess as a bar up to `siltBar` (6 m) across its own channel `siltBack` path points behind the head. None in lakes, the sea or the summit's rock. | Sedimentation is caused by flow deceleration, erosion by acceleration ([Hjulström curve](https://en.wikipedia.org/wiki/Hjulstr%C3%B6m_curve), "Criticism"). Deposition on the inside of bends is flagged there as a fallacy ([Point bar](https://en.wikipedia.org/wiki/Point_bar)), so bars form where a river slows, not at bends. |
| **River capture** | A cut through a rival's channel by a river 2.5x as deep (`captureLead` 1.5) takes `captureShare` (60%) of the rival's flow from its source for `captureTicks` (30 s), and a river whose capture just ended can't be captured again for 30 s (patched 2026-11-28: at 100% for 60 s the weakest tenth of rivers got 34% less pulse water); a plain junction shares part of it for 15 s. The captured river takes it back early by cutting across its captor's channel anywhere, at any depth. | A drainage diverted from its own bed into a neighbour's ([Stream capture](https://en.wikipedia.org/wiki/Stream_capture)); the loser is the "beheaded" stream. |
| **Lake cascades** | Gouging out of a lake (Gouge running as you leave) breaks its bank: half its water runs down its spill path as a wave at 150 m/s. Rivers within 450 m of the front ride it (up to 75k L out of the wave, carried at 1.3x top speed for 3 s). The rest pours into the next lake down, which breaks too if that overfills it by 25%, releasing only what overfills it, at most 3 in a row. Each lake breaks once a race. | Lakes in series failing one after another, a "domino effect" amplifying the flood ([Khadka et al. 2026, NHESS 26, 4131](https://nhess.copernicus.org/articles/26/4131/2026/nhess-26-4131-2026.html), introduction). |

## Pressure test (ZaneGPT), and what the measurements changed
- **Following becomes a train behind the leader.** Riding leaks 4% a second and silt bars sit on the leader's own
  channel. Measured: 5% of the race (median) is spent on a wet bed, so there's no train.
- **Capture "for good" lets the deep get deeper.** First build: 59 captures in two races and no recapture, because
  the captured river is shallower by definition and can never cut back deeper. Knockouts went from about 2 to 5 a
  race. Changed to 60 s, 2.5x deeper, and a way back at any depth: knockouts back to 3 a race on those islands, with
  recaptures happening.
- **Capture needs the cut well behind the head.** Cuts land a median 81 m behind the rival's head, so a 400 m rule
  never fired. Dropped.
- **Cascades become noise.** With Surge also breaking banks, bots broke 15-46 lakes a race. Gouge only, plus
  every broken lake releasing half its water, chained 25 lakes from one gouge. Now Gouge only, a domino releases
  only what overfills it, at most 3 in a row: about 4 breaks a race.
- **A mechanic only bots never use is dead.** Bots follow fresh beds (`TUNE_BOT.wet`). Bold bots (aggression over
  0.7) gouge out of an unbroken lake. Captures come from their existing hunt for shallower channels. Silt needs no
  decision.
- **Silt traps rivers.** Bars are capped at 6 m and are dug through like any ground. Ponding didn't rise (34-38 a
  race against 42 without silt on island 3).

## Measured (20 bots, ski, islands 3 8 13 21 34 55; `tools/bot-race.mjs --drop` and an engagement survey)

| | Before | All four |
|---|---|---|
| Longest quiet stretch per river (median / p90) | 15 s / 29 s | 13 s / 22 s |
| Events per minute per river (median) | 19.5 | 27.1 (silt drops count; without them about 22) |
| First third of the race, events | 1426 | 2230 |
| Rival within 400 m (median share of race) | 12% | 13% |
| Bottom half at mid-race finishing top half | 22 / 59 | 21 / 60 |
| Gouge used (6 races) | 2 | 15 |
| Captures / recaptures (6 races) | – | 91 / 13 |
| Lake breaks / wave rides (6 races) | – | 25 / 17 |
| Seconds on a silt bar over 2 m per river (median / p90) | – | 1 / 5 |
| Finishers / knockouts per race | 15 / 3.3 | 14.2 / 3.7 |

These are bots. Silt barely touches followers in bot races (a second or two on a bar); whether it matters to
players is for the alpha reports. Tests: `tests/unit/rivermechanics.test.mjs`. Each fails with its mechanic
broken: no boost, silt from nothing, wave water from nothing, capture taking only a share.
