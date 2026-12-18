// EXAMPLE DATA. Not from the car and not from the network.
// Shape follows GET /api/cars/:id/component-status as implemented on
// PR #11 (branch cursor/checklist-topup-tracking-9ead). The schema version
// is unsettled. This file does not call that route.
//
// Every status is "unknown": this prototype has no inspection history,
// no checklist result, and no open defect. Unknown is missing data, not a pass.
// certifiesSafety is false. No intervals, wear limits, or part numbers are filled in.

function unknownEntry(fields) {
  return {
    id: fields.id,
    kind: fields.kind,
    name: fields.name,
    corner: fields.corner,
    position: fields.position,
    partId: null,
    componentId: fields.componentId,
    kitId: fields.kitId,
    status: 'unknown',
    blocksReadiness: true,
    defects: [],
    latestResult: null,
  };
}

function cornerEntries(corner) {
  const id = corner.toLowerCase();
  return [
    unknownEntry({
      id: `example-${id}-pads`,
      kind: 'component',
      name: 'Brake pad',
      corner,
      position: `${corner}-pads`,
      componentId: `example-${id}-pads`,
      kitId: null,
    }),
    unknownEntry({
      id: `example-${id}-tire`,
      kind: 'component',
      name: 'Tire',
      corner,
      position: `${corner}-tire`,
      componentId: `example-${id}-tire`,
      kitId: null,
    }),
    unknownEntry({
      id: `example-${id}-wheel`,
      kind: 'component',
      name: 'Wheel',
      corner,
      position: `${corner}-wheel`,
      componentId: `example-${id}-wheel`,
      kitId: null,
    }),
    unknownEntry({
      id: `example-${id}-studs`,
      kind: 'installed_set',
      name: 'Wheel studs',
      corner,
      position: null,
      componentId: null,
      kitId: `example-${id}-studs`,
    }),
  ];
}

export const EXAMPLE_STATUS = {
  vehicleId: 'example-car',
  certifiesSafety: false,
  readiness: {
    state: 'blocked',
    status: 'unknown',
    blocksReady: true,
    reasons: ['Missing data is unknown, not a pass.'],
    notes: [],
    disclaimer: 'This is a check of recorded data, not a certification that the vehicle is safe to race.',
  },
  areas: [
    { corner: 'LF', entries: cornerEntries('LF') },
    { corner: 'RF', entries: cornerEntries('RF') },
    { corner: 'LR', entries: cornerEntries('LR') },
    { corner: 'RR', entries: cornerEntries('RR') },
    {
      corner: null,
      entries: [
        unknownEntry({
          id: 'example-coolant',
          kind: 'component',
          name: 'Coolant',
          corner: null,
          position: null,
          componentId: 'example-coolant',
          kitId: null,
        }),
        unknownEntry({
          id: 'example-brake-fluid',
          kind: 'component',
          name: 'Brake fluid',
          corner: null,
          position: null,
          componentId: 'example-brake-fluid',
          kitId: null,
        }),
        unknownEntry({
          id: 'example-oil',
          kind: 'component',
          name: 'Oil',
          corner: null,
          position: null,
          componentId: 'example-oil',
          kitId: null,
        }),
        unknownEntry({
          id: 'example-suspension',
          kind: 'component',
          name: 'Suspension',
          corner: null,
          position: null,
          componentId: 'example-suspension',
          kitId: null,
        }),
        unknownEntry({
          id: 'example-engine',
          kind: 'component',
          name: 'Engine and drivetrain',
          corner: null,
          position: null,
          componentId: 'example-engine',
          kitId: null,
        }),
        unknownEntry({
          id: 'example-kill-switch',
          kind: 'component',
          name: 'Kill switch',
          corner: null,
          position: 'driver-taillight',
          componentId: 'example-kill-switch',
          kitId: null,
        }),
        unknownEntry({
          id: 'example-fire-pull',
          kind: 'component',
          name: 'Fire pull',
          corner: null,
          position: 'driver-taillight',
          componentId: 'example-fire-pull',
          kitId: null,
        }),
        unknownEntry({
          id: 'example-tow-front',
          kind: 'component',
          name: 'Tow front',
          corner: null,
          position: 'front-bumper',
          componentId: 'example-tow-front',
          kitId: null,
        }),
        unknownEntry({
          id: 'example-tow-rear',
          kind: 'component',
          name: 'Tow rear',
          corner: null,
          position: 'right-rear-hook',
          componentId: 'example-tow-rear',
          kitId: null,
        }),
      ],
    },
  ],
};

// SAMPLE DATA - NOT LIVE. Not part of component-status and not a sensor feed.
// The telemetry screen loops these values. They are not measurements from the car.
export const TELEMETRY_SAMPLE = {
  lf: { inner: 186, middle: 194, outer: 176, psi: 32.0, brake: 410 },
  rf: { inner: 178, middle: 188, outer: 170, psi: 31.6, brake: 388 },
  lr: { inner: 192, middle: 204, outer: 184, psi: 32.4, brake: 436 },
  rr: { inner: 190, middle: 200, outer: 180, psi: 32.2, brake: 428 },
};
