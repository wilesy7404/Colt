# 3D pre-race and telemetry draft

A static prototype of two race-day screens for a stylized 2004 Nissan 350Z. There is no build step and no backend.

## Open it

From the `ui-drafts` folder:

```
python3 -m http.server 8765
```

Then open `http://127.0.0.1:8765/3d/`.

The page uses ES modules, so it needs a local web server. Opening the file directly can be blocked by the browser.

There is also a link on `ui-drafts/index.html`.

## What is sample or example data

Every part status is `unknown`. The screen shows that as a grey **No data** dot. It is not a pass, and it is not green. OK, Watch, and Needs action appear only in the legend.

The on-screen parts are LF, RF, LR, and RR (brakes, tire, wheel, and studs), plus Fluids, Suspension, and Engine. With nothing selected, the note reads “No open defects · 7 parts with no data.”

Pre-race measurements are an em dash (`—`). The lug nut torque line reads `80 ft-lb`. Source: Owner's manual p. 6-6 (third-party copy), Colton decision 2026-10-25 (relayed by Sarg). Wheel studs are one bag of 5 per corner. Anything else rule-like is marked `Proposed - not approved`. No intervals, wear limits, or history are invented.

`js/example-status.js` is hand-written EXAMPLE data in the shape of `GET /api/cars/:id/component-status` from PR #11 (`cursor/checklist-topup-tracking-9ead`). The schema version is unsettled. The page does not call that API. `certifiesSafety` is false. The readiness disclaimer is the one from that code: this is a check of recorded data, not a certification that the vehicle is safe to race.

Telemetry numbers are a short demo loop. Each card says SAMPLE, and the header says SAMPLE DATA - NOT LIVE. They are not live, not from sensors, and not connected to a car.

## The car

The body is procedural Three.js geometry: an extruded side profile, wheels, glass, and lamps. It is meant to read as a 350Z (long hood, short rear deck, fastback roof, wide rear haunches). It is not a scanned Nissan model. There are no Nissan or Z logos, badges, or text.

## Licenses and marks

- Three.js 0.182.0, MIT. See `vendor/LICENSE`. The files are `vendor/three.module.js`, `vendor/three.core.js` (imported by the module build), and `vendor/addons/controls/OrbitControls.js` (MIT, part of the same Three.js release). Pin: `vendor/VERSION`.
- Header mark: `img/dm-racing-black.svg`, copied unmodified. Supplied by Colton via Sarg, 2026-12-14. The wordmark includes its own red slash. Do not edit that file.
- Favicon and apple-touch icon reuse `ui-drafts/img/dm-icon-on-black.svg`, `dm-icon-64.png`, and `dm-icon-512.png`.
- Type is Josefin Sans (SIL OFL), from `ui-drafts/fonts/JosefinSans-latin.woff2`.

## Known limits

- The silhouette is a sketch, not a measured body.
- Labels are projected HTML so they stay a fixed size. If two would overlap, one is moved or hidden, and a leader line is dropped when it would cross another.
- Tuned for a phone at 390×844 and a tablet at 1024×768. Other sizes reflow, but those two were the ones checked.
- `devicePixelRatio` is capped at 2. If WebGL is missing, the same parts are a list.
- Dragging orbits the car. Pinch zoom uses OrbitControls’ two-finger dolly. Front, Iso, and Top glide to fixed cameras. Auto-rotate is off until it is turned on.
- The panel is a right sheet on a wide screen and a bottom sheet on a narrow one. The car glides left and turns slightly while it opens.
- Unknown blocks readiness in the API shape. This draft shows that as grey No data, not a warning banner.
- Sample temperatures use °F and pressures use psi as labels on the demo loop only. They are not a sensor specification.
- This does not save anything, and it does not talk to the ledger.
