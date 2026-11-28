# Alpha 1 release

**Status: ready for alpha testers** on the ski slope, solo against bots, on desktop (keyboard, mouse,
controller) and landscape phones. Checked on 2026-11-28 against the gate below.

Send testers: **https://pappydapimp69.github.io/Flood/?alpha**

That link turns on feedback mode in the tester's browser (it stays on; `?alpha=off` turns it off). The game logs
each race, the device and any errors by itself; the tester answers a few questions and presses **Copy report**,
then pastes the report back. The build id in each report (bottom-left of the screen, `build abc1234`) is the
commit it came from.

## What alpha 1 is
- **In:** solo races against 12-80 bot rivers on the ski slope (20 is the standard field, 12 is easy), the
  Tutorial, the Landslide training map, the sky drop with clouds, dive, dash and rams, Surge and Gouge, lakes,
  rival channels, storms, the landslide and dam burst, knockouts, results with stars and a personal record kept in
  the browser, pause with volumes and options.
- **Labelled experimental:** Summit Rush (the owner's focus is the ski slope; Summit still uses the old unmetered
  dive and has no landslide).
- **Out:** online races. They work (`npm run server`, then `?online`; `npm run online` tests two browsers in one
  race), but the published page is static and has no game server to join.

## The gate
Each line is what was checked and how. Rerun all of them before sending a new build to testers.

| Check | How | Result (2026-11-28) |
|---|---|---|
| Unit tests | `npm test` | 82 of 82 pass. One had failed on `main` since c7d074a; fixed here (see below). |
| Browser checks | `npm run smoke`, `npm run play`, `npm run online`, `npm run alpha` | All pass (the same steps CI runs). |
| A whole first race, as a new player | `node tools/first-run.mjs OUT desktop` and `... OUT phone`: real menu, autopilot river, full race to results, 1280x720 and 844x390 landscape; then read the screenshots | Both reach the results screen; no page errors; only SwiftShader's own GPU warnings in the console. |
| Races end | `node tools/bot-race.mjs --drop 3 8 13 21 34 55` (20 rivers) | All six end; first river home 124-136 s after landing, 14-16 of 20 finish, 3-4 knocked out, none within 1 s of first contact. |
| Descent | 20 drops x 10 islands with bots | Landing 46-73 s (median 56 s); worst one-tick height change 20 m (was 177 m); every drop lands with at least 300k L. |
| Live page serves the release | `curl https://pappydapimp69.github.io/Flood/version.txt` | Must print the release commit after `main` is updated (the Pages workflow deploys `main`). |

Frame rate was not measured on real hardware: the headless check renders in software (9-13 fps there). The game
steps its resolution down under about 40 fps on phones (M21), and every alpha report includes average and low
frame rate per race, so the first reports answer this.

## Fixed for alpha 1
- **The drop could not descend on some islands.** The glide had to clear every rise ahead with one straight line
  from the start line through the steepest one, so a 126 m knoll 250 m before the line counted as a 0.5 slope
  for the whole 15 km fall: the drop held its height, could not dive, then dropped up to 177 m a tick near the
  line (the clipping the owner reported on 2026-11-18). Each rise is now cleared on its own. Landing times, dive
  use and cloud water are unchanged within noise.
- **Rams could leave a drop under the knockout floor before it landed.** At 30 rivers some drops landed with 86k
  L (17% of the start) and were out at the first rival they met. A ram now takes nothing below 60% of the
  starting water (`TUNE.ramFloor`), and the knockout floor counts from the water a river lands with. Rams are
  still a straight transfer between drops and the sky, so the water loop is unchanged.
- **Phone:** the tap that left the splash also pressed the menu button under it (the field changed from 20 to
  30 rivers unasked); the menu, the pause card and the results card ran off a 390 px screen; a cloud marker
  pinned to the bottom edge sat under the dive meter, and one sat on the altimeter's height.
- **Everywhere:** the altimeter stayed on screen, frozen at the landing height, through the race and the results;
  cloud and lake markers stayed up after the finish; past 20 rivers, rivals shared names (two `xX_Delta_Xx`).
- **Page:** a description and preview text for the shared link, and an inline icon (no `favicon.ico` 404 in every
  tester's console).
- **Code:** `TUNE.surgeShare` was written twice, so the second (pulse) value silently set Surge's cost. They are
  now `surgeCost` and `pulseSurgeShare`, both 0.015 as played. Nothing plays differently.
- README: the Map key is off in the code (since 2026-11-14), and the README no longer advertises it.

## Known issues and open questions
These are recorded and left for the owner or for tester reports; none blocks a first alpha.
- **Surge's cost:** 1.5% of volume as played; an old comment said 8%. The owner has not named the intended cost.
- **The water loop is not closed in the code** (trickle is created, carving and skill costs remove water), against
  the owner's rule. Closing it changes every balance number, so it waits for the owner's go.
- **Bots:** fair fixed-skill bots or bots that adapt to the player's place; and online, local prediction of your
  own steering or one round trip. Both are the owner's call (projects/flood.md, open questions).
- **The map view** (M / pad Y) is switched off; the right stick's raised view does its job.
- On a phone, rival name labels in the sky can overlap the stats in the top right.
- Not measured: frame rate on real phones and laptops (alpha reports carry it).

## Reading the reports
Each report has the tester's answers, then the races the game logged (island, result, place, time, water,
lakes, frame rate), the device and up to six errors. Look first at: errors, frame rate under 30, "Lost" on
"Did you know what to do?", and the island numbers of races that went wrong; `?seed=N` replays that island.
