import { EXAMPLE_STATUS } from './example-status.js';

// On-screen parts. The response has no UI grouping, so the draft folds
// corner entries into LF / RF / LR / RR and the unassigned entries into
// Fluids, Suspension, and Engine. Lug nut torque is not a component-status
// field. It is the one approved line from the first brief.

// Current citation: LUG_NUT_TORQUE_2003_SOURCE and LUG_NUT_TORQUE_2003_DECISION.
// The 2004 v1 line stays as history. Value stays 80 ft-lb; 108 N·m is display-only.
export const TORQUE_SOURCE = "2003 Nissan 350Z Owner's Manual p. 6-5, 'Wheel nut tightening torque: 80 ft-lb (108 N·m)'; corroborated in two third-party copies (carmanualsonline.info, andysautosport.com), neither Nissan-hosted";
export const TORQUE_DECISION = 'Colton decision 2026-12-14';
export const TORQUE_V1_SOURCE = "2004 Nissan 350Z owner's manual p. 6-6 (third-party copy on carmanualsonline.info, not Nissan-hosted), 80 ft-lb (108 N·m); value approved by Colton Wiles on 2026-10-25";
export const TORQUE_APPROVED_BY = 'Colton Wiles';
export const TORQUE_APPROVED_ON = '2026-12-14';

export function torqueApprovalLine() {
  if (!TORQUE_APPROVED_BY || !TORQUE_APPROVED_ON) return '';
  return `Approved by ${TORQUE_APPROVED_BY} on ${TORQUE_APPROVED_ON}`;
}

export const DOT = {
  unknown: { key: 'nodata', label: 'No data' },
  not_due: { key: 'ok', label: 'OK' },
  approaching: { key: 'watch', label: 'Watch' },
  due: { key: 'fail', label: 'Needs action' },
  overdue: { key: 'fail', label: 'Needs action' },
  failed_inspection: { key: 'fail', label: 'Needs action' },
};

const RANK = {
  failed_inspection: 6,
  overdue: 5,
  due: 4,
  unknown: 3,
  approaching: 2,
  not_due: 1,
};

const PART_META = [
  {
    id: 'lf',
    corner: 'LF',
    tag: 'LF brake',
    line: 'pads: —',
    title: 'LF brake',
    crumb: 'LF brake',
    description: 'Left front corner. Brakes, tire, wheel, and studs.',
  },
  {
    id: 'rf',
    corner: 'RF',
    tag: 'RF brake',
    line: 'pads: —',
    title: 'RF brake',
    crumb: 'RF brake',
    description: 'Right front corner. Brakes, tire, wheel, and studs.',
  },
  {
    id: 'lr',
    corner: 'LR',
    tag: 'LR brake',
    line: 'pads: —',
    title: 'LR brake',
    crumb: 'LR brake',
    description: 'Left rear corner. Brakes, tire, wheel, and studs.',
  },
  {
    id: 'rr',
    corner: 'RR',
    tag: 'RR brake',
    line: 'pads: —',
    title: 'RR brake',
    crumb: 'RR brake',
    description: 'Right rear corner. Brakes, tire, wheel, and studs.',
  },
  {
    id: 'coolant',
    name: 'Coolant',
    tag: 'Coolant',
    line: null,
    title: 'Coolant',
    crumb: 'Coolant',
    description: 'Coolant. No checklist is defined yet.',
    empty: true,
  },
  {
    id: 'brake-fluid',
    name: 'Brake fluid',
    tag: 'Brake fluid',
    line: null,
    title: 'Brake fluid',
    crumb: 'Brake fluid',
    description: 'Brake fluid. No checklist is defined yet.',
    empty: true,
  },
  {
    id: 'oil',
    name: 'Oil',
    tag: 'Oil',
    line: null,
    title: 'Oil',
    crumb: 'Oil',
    description: 'Oil. No checklist is defined yet.',
    empty: true,
  },
  {
    id: 'suspension',
    name: 'Suspension',
    tag: 'Suspension',
    line: null,
    title: 'Suspension',
    crumb: 'Suspension',
    description: 'Suspension.',
  },
  {
    id: 'engine',
    name: 'Engine and drivetrain',
    tag: 'Engine',
    line: null,
    title: 'Engine',
    crumb: 'Engine',
    description: 'Engine and drivetrain.',
  },
  {
    id: 'kill',
    name: 'Kill switch',
    tag: 'Kill switch',
    line: null,
    title: 'Kill switch',
    crumb: 'Kill switch',
    description: 'Driver-side kill switch. No checklist is defined yet.',
    empty: true,
  },
  {
    id: 'fire',
    name: 'Fire pull',
    tag: 'Fire pull',
    line: null,
    title: 'Fire pull',
    crumb: 'Fire pull',
    description: 'Driver-side fire pull. No checklist is defined yet.',
    empty: true,
  },
  {
    id: 'tow-front',
    name: 'Tow front',
    tag: 'Tow front',
    line: null,
    title: 'Tow front',
    crumb: 'Tow front',
    description: 'Front tow point. No checklist is defined yet.',
    empty: true,
  },
  {
    id: 'tow-rear',
    name: 'Tow rear',
    tag: 'Tow rear',
    line: null,
    title: 'Tow rear',
    crumb: 'Tow rear',
    description: 'Right-rear tow hook. No checklist is defined yet.',
    empty: true,
  },
  {
    id: 'fuel',
    name: 'Fuel',
    tag: 'Fuel',
    line: null,
    title: 'Fuel',
    crumb: 'Fuel',
    description: 'Fuel. No checklist is defined yet.',
    empty: true,
  },
  {
    id: 'exhaust',
    name: 'Catback exhaust',
    tag: 'Catback exhaust',
    line: null,
    title: 'Catback exhaust',
    crumb: 'Catback exhaust',
    description: 'Catback exhaust. No checklist is defined yet.',
    empty: true,
  },
  {
    id: 'drivetrain',
    name: 'Drivetrain',
    tag: 'Drivetrain',
    line: null,
    title: 'Drivetrain',
    crumb: 'Drivetrain',
    description: 'Drivetrain. No checklist is defined yet.',
    empty: true,
  },
];

