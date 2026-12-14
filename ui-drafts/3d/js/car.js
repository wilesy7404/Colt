// Solid low-poly 2004 Nissan 350Z. No badges, no edge lines.
// Scene space: +X nose, +Y up, +Z left side. Right-handed.
// Length 4.3 m, width about 1.81 m, height about 1.28 m.
// Wheelbase 2.65 m. Front track 1.535 m, rear track 1.545 m.
// Tire radius 0.318 m, so the contact patch sits on y = 0.

const NOSE = 2.15;
const TAIL = -2.15;
const FRONT = 1.325;
const REAR = FRONT - 2.65;
const TIRE_R = 0.318;
const TIRE_W = 0.22;
const RIM_R = 0.21;
const WHEEL_Y = TIRE_R;
const FRONT_Z = 1.535 / 2;
const REAR_Z = 1.545 / 2;
const ROOF = 1.26;

const CROWN = [
  { x: NOSE, y: 0.46 },
  { x: 1.9, y: 0.52 },
  { x: 1.55, y: 0.6 },
  { x: 1.05, y: 0.66 },
  { x: 0.45, y: 0.72 },
  { x: 0.08, y: 0.78 },
  { x: -0.2, y: 1.08 },
  { x: -0.48, y: ROOF },
  { x: -0.78, y: 1.14 },
  { x: -1.1, y: 0.96 },
  { x: -1.5, y: 0.84 },
  { x: -1.9, y: 0.74 },
  { x: TAIL, y: 0.66 },
];

const WIDTH = [
  { x: NOSE, y: 0.62 },
  { x: 1.92, y: 0.78 },
  { x: 1.55, y: 0.9 },
  { x: 1.1, y: 0.9 },
  { x: 0.4, y: 0.89 },
  { x: -0.3, y: 0.9 },
  { x: -0.9, y: 0.92 },
  { x: -1.45, y: 0.93 },
  { x: -1.9, y: 0.86 },
  { x: TAIL, y: 0.78 },
];

const CABIN = [
  { x: 0.22, y: 0 },
  { x: 0.02, y: 0.4 },
  { x: -0.35, y: 0.48 },
  { x: -0.75, y: 0.4 },
  { x: -1.15, y: 0.16 },
  { x: -1.35, y: 0 },
];

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smooth(t) {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
}

function sample(stops, x) {
  if (x >= stops[0].x) return stops[0].y;
  const last = stops[stops.length - 1];
  if (x <= last.x) return last.y;
  for (let i = 0; i < stops.length - 1; i += 1) {
    const a = stops[i];
    const b = stops[i + 1];
    if (x <= a.x && x >= b.x) {
      const t = (a.x - x) / (a.x - b.x);
      return lerp(a.y, b.y, smooth(t));
    }
  }
  return last.y;
}

function archLip(x) {
  let y = 0.2;
  const reach = TIRE_R + 0.1;
  for (const axle of [FRONT, REAR]) {
    const d = Math.abs(x - axle);
    if (d >= reach) continue;
    const s = Math.sqrt(1 - (d / reach) ** 2);
    y = Math.max(y, WHEEL_Y + TIRE_R * 0.42 + s * TIRE_R * 0.5);
  }
  return y;
}

function fenderHump(x) {
  if (x > 0.15) return Math.sin(smooth((x - 0.15) / 1.75) * Math.PI) * 0.15;
  if (x < -1.4) return 0.04;
  return 0;
}

function glassDip(x) {
  if (x < 0.16 && x > -0.28) {
    const t = (x + 0.28) / 0.44;
    return Math.sin(t * Math.PI) * 0.09;
  }
  if (x < -0.7 && x > -1.25) {
    const t = (x + 1.25) / 0.55;
    return Math.sin(Math.min(1, Math.max(0, t)) * Math.PI) * 0.05;
  }
  return 0;
}

function ringAt(x) {
  const w = sample(WIDTH, x);
  const top = sample(CROWN, x);
  const lip = archLip(x);
  const cab = sample(CABIN, x);
  const fender = top + fenderHump(x);
  const dip = glassDip(x);
  const center = top - dip;
  const rail = cab > 0.04 ? cab : w * 0.3;
  const plus = [
    [center, 0],
    [center + dip * 0.35, rail * 0.5],
    [cab > 0.04 ? lerp(top, fender, 0.2) : lerp(center, fender, 0.72), rail],
    [fender, w * 0.76],
    [lerp(fender, lip, 0.32), w],
    [lerp(fender, lip, 0.68), w * 0.98],
    [lip, w * 0.9],
    [Math.min(0.14, lip), 0.22],
  ];
  const ring = plus.slice();
  for (let i = plus.length - 2; i >= 1; i -= 1) ring.push([plus[i][0], -plus[i][1]]);
  return ring;
}

