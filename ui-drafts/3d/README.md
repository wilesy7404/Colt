# 3D pre-race and telemetry draft

A static prototype of two race-day screens for a stylized 2003 Nissan 350Z. There is no build step and no backend.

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

Pre-race measurements are an em dash (`—`). The lug nut torque value is `80 ft-lb` (108 N·m is display-only). The current source line is `LUG_NUT_TORQUE_2003_SOURCE` from `src/provenance.ts`, copied byte for byte, with decision `LUG_NUT_TORQUE_2003_DECISION`:

`2003 Nissan 350Z Owner's Manual p. 6-5, 'Wheel nut tightening torque: 80 ft-lb (108 N·m)'; corroborated in two third-party copies (carmanualsonline.info, andysautosport.com), neither Nissan-hosted`

`Colton decision 2026-12-14`

The panel also shows the earlier line as history, labelled v1 (superseded):

`2004 Nissan 350Z owner's manual p. 6-6 (third-party copy on carmanualsonline.info, not Nissan-hosted), 80 ft-lb (108 N·m); value approved by Colton Wiles on 2026-10-25`

The stud row shows `No spec entered`. It does not show a bag size. Anything else rule-like is marked `Proposed - not approved`. No intervals, wear limits, or history are invented. The only real spec on the screen is lug-nut torque.

`js/example-status.js` is hand-written EXAMPLE data in the shape of `GET /api/cars/:id/component-status` from PR #11 (`cursor/checklist-topup-tracking-9ead`). The schema version is unsettled. The page does not call that API. `certifiesSafety` is false. The readiness disclaimer is the one from that code: this is a check of recorded data, not a certification that the vehicle is safe to race.

Telemetry numbers are a short demo loop. Each card says SAMPLE, and the header says SAMPLE DATA - NOT LIVE. They are not live, not from sensors, and not connected to a car.

## The car

The page loads a GLB. `model-config.js` points at `models/local/car.glb` first. That folder is gitignored. A later Sketchfab file may live only there and must never be committed. If it is missing, the page loads `models/placeholder-350z.glb` and shows PLACEHOLDER MODEL. If that file also fails, it builds a coupe in code and shows a note.

The placeholder is a processed copy of the vevalabs 350Z. The body is a silver ghost shell, about 30% opacity, with a dark `#111` fresnel rim so the silhouette reads on white. Red `#E10600` is reserved for the selected part. Inside are a tube cage, a stripped cockpit, stock 18 in wheels, plain-face vented brakes, a longitudinal V6, and three unlabeled fluid fills. The wheels use the confirmed stock sizes and are not shown as numbers in the UI. The engine, suspension, arms, and cage are visual representations, not specs. A faint SAMPLE livery uses the DM Racing mark. See `LIVERY-NEEDED.md` for the real stickers.

`build.sample.json` is a fictional setup. Each optional part has `variant` of `factory` or `aftermarket` and an optional display label. The page tries `models/local/build.json` first (gitignored, same rule as the local livery) and falls back to the sample. `?build=sample` forces the sample file. Factory suspension is a strut and spring. Aftermarket suspension is a coilover: threaded body, adjustable perch, and a pillow-ball top mount. Arms, links, and sway bars stay the same shape either way. Both brake variants use a plain-face vented rotor, not drilled or slotted, and a factory-style caliper. An aftermarket pad is only a different compound color.

On load the model is normalized: the configured forward axis is turned to +X, up is turned to +Y, the length is scaled to 4.3 m, the car is centered on x and z, and the lowest point is placed on y = 0. The placeholder faces +X. `model-config.js` holds a per-file name map for materials and anchors. Defaults match `Body`, `Glass`, `Tire`, `Rim`, `Wheel_*`, and `Brake_Caliper_*`, and tolerate extra prefixes. Facing the nose, +Z is on the viewer's left, which is the car's right. The car's left is -Z. `Wheel_0_1` is the left front.

Rebuild the placeholder from the repo root, passing the original GLB, which stays outside the repo:

```
node ui-drafts/3d/scripts/process-placeholder.mjs /path/to/350z_black.glb
```

The script uses the vendored Three.js exporter. Keep the result under 150,000 triangles. A loaded model over that budget logs a console warning. `devicePixelRatio` stays capped at 2, and the only shadow is the soft contact blob.

Credits: "Nissan 350Z" by Blue3D (Sketchfab), adapted by Dogan Ulus (vevalabs/openx-assets), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) and [MPL-2.0](https://www.mozilla.org/MPL/2.0/). Modified: badges and plate removed, shown as a ghost shell. Nissan and 350Z are trademarks of their owners; not an endorsement. See `models/LICENSE.txt` and `models/CHANGES.md`.

## Anchors

Part tags and taps use `anchors.json`. Positions are meters in normalized model space (after the fit above). Each entry has a name, a part id, a position, and an optional tap radius. A node inside the GLB named `anchor_*` overrides the JSON entry with the same name.

To place anchors on a new mesh, open `http://127.0.0.1:8765/3d/?anchors=edit`. Red spheres mark the current anchors. Click the surface and the normalized x, y, z is logged and shown on the placeholder label. Paste those numbers into `anchors.json`, or add empty nodes with the anchor names in the GLB.

Anchor names: `anchor_LF_wheel`, `anchor_RF_wheel`, `anchor_LR_wheel`, `anchor_RR_wheel`, `anchor_LF_brake`, `anchor_RF_brake`, `anchor_LR_brake`, `anchor_RR_brake`, `anchor_engine`, `anchor_fluids`, `anchor_suspension`. The wheel, engine, fluids, and suspension entries carry the tags. Brake anchors are extra tap zones for the same corner.

## Licenses and marks

- Three.js 0.182.0, MIT. See `vendor/LICENSE`. The files are `vendor/three.module.js`, `vendor/three.core.js` (imported by the module build), `vendor/addons/controls/OrbitControls.js`, `vendor/addons/environments/RoomEnvironment.js`, `vendor/addons/loaders/GLTFLoader.js`, `vendor/addons/exporters/GLTFExporter.js`, and `vendor/addons/utils/BufferGeometryUtils.js` (MIT, same release). Pin: `vendor/VERSION`.
- Header mark: `img/dm-racing-black.svg`, copied unmodified. Supplied by Colton via Sarg, 2026-12-14. The wordmark includes its own red slash. Do not edit that file.
- Favicon and apple-touch icon reuse `ui-drafts/img/dm-icon-on-black.svg`, `dm-icon-64.png`, and `dm-icon-512.png`.
- Type is Josefin Sans (SIL OFL), from `ui-drafts/fonts/JosefinSans-latin.woff2`.

## Known limits

- The silhouette is a sketch, not a measured body.
- Labels are projected HTML so they stay a fixed size. If two would overlap, one is moved or hidden, and a leader line is dropped when it would cross another.
- Tuned for a phone at 390×844 and a tablet at 1024×768. Other sizes reflow, but those two were the ones checked.
- `devicePixelRatio` is capped at 2. If WebGL is missing, the same parts are a list.
- Dragging orbits the car, including underneath. Pinch zoom is a two-finger dolly, clamped to the car size. Side, Front, Rear, Underneath, Top, and Iso ease the camera over 750 ms. Dragging during that move takes over.
- The panel is a right sheet on a wide screen and a bottom sheet on a narrow one. The car glides left and turns slightly while it opens.
- Unknown blocks readiness in the API shape. This draft shows that as grey No data, not a warning banner.
- Sample temperatures use °F and pressures use psi as labels on the demo loop only. They are not a sensor specification.
- This does not save anything, and it does not talk to the ledger.
