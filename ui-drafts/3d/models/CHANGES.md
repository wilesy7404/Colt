# Changes to the placeholder 350Z

Source file: `350z_black.glb` from the bot store (sha256 `518a842e4c725fbcc7a285a95ae73cf8f60197ea21aea3a1ec90c49f8d5327a6`). The original is not in this repository.

The committed file `placeholder-350z.glb` was produced by `ui-drafts/3d/scripts/process-placeholder.mjs`.

Changes:

- Nissan badge geometry was removed: the rear hatch chrome piece `Door_Rear_0_4` (roundel and 350Z lettering), and the nose roundel plus the two fender badges, which were chrome islands inside `Body_2`.
- This black source file had no license-plate meshes and no VEVALABS texture. The script still deletes `License_Plate_Black` and `License_Plate_Blue` meshes when a source file has them, which is what removes the VEVALABS lettering from the other export.
- No body color was baked. The page draws the body as a transparent shell.

The app also adds a procedural roll cage, simplified wheels, brakes, an engine, fluid reservoirs, struts, and SAMPLE livery. Those are not stored in the GLB.