function loftGeometry(THREE, xs) {
  const rings = xs.map((x) => ringAt(x).map(([y, z]) => [x, y, z]));
  const n = rings[0].length;
  const positions = [];
  rings.forEach((ring) => ring.forEach((p) => positions.push(...p)));
  const index = [];
  for (let i = 0; i < rings.length - 1; i += 1) {
    for (let j = 0; j < n; j += 1) {
      const j2 = (j + 1) % n;
      const a = i * n + j;
      const b = i * n + j2;
      const c = (i + 1) * n + j2;
      const d = (i + 1) * n + j;
      index.push(a, d, c, a, c, b);
    }
  }
  const cap = (ringIndex, outward) => {
    const ring = rings[ringIndex];
    const center = positions.length / 3;
    const y = ring.reduce((sum, p) => sum + p[1], 0) / n;
    positions.push(xs[ringIndex], y, 0);
    for (let j = 0; j < n; j += 1) {
      const a = ringIndex * n + j;
      const b = ringIndex * n + ((j + 1) % n);
      index.push(center, outward ? a : b, outward ? b : a);
    }
  };
  cap(0, true);
  cap(rings.length - 1, false);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(index);
  geo.computeVertexNormals();
  return geo;
}

function stations() {
  const xs = [];
  for (let i = 0; i <= 40; i += 1) xs.push(lerp(NOSE, TAIL, i / 40));
  return xs;
}

function curvedGlass(THREE, parent, material, x0, x1, width0, width1) {
  const steps = 16;
  const cols = 8;
  const positions = [];
  const index = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = lerp(x0, x1, t);
    const half = lerp(width0, width1, t) / 2;
    const base = sample(CROWN, x) - glassDip(x) * 0.55;
    for (let c = 0; c <= cols; c += 1) {
      const u = c / cols;
      const z = lerp(-half, half, u);
      const edge = Math.abs(u * 2 - 1);
      const y = base + edge * edge * 0.035;
      positions.push(x, y, z);
    }
    if (i === 0) continue;
    const row = cols + 1;
    const a0 = (i - 1) * row;
    const b0 = i * row;
    for (let c = 0; c < cols; c += 1) {
      index.push(a0 + c, b0 + c, b0 + c + 1, a0 + c, b0 + c + 1, a0 + c + 1);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(index);
  geo.computeVertexNormals();
  parent.add(new THREE.Mesh(geo, material));
}

function sideWindows(THREE, parent, material) {
  for (const sign of [1, -1]) {
    const xs = [];
    for (let i = 0; i <= 12; i += 1) xs.push(lerp(0.02, -1.05, i / 12));
    const positions = [];
    const index = [];
    xs.forEach((x) => {
      const cab = sample(CABIN, x);
      const z = sign * Math.max(0.28, cab * 0.92);
      const roof = sample(CROWN, x) - 0.06;
      const belt = Math.min(roof - 0.08, lerp(0.86, 0.78, (0.02 - x) / 1.07));
      positions.push(x, roof, z, x, belt, z);
    });
    for (let i = 0; i < xs.length - 1; i += 1) {
      const a = i * 2;
      index.push(a, a + 1, a + 3, a, a + 3, a + 2);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setIndex(index);
    geo.computeVertexNormals();
    parent.add(new THREE.Mesh(geo, material));
  }
}

function makeWheel(THREE, parent, x, z, part) {
  const spin = new THREE.Group();
  spin.name = `wheel_${part}`;
  spin.position.set(x, WHEEL_Y, z);
  const side = z > 0 ? 1 : -1;
  const tireMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.7, metalness: 0.04 });
  const rimMat = new THREE.MeshStandardMaterial({ color: 0xc5c5c0, roughness: 0.35, metalness: 0.62 });
  const brakeMat = new THREE.MeshStandardMaterial({ color: 0x2c2c2c, roughness: 0.45, metalness: 0.4 });
  const tire = new THREE.Mesh(
    new THREE.TorusGeometry((TIRE_R + RIM_R) / 2, (TIRE_R - RIM_R) / 2, 12, 32),
    tireMat,
  );
  spin.add(tire);
  const brake = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 0.016, 24), brakeMat);
  brake.rotation.x = Math.PI / 2;
  brake.position.z = -side * 0.02;
  spin.add(brake);
  const lip = new THREE.Mesh(new THREE.TorusGeometry(RIM_R, 0.016, 8, 28), rimMat);
  lip.position.z = side * 0.02;
  spin.add(lip);
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.028, 14), rimMat);
  hub.rotation.x = Math.PI / 2;
  hub.position.z = side * 0.03;
  spin.add(hub);
  for (let i = 0; i < 5; i += 1) {
    const angle = (i / 5) * Math.PI * 2 + 0.25;
    const spoke = new THREE.Mesh(new THREE.BoxGeometry(0.036, RIM_R * 0.74, 0.016), rimMat);
    spoke.position.set(Math.cos(angle) * RIM_R * 0.4, Math.sin(angle) * RIM_R * 0.4, side * 0.028);
    spoke.rotation.z = angle - Math.PI / 2;
    spin.add(spoke);
  }
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(TIRE_R + 0.015, 0.012, 8, 28),
    new THREE.MeshBasicMaterial({ color: 0xe10600 }),
  );
  ring.name = 'focus-ring';
  ring.visible = false;
  ring.raycast = () => {};
  spin.add(ring);
  parent.add(spin);
  return spin;
}

