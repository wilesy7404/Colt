import { TORQUE_SOURCE } from './view.js';

export const HEALTH = {
  nodata: { key: 'nodata', label: 'No data', color: 0x6e6e6e, emit: 0x8d8d8d },
  ok: { key: 'ok', label: 'OK', color: 0x146c36, emit: 0x1c9a48 },
  watch: { key: 'watch', label: 'Watch', color: 0x8a5a00, emit: 0xd08912 },
  fail: { key: 'fail', label: 'Needs action', color: 0x8d120e, emit: 0xe10600 },
};

export const HEALTH_CYCLE = ['nodata', 'ok', 'watch', 'fail'];

const RANK = { fail: 4, watch: 3, nodata: 2, ok: 1 };

export function worstStatus(keys) {
  let best = 'ok';
  for (const key of keys) {
    if ((RANK[key] || 0) > (RANK[best] || 0)) best = key;
  }
  return keys.length ? best : 'nodata';
}

export const CHECKLIST = [
  {
    id: 'engine',
    label: 'Engine',
    spec: 'No spec entered',
    items: [
      { id: 'engine-leaks', label: 'Inspect for leaks' },
      { id: 'engine-belts', label: 'Check belts visually' },
      { id: 'engine-hoses', label: 'Look over hoses and clamps' },
    ],
  },
  {
    id: 'drivetrain',
    label: 'Drivetrain',
    spec: 'No spec entered',
    items: [
      { id: 'drive-leaks', label: 'Inspect for leaks' },
      { id: 'drive-visual', label: 'Check the driveline visually' },
    ],
  },
  {
    id: 'front-suspension',
    label: 'Front Suspension',
    spec: 'No spec entered',
    items: [
      { id: 'fs-play', label: 'Look for play or damage' },
      { id: 'fs-boots', label: 'Check boots visually' },
    ],
  },
  {
    id: 'rear-suspension',
    label: 'Rear Suspension',
    spec: 'No spec entered',
    items: [
      { id: 'rs-play', label: 'Look for play or damage' },
      { id: 'rs-boots', label: 'Check boots visually' },
    ],
  },
  {
    id: 'front-brakes',
    label: 'Front Brakes',
    spec: 'No spec entered',
    items: [
      { id: 'fb-pads', label: 'Check pads visually' },
      { id: 'fb-lines', label: 'Look over lines and fluid' },
    ],
  },
  {
    id: 'rear-brakes',
    label: 'Rear Brakes',
    spec: 'No spec entered',
    items: [
      { id: 'rb-pads', label: 'Check pads visually' },
      { id: 'rb-lines', label: 'Look over lines and fluid' },
    ],
  },
  {
    id: 'fuel',
    label: 'Fuel',
    spec: 'No spec entered',
    items: [
      { id: 'fuel-leaks', label: 'Inspect for leaks' },
      { id: 'fuel-cap', label: 'Check the cap and lines' },
    ],
  },
  {
    id: 'exhaust',
    label: 'Exhaust',
    spec: 'No spec entered',
    items: [
      { id: 'ex-leaks', label: 'Look for leaks or damage' },
      { id: 'ex-hangers', label: 'Check hangers visually' },
    ],
  },
  {
    id: 'wheels',
    label: 'Wheels/Tires',
    spec: TORQUE_SOURCE,
    items: [
      { id: 'wheel-tires', label: 'Check tires visually' },
      { id: 'wheel-wheels', label: 'Look over the wheels' },
    ],
  },
];

export function exampleChecks() {
  const seed = {
    engine: 'ok',
    drivetrain: 'ok',
    'front-suspension': 'watch',
    'rear-suspension': 'nodata',
    'front-brakes': 'fail',
    'rear-brakes': 'watch',
    fuel: 'nodata',
    exhaust: 'ok',
    wheels: 'fail',
  };
  const state = {};
  for (const group of CHECKLIST) {
    for (const item of group.items) state[item.id] = seed[group.id] || 'nodata';
  }
  return state;
}

export function groupStatus(group, state) {
  return worstStatus(group.items.map((item) => state[item.id] || 'nodata'));
}

function meshCategory(mesh) {
  if (mesh.userData && mesh.userData.cage) return null;
  let node = mesh;
  while (node) {
    if (node.name === 'roll-cage' || (node.userData && node.userData.cage)) return null;
    node = node.parent;
  }
  if (mesh.userData && mesh.userData.category) return mesh.userData.category;
  node = mesh.parent;
  while (node) {
    if (node.name && node.name.startsWith('wheel_') && !(mesh.userData && mesh.userData.brake)) return 'wheels';
    node = node.parent;
  }
  return null;
}

export function applyOverview(THREE, root, selected) {
  if (!root) return;
  const shell = root.userData.shellMat;
  if (shell) {
    shell.uniforms.uOpacity.value = selected ? 0.28 : 0.4;
    shell.uniforms.uEdge.value = 0.7;
    shell.uniforms.uColor.value.set(0xf7f8fa);
    shell.uniforms.uRim.value.set(0xd5dbe2);
  }
  const mats = root.userData.overviewMats || (root.userData.overviewMats = {});
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material || !obj.material.emissive) return;
    const category = meshCategory(obj);
    if (!category) return;
    if (!obj.userData.baseMat) obj.userData.baseMat = obj.material;
    if (!selected) {
      obj.material = obj.userData.baseMat;
      obj.renderOrder = 0;
      return;
    }
    const on = category === selected;
    const key = on ? 'select' : 'ghost';
    if (!mats[key]) {
      const mat = obj.userData.baseMat.clone();
      mat.transparent = true;
      mat.depthTest = false;
      mat.depthWrite = false;
      if (on) {
        mat.color.set(0x2a2a2a);
        mat.emissive.set(0xe10600);
        mat.emissiveIntensity = 1.05;
        mat.opacity = 1;
      } else {
        mat.color.set(0xc5ccd2);
        mat.emissive.set(0x000000);
        mat.emissiveIntensity = 0;
        mat.opacity = 0.16;
      }
      mats[key] = mat;
    }
    obj.material = mats[key];
    obj.renderOrder = on ? 6 : 3;
  });
  const outlines = root.userData.outlines || {};
  for (const lines of Object.values(outlines)) lines.visible = false;
}

export function applyHealth(THREE, root, byCategory) {
  if (!root) return;
  const shell = root.userData.shellMat;
  if (shell) {
    shell.uniforms.uOpacity.value = 0.42;
    shell.uniforms.uEdge.value = 0.62;
    shell.uniforms.uColor.value.set(0xf4f6f8);
    shell.uniforms.uRim.value.set(0xc5ccd3);
  }
  const mats = root.userData.healthMats || (root.userData.healthMats = {});
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material || !obj.material.emissive) return;
    const category = meshCategory(obj);
    if (!category || !byCategory[category]) return;
    if (!obj.userData.baseMat) obj.userData.baseMat = obj.material;
    const status = HEALTH[byCategory[category]] ? byCategory[category] : 'nodata';
    const key = `${category}:${status}`;
    if (!mats[key]) {
      const mat = obj.userData.baseMat.clone();
      mat.color.set(HEALTH[status].color);
      mat.emissive.set(HEALTH[status].emit);
      mat.emissiveIntensity = status === 'nodata' ? 0.35 : 0.85;
      mat.transparent = true;
      mat.opacity = 1;
      mat.depthTest = false;
      mat.depthWrite = false;
      mats[key] = mat;
    }
    obj.material = mats[key];
    obj.renderOrder = 5;
  });
  const outlines = root.userData.outlines || {};
  for (const lines of Object.values(outlines)) lines.visible = false;
}
