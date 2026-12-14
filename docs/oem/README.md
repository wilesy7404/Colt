WIP: paused, incomplete

# 2004 Nissan 350Z front suspension OEM catalog

This pilot was paused before any part row was copied. `docs/oem/350z-2004-front-suspension.csv` has the column header only. No part number, quantity, position, or applicability note is recorded, because none of those values was copied from a diagram table before the stop.

The file is a generic stock catalog. It has no VIN, no owner, and no fitment flag for any specific car.

## Source sites

Two catalog pages were opened on 2026-12-14. Neither produced a row.

- [Official Nissan Parts Store, 2004 350Z Base, Front Suspension](https://parts.nissanusa.com/v-2004-nissan-350z--base--3-5l-v6-gas/suspension--front-suspension). The converted page text named one diagram, "Front Hub & Bearing", and listed callout names (hub and bearing, knuckle, strut, coil spring, spring seat, dust shield, strut mount, upper control arm, lower control arms, stabilizer bar, bushings, bushing bracket, stabilizer link, cross-member) plus some applicability phrases. Part numbers and quantities were not in that text. A direct HTTP request to the same URL returned HTTP 403 from Cloudflare, so the HTML table was not read.
- [Nissan Europe EPC index, 350Z Z33 coupe, manufacture 07.2003–09.2005, VQ35DE, manual, grade LEVEL1, area EUR.C](https://nissan-europe.epc-data.com/350z/z33/303-vq35de/axle_and_suspension/). This page is a subgroup index only. It lists 400 Front Axle, 401 Front Suspension, 430 Rear Axle, 431 Rear Suspension, and 433 Road Wheel & Tire. The subgroup diagram pages were not opened. This index is a European catalog, not a US trim catalog (Base, Enthusiast, Performance, Touring, Track, or roadster).

Search results mentioned other dealer product pages (including nissanpartsdeal.com part pages). Those pages were not opened, and no number from a snippet was written into the CSV.

## Retrieval date

2026-12-14. No row uses this date, because no row was written.

## Method

Open a public Nissan parts catalog that shows exploded diagrams. Copy callout, name, OEM part number, quantity, position, and applicability only when the catalog page shows them. Leave a field blank when the page does not show it. Do not guess a trim or a build-date split. Cross-check a part number against a second public catalog before marking `verified` as `yes`. This pass did not reach that copy step.

## Columns

| Column | Meaning |
| --- | --- |
| system | Suspension system. Intended value for this file is front suspension. |
| diagram_group | Catalog diagram or subgroup name, as the site titles it. |
| callout | Diagram callout number or code, as printed. |
| name | Part name, as printed. |
| oem_part_number | Nissan part number, copied from the catalog. Blank if the page does not show one. |
| qty_per_car | Quantity per car, only when the catalog shows it. |
| position | `LF`, `RF`, or `center/both`, only when the catalog shows a side or a center/both usage. |
| applicability_notes | Trim, model, or production-date splits copied from the catalog. |
| verified | `yes` only after a second public catalog shows the same part number. Otherwise `unverified`. |
| source_url | Page the row was copied from. |
| retrieved_date | Date that page was read, `YYYY-MM-DD`. |

## Trim-dependent and unverified caveats

The car's trim is not known. Where a catalog shows different part numbers by trim (Base, Enthusiast, Performance, Touring, Track, or roadster versus coupe) or by build date, each variant is its own row, the split is copied into `applicability_notes`, and `verified` is `unverified` until a second catalog confirms the number.

No such rows exist yet. Nothing in this file is verified.

The Nissan USA page that was opened is the Base 3.5L V6 Gas front-suspension category. Its converted text included phrases such as coupe, convertible, with or without 18-inch wheels, stamped shock numbers, and a "from 11/06, with nismo" line. Those phrases were not copied into the CSV, because the part numbers that belong with them were not in the retrieved text.

## No-images policy

Diagram images are not downloaded, saved, or committed. This catalog records part numbers and URLs only.

## Local data

`data/local/` is gitignored. Nothing under that path is part of this catalog.