export function createCar(THREE) {
  const group = new THREE.Group();
  group.name = 'procedural-350z';
  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0xededeb,
    roughness: 0.58,
    metalness: 0.06,
    envMapIntensity: 0.12,
  });
  const glassMat = new THREE.MeshPhysicalMaterial({
    color: 0x1a2430,
    roughness: 0.04,
    metalness: 0.2,
    transmission: 0.72,
    thickness: 0.08,
    transparent: true,
    opacity: 0.78,
    envMapIntensity: 1.35,
    side: THREE.DoubleSide,
  });
  const lampMat = new THREE.MeshPhysicalMaterial({
    color: 0x9eb0c0,
    roughness: 0.08,
    metalness: 0.1,
    transmission: 0.4,
    thickness: 0.08,
    transparent: true,
    opacity: 0.9,
    envMapIntensity: 1,
  });
  const tailMat = new THREE.MeshStandardMaterial({
    color: 0x6a2420,
    roughness: 0.35,
    metalness: 0.2,
    emissive: 0x2a0c0a,
    emissiveIntensity: 0.4,
  });
  const intakeMat = new THREE.MeshStandardMaterial({ color: 0x2a2a2a, roughness: 0.6, metalness: 0.1 });

  const body = new THREE.Mesh(loftGeometry(THREE, stations()), bodyMat);
  body.name = 'body';
  group.add(body);

  curvedGlass(THREE, group, glassMat, 0.12, -0.22, 0.7, 0.5);
  curvedGlass(THREE, group, glassMat, -0.78, -1.16, 0.46, 0.12);
  sideWindows(THREE, group, glassMat);

  const intake = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.12, 0.72), intakeMat);
  intake.position.set(2.08, 0.32, 0);
  group.add(intake);

  for (const sign of [1, -1]) {
    const pod = new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 12), lampMat);
    pod.scale.set(0.55, 1.2, 0.36);
    pod.position.set(1.78, 0.64, sign * 0.7);
    pod.rotation.z = -0.65;
    pod.rotation.y = sign * 0.4;
    group.add(pod);
    const tail = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.08, 0.48), tailMat);
    tail.position.set(-2.1, 0.64, sign * 0.36);
    group.add(tail);
  }

  for (const [x, z, part] of [
    [FRONT, FRONT_Z, 'lf'],
    [FRONT, -FRONT_Z, 'rf'],
    [REAR, REAR_Z, 'lr'],
    [REAR, -REAR_Z, 'rr'],
  ]) {
    makeWheel(THREE, group, x, z, part);
  }

  return { group };
}

export const WHEEL_HUBS = {
  lf: [FRONT, WHEEL_Y, FRONT_Z],
  rf: [FRONT, WHEEL_Y, -FRONT_Z],
  lr: [REAR, WHEEL_Y, REAR_Z],
  rr: [REAR, WHEEL_Y, -REAR_Z],
};

export function createContactShadow(THREE) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createRadialGradient(256, 128, 16, 256, 128, 210);
  gradient.addColorStop(0, 'rgba(17,17,17,0.28)');
  gradient.addColorStop(0.45, 'rgba(17,17,17,0.1)');
  gradient.addColorStop(1, 'rgba(17,17,17,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 512, 256);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(4.8, 2.2),
    new THREE.MeshBasicMaterial({
      map: new THREE.CanvasTexture(canvas),
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    }),
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.006;
  mesh.raycast = () => {};
  mesh.name = 'contact-shadow';
  return mesh;
}