function allEntries() {
  return EXAMPLE_STATUS.areas.flatMap((area) => area.entries);
}

function entriesFor(meta) {
  return allEntries().filter((entry) => {
    if (meta.corner) return entry.corner === meta.corner;
    return entry.corner === null && entry.name === meta.name;
  });
}

function worst(statuses) {
  if (statuses.length === 0) return 'unknown';
  return statuses.reduce((best, status) => (RANK[status] > RANK[best] ? status : best));
}

function row(title, sub, status, extra, note) {
  return {
    title,
    sub,
    status,
    extra: extra && extra !== sub ? extra : null,
    note: note || '',
  };
}

function groupsFor(meta, entries) {
  if (meta.empty) return [];
  if (!meta.corner) {
    const entry = entries[0];
    const status = entry ? entry.status : 'unknown';
    return [{
      label: null,
      rows: [row(meta.title, 'Not checked', status, null)],
    }];
  }
  const byName = Object.fromEntries(entries.map((entry) => [entry.name, entry]));
  const statusOf = (name) => (byName[name] ? byName[name].status : 'unknown');
  return [
    {
      label: 'Brakes',
      rows: [row('Pads', '—', statusOf('Brake pad'), 'Not checked')],
    },
    {
      label: 'Tire and wheel',
      rows: [
        row('Tire', 'Not checked', statusOf('Tire'), 'Not checked'),
        row('Wheel', 'Not checked', statusOf('Wheel'), 'Not checked'),
      ],
    },
    {
      label: 'Studs',
      rows: [
        row('Wheel studs', 'No spec entered', statusOf('Wheel studs'), 'Not checked'),
        row('Lug nut torque', '80 ft-lb', 'unknown', null, `${TORQUE_SOURCE}. ${TORQUE_DECISION}\nv1 (superseded): ${TORQUE_V1_SOURCE}`),
      ],
    },
  ];
}

export const PARTS = PART_META.map((meta) => {
  const entries = entriesFor(meta);
  const groups = groupsFor(meta, entries);
  const rows = groups.flatMap((group) => group.rows);
  const defects = entries.reduce((sum, entry) => sum + entry.defects.length, 0);
  return {
    ...meta,
    entries,
    groups,
    status: worst(entries.map((entry) => entry.status)),
    counts: {
      checks: rows.length,
      noData: rows.filter((item) => item.status === 'unknown').length,
      defects,
    },
  };
});

export function partById(id) {
  return PARTS.find((part) => part.id === id) || null;
}

export const LEGEND = [
  { key: 'nodata', label: 'No data' },
  { key: 'watch', label: 'Watch' },
  { key: 'ok', label: 'OK' },
  { key: 'fail', label: 'Needs action' },
];

export function openItemsLine() {
  const defects = PARTS.reduce((sum, part) => sum + part.counts.defects, 0);
  const noData = PARTS.filter((part) => part.status === 'unknown').length;
  if (defects === 0) return `No open defects · ${noData} parts with no data`;
  return `${defects} open defects · ${noData} parts with no data`;
}

export const PANEL_FOOTER = [
  torqueApprovalLine(),
  EXAMPLE_STATUS.readiness.disclaimer,
].filter(Boolean);
