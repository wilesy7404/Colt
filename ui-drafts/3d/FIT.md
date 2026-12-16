# DM Racing • Z33 viewer

The original dashboard shell, team graphics, sample telemetry, appearance and camera presets are retained. Visit Overview, choose a system, then a component group or an individual item. On brakes and wheels the corner buttons use the driver's left and right. All retains installed spacing. A menu row and its corresponding scene mesh share the same record. Escape moves back one level.

The vehicle uses the earlier reconstructed 1,957-part assembly. The two optimized versions include the same IDs. precision.glb restores geometry that simplification removed from one or both builds. Numbered details can be submeshes of a parent assembly. Part references include unconfirmed catalog leads. The link between menu and mesh does not certify a catalog match. No parking brake or wiring.

## Exhaust reconstruction

Redline360 product photographs (including the assembled view) and 3.5 inch tip specification
https://shop.redline360.com/products/dna-exhaust-nissan-350z-g35-03-09-catback-stainless-or-burnt-tip

CA Auto Parts lists 4.5 inches for the same CBE-350Z-G35-D-T2 code
https://caautoparts.com/products/stainless-steel-4-5-rolled-muffler-tip-catback-exhaust-nissan-350z-infiniti-g35-cbe-350z-g35-d-t2

js/dna.js uses 88.9 mm outside diameter at the rolled tips. Change tipOD to 114.3 for the alternative sizing. Nominal 60.3 mm tube OD, muffler bodies, bends, hanger and flange positions are estimates. The bare extensions pictured apart from the assembled system are omitted. LINK items are illustrative upstream connections, not kit parts. Their presence on the race car is unconfirmed. DNA numbers are viewer IDs, not individual supplier part numbers.

Coordinates are local millimeters relative to the front axle, with negative X rearward and positive Z to vehicle right. The viewer scales the assembly uniformly to align a 2650 mm modeled wheelbase to the shell's hub centers. The dashboard is a visual reference. Neither fit, exhaust clearance, emissions configuration nor cage safety is certified.

Serve this folder via HTTP. The standalone download embeds assets for local use. Mobile and desktop now load the same race.glb plus precision.glb to preserve small details. The original rendering budget is exceeded. Use a device with WebGL2 enabled.

## Parts list
The display groups repeated Nissan numbers within a system and the order list consolidates them globally. One click adds one service unit, regardless of how many model meshes it represents. Use the quantity controls to request multiples. The list stays in the current browser's local storage. CSV export is the shareable copy. Supplier links open separately and no orders are submitted.

Catalog references are drawn from the project's Nissan 2003 and 2004 parts tables. Nissan catalog supersessions used for the brakes include 40206-CD005, 43206-CD005, D1060-CD00C, D4060-CD00B and 41129-12U26. Some codes refer to parent assemblies. A catalog entry alone does not verify applicability to this VIN. Unresolved items remain visible for inspection and cannot be added. The neutral DNA model uses the polished kit listing. Estimated upstream pipes are separate from the kit. Converter shells were omitted at team request pending inspection.

Overview keeps installed coordinates. Location controls use named corners, banks, cylinders, sides and flange joints. These are visual groupings, not verified service boundaries. Brake calipers include their small internal hardware in the viewer.

DNA CBE-350Z-G35-D-T2 is one order line. The four section views are paired left and right. The model illustrates eight connections including two inlets, with one gasket and two bolt/nut pairs per joint. Counts and shapes describe this model, not a verified packing list. The kit listing includes hardware and gaskets. No standalone DNA numbers or matching Nissan flange dimensions were confirmed. Stock references are for comparison only.
https://shop.redline360.com/products/dna-exhaust-nissan-350z-g35-03-09-catback-stainless-or-burnt-tip
https://www.nissanpartsdeal.com/parts-list/2003-nissan-350z/exhaust_cooling/exhaust_tube_muffler.html

## Endurance service view
The vehicle diagram uses a service grouping table in js/track.js. One model location can represent one part of a purchased kit. Alternate positions do not add order quantities automatically. Hard-to-identify rebuild pieces are retained as visual context, without individual order buttons. The alternator pulley, link sockets and boots are illustrative profiles based on model envelopes. Clearance and belt routing have not been physically verified.

Service entries are browser-local under dm.z33.track.history.v1. No jobs are prefilled. Each record stores the system, item, named position, date, work type and notes or measurements. Clearing site data removes entries. The app has no team synchronization. Confirm the actual Motul bottle and race oil independently of the factory viscosity preference.

### References reviewed
- Alternator https://www.nissanpartsdeal.com/oem-2003-nissan-350z-alternator.html
- Steering gear production split and inner sockets https://www.nissanpartsdeal.com/parts-list/2003-nissan-350z/steering/power_steering_gear.html
- Stabilizer options https://www.nissanpartsdeal.com/parts-list/2003-nissan-350z/axle_suspension/front_suspension.html
- Axle handedness https://www.z1motorsports.com/rear-axle/nissan/oem-350z-cv-axle-shafts-p-11053.html
- Front hub https://www.z1motorsports.com/front-hub-and-spindle/nissan/oem-350z-g35-front-hub-and-wheel-bearing-p-3355.html
- Rear hub https://www.z1motorsports.com/rear-hub-and-spindle/nissan/oem-350z-g35-rear-wheel-bearing-hub-p-7153.html
- Factory viscosity https://www.andysautosport.com/images/vehicle_specs/2003-nissan-350z-owners-manual.pdf#page=201
