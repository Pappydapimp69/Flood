# Flood (orphan rebuild) — plan from the concept video

Source: a 20.7 s portrait screen recording of the concept trailer "Playing as a River in a Battle
Royale" (@bonkbureau_yt, outro: "making trailers for games i wish existed"). It is a trailer for a
game that does not exist, so this plan takes its mechanics and genre, not its art, names or footage.
No frames are committed here; timestamps below point into the recording.

How this plan was made: frames read in three passes (1 fps contact sheet → 4 fps timestamped
sheets per segment → full-resolution pairs where something was unclear), each element checked
against GPTBS (`recall --project Flood`), primary sources read where GPTBS had no outside
evidence, and the decisions already recorded on Flood's own branch (`ccr-c6f738fe-v1y2c4`:
`docs/milestones.md` M1–M19, `docs/adr/0001-0003`) carried in rather than re-walked.

---

## 1. What the video shows

Observations only; interpretations are marked *(reading)*.

| Time | Caption | What is on screen |
|---|---|---|
| 0.0–1.9 s | EVERY STREAM IS A PLAYER | Aerial over an alpine range. Long coloured ribbons (pink, cyan, white, yellow) fall from the sky to the ground. Player names are pinned to ground points by leader lines. |
| 2.0–3.0 s | THE GOAL? BE THE FIRST TO THE SEA | A turquoise ball of water with a radial pattern flies through a rock arch toward the camera. |
| 3.25–5.25 s | — | The ball stretches into a stream and lands on rock. A pool forms, spreads, and becomes a churning river head running at the camera. Another (yellow) stream lands behind it. |
| 5.5–7.75 s | — | The camera pulls straight up into a map. Dozens of thin route lines, one colour per player, then the whole island and sea. Two routes already reach the coast (pink west, purple east), each with a blob at the mouth. |
| 8.0–10.0 s | PLAN YOUR ROUTE WELL OR RIVALS CUT YOU OFF | High oblique shot of a grass bank, trees, rock. Turquoise water advances from the left along a dark grey channel. *(reading: a rival's water filling a bed across your line.)* |
| 10.25–12.5 s | SWALLOW LAKES TO GROW STRONGER | Low chase camera over mossy ground. The river runs into a lake, the camera skims the lake, and the river leaving it is visibly wider, white with rapids. |
| 12.75–15.25 s | — | Pine forest. HUD top right: big rank `#4/80` → `#5` (pink) → `#4`, `#3` (yellow); `18.23 → 18.15 KM TO SEA`; litres `2,426,112 → 4,084,036 L`. A stretch of red water with white foam and red cones; while the river is in it the litres figure turns yellow and climbs about 10× faster (+570k L in 0.6 s vs +56k L per 0.5 s just before). *(reading: a red rival's river being drained, not lava.)* |
| 15.5–17.5 s | — | River mouth at a red-rock coast with buildings. A white ring spreads out into the sea from the mouth while the camera rises. `#1` in gold. |
| 17.75–20.7 s | (outro) | Coloured streaks fall toward a single summit above a lake. |

Derived from the HUD (edited footage, so a hint, not a target): the head covers ~80 m of
"km to sea" in ~2.5 s, about 32 m/s, and the race is at least 80 players.

## 2. Elements → what GPTBS and Flood already settle

Status: **settled** = decision recorded (ADR or resolved tension) · **lean** = 🟡 default to honour ·
**open** = not mine to decide · **new** = the video adds something not yet recorded.

| Element (video) | Status | What to build on |
|---|---|---|
| Island that drains to the sea | settled | Priority-flood fill so every cell drains to the sea by strict descent; the island needs a seaward dome (GPTBS `flood#E5`). Seeded, no transcendental Math, so server and client rebuild the same map (Flood M1). |
| Terrain shape (valleys, lower trunk) | **open — T184** | Uneroded noise (even, fast slopes; Flint θ 0.03–0.06) vs a stream-power pass at generation (concave valleys, θ ≈ 0.45, lower trunk ~half speed). See §4. |
| Flow downhill, steer, carve | settled | Fixed-rate sim, integer steer −1/0/1, head ignores its own channel (`flood#E7`), stall guard (Flood M2). |
| Lakes make you bigger | settled | Tap a lake and its water arrives through the outlet you cut; full-depth outlet kept (T179 resolved). Volume → width/speed, turning divided by size so the leader can't snowball (Flood M3, M8). |
| Rivals cut you off | lean → shipped | Depth tug-of-war: the deeper river siphons the shallower on contact, capped per tick, out below 40% (T158, ADR 0003). |
| Sky drop with named streams | settled | Drop phase steered inside a fair spawn band (Flood M10, M16). **new:** in the video the drops are continuous water columns from the sky, and in the outro they converge on one summit. |
| Map of everyone's route | settled | Map view shows each river's course in its colour (Flood M16). |
| HUD rank / km / litres | settled | Big rank top right, km to sea, litres (Flood M17). **new:** rank turns pink when you lose a place and yellow when you gain one; litres turn yellow while they climb fast. GPTBS watch `81539625`: list what each HUD element carries before removing or hiding any of it. |
| Race end | settled | A finish window keyed to the leader, lengthened to 180 s (T180 resolved; Flood 786b0c1). |
| Sea finish | settled | Camera rises over the surf, place shown huge (Flood M18). **new:** a white ring spreading from the mouth. |
| Water look | settled | One trailer turquoise for the player's water (T187 resolved). **new:** rivals' water is in the rival's colour (pink/yellow/white streams falling, the red stretch). |
| Lobby size `/80` | lean — T159 | 🟡 cap ~12–16 per island, or scale the island with the lobby. Default honoured below. |
| Multiplayer | settled | Server-stamped input lockstep (ADR 0002). |

## 3. Gaps and what the research says

- **Lobby size vs land.** PUBG's own maps page lists Erangel, Miramar and Taego at "8x8", Sanhok
  "4x4", Paramo "3x3", Karakin "2x2" (pubg.com/game-info/maps; the page gives no unit and no
  player count). The 100-player match is from secondary sources. Flood's load test put 80 spawns
  on a 48 km island and lost 11 of 80 within 10 s (T159), but Flood spawns only inside a narrow
  fair band, so the crowding is in the **spawnable area**, not the island. *(reading — to be
  measured, see P5.)*
- **Terrain erosion (feeds T184).** Cordonnier et al. 2016 (CGF 35(2), §3 eq. 1) generate large
  terrains with `dh/dt = u − k·A^m·s^n`, n = 1, m = 0.5, and route lake overflow so every lake
  drains to the outside (§4.3), converging "in less than two minutes"; their own limitation is that
  the parameters "are not well-understood even in geology" (§7). Braun & Willett 2013's FastScape
  solves the same law implicitly in O(n); Landlab's implementation notes it reaches the correct
  steady state at any timestep but transients are not timestep independent.
- **Red stretch: lava or rival water?** Flood M18 built lava from it. The HUD says water was being
  gained there. Settled only by the owner (or the trailer's author); see §4.

## 4. Decisions for the owner

1. **Port or rewrite?** Flood's shared sim (`src/shared/`, ~2.5k lines, deterministic, tested)
   already encodes most of §2. *Recommend:* port `src/shared/` and its unit tests first, then
   rebuild the client against the video. A clean rewrite repeats M1–M9 to reach the same rules.
2. **T184, terrain (open).** Keep the uneroded noise island, or add a stream-power pass at
   generation. *Recommend:* build the erosion pass behind a flag and measure race time and the
   lower-river pace on the bot harness before choosing; the paper's 2-minute run is too slow for
   per-race generation unless it runs at a coarse grid or offline.
3. **Red stretch.** Rival-coloured water (what the HUD suggests) or keep lava (the owner's earlier
   call, T172)? *Recommend:* rival water in rival colours; lava only if you want it as its own hazard.

Lobby size is not asked: the T159 lean (12–16 per island) is the default until P5's measurement.

## 5. Build order

Each step names the video beat it serves and the check that proves it. All randomness goes
through one seeded stream (GPTBS watch `0a42f545`, `42d1e0d5`); headless tests poll game state,
never wall-clock (Flood M1, GPTBS `d58468bb`).

| Step | Video beat | Build | Proof |
|---|---|---|---|
| P0 | — | Repo skeleton: no build step, three.js vendored and pinned (ADR 0001), `src/shared` / `src/client` / `src/server`, `npm test` + headless smoke. | CI green on this branch. |
| P1 | 5.5–7.75 s | Seeded island, drains to the sea, lakes labelled. T184 decision applied. | Every land cell reaches the sea; same seed → same map on server and client. |
| P2 | 3.25–5.25 s | One river: land, flow, steer, carve; km to sea; low chase camera following the course, not the tick heading (Flood M9 fix; GPTBS `34fb70a0`, keep turns under 60°/s). | Every seed × steering policy reaches the sea; camera yaw-travel test. |
| P3 | 10.25–12.5 s | Lakes: tap, drain through your outlet, grow wider and faster. | Lake water delivered exactly; the river leaving a lake is wider. |
| P4 | 8.0–10.0 s, 12.75–15.25 s | Rivals and bots: depth tug-of-war (ADR 0003), rival water in rival colours, threat colours. | Duel tests: deeper drains shallower; equal depths move nothing; bots beat never-steering rivers. |
| P5 | 0.0–3.0 s, 17.75 s | Sky drop as falling water columns with pinned name tags, landing splash; spawn band. Measure early eliminations against players per km² of spawn band, at 12, 16, 40 and 80. | Elimination-in-first-10-s per density, recorded to GPTBS. |
| P6 | 5.5–7.75 s | Map view: pull up from the river to the whole island, every route in its colour, mouths marked. | Play test: map toggles; routes match the sim's paths. |
| P7 | 12.75–15.25 s, 15.5–17.5 s | HUD (rank with gain/loss colour, km, litres with gain colour), one-time captions, 180 s finish window, sea-ring finish, results. | Play test reads each HUD field; finish-window unit test. |
| P8 | all | Look: turquoise own water, terrain and forest, phone performance. | Smoke screenshots; frame-time budget re-run after the map grows (GPTBS `d7952ecf`). |
| P9 | — | Online: server-stamped lockstep (ADR 0002), lobby per P5. | Two headless browsers, no desync. |
| P10 | — | Sound. | Level checks, then by ear. |

Before each step: `recall` with the step's words and files; after it, record what was learned
(GPTBS `finish`).

## 6. Status — rebuilt from `main` (2026-11-28)

The first rebuild (P0–P10) ported a stale branch (`d575e66`, 2026-10-31) instead of `main` (`64dce3b`,
2026-11-18, 252 commits ahead), so it dropped the descent rework, Surge and Gouge, the landslide, knockouts and
the tutorial. This branch is now `main`'s tree plus what the owner kept:

- **Kept:** rivals' water (ribbon and head surge) runs in the rival's own colour; yours and lake spills stay
  turquoise (T187). Colour is not the only cue: nearby rivals keep their name tags (T186, lean B).
  Checked by `npm run play` ("rival water"), which fails with the tint turned off.
- **Dropped by the owner:** the map pull-up.
- **Not carried (main's later design wins):** the water-column drop (main has its own descent and top-down drop
  camera, ADR 0005), the rank/litres flash and sea ring, lava removal (main already swapped lava for the
  landslide in solo ski races), and the erosion pass (T184 still open; its numbers were measured on the old
  terrain and would need redoing on main's).
- **Inherited from main, not fixed here:** `npm test` fails "a dive trades height for speed" (since `c7d074a`).
  The dive's room is `h − rise·run`, with `rise` taken from ground 250 m before the line; on seed 5 that needs
  more height than the drop has, so a held dive does nothing until 22 s and only 141 m of the 3,000 m meter
  can be spent. On seeds 4, 11, 43 and 99 it works from 4.5 s. A descent design call for the owner.

The sections above describe the first pass and are kept as its record.
