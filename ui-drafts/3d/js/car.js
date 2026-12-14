// Lofted low-poly 2004 Nissan 350Z. No Nissan marks.
// +X nose, +Y up, +Z left side.
// About 4.3 m long, 1.8 m wide, 1.28 m tall, 2.65 m wheelbase.
// Windshield base is near mid-wheelbase. Roof is about 2.5 tire diameters up.

const FRONT = 1.32;
const REAR = FRONT - 2.65;
const TIRE_R = 0.255;
const TIRE_W = 0.2;
const RIM_R = 0.175;
const WHEEL_Y = TIRE_R;
const WHEEL_Z = 0.78;
const ROOF = 1.27;

const CROWN = [
  { x: 2.16, y: 0.4 },
  { x: 1.85, y: 0.52 },
  { x: 1.45, y: 0.64 },
  { x: 0.7, y: 0.74 },
  { x: 0.08, y: 0.8 },
  { x: -0.22, y: 1.18 },
  { x: -0.48, y: ROOF },
  { x: -0.78, y: 1.16 },
  { x: -1.15, y: 0.92 },
  { x: -1.55, y: 0.74 },
  { x: -1.9, y: 0.7 },
  { x: -2.14, y: 0.58 },
];

const WIDTH = [
  { x: 2.16, y: 0.55 },
  { x: 1.9, y: 0.78 },
  { x: 1.45, y: 0.9 },
  { x: 0.85, y: 0.86 },
  { x: 0.15, y: 0.8 },
  { x: -0.35, y: 0.74 },
  { x: -0.85, y: 0.9 },
  { x: -1.35, y: 0.92 },
  { x: -1.75, y: 0.86 },
  { x: -2.14, y: 0.76 },
];

const CABIN = [
  { x: 0.2, y: 0 },
  { x: 0.05, y: 0.58 },
  { x: -0.35, y: 0.52 },
  { x: -0.85, y: 0.46 },
  { x: -1.2, y: 0.2 },
  { x: -1.45, y: 0 },
];

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smooth(t) {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

function sample(keys, x) {
  if (x >= keys[0].x) return keys[0].y;
  const last = keys[keys.length - 1];
  if (x <= last.x) return last.y;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const a = keys[i];
    const b = keys[i + 1];
    if (x <= a.x && x >= b.x) return lerp(a.y, b.y, smooth((a.x - x) / (a.x - b.x)));
  }
  return last.y;
}

function archBottom(x) {
  let y = 0.16;
  for (const axle of [FRONT, REAR]) {
    const reach = 0.42;
    const d = Math.abs(x - axle);
    if (d >= reach) continue;
    const lift = Math.sqrt(1 - (d / reach) ** 2);
    y = Math.max(y, lerp(0.16, WHEEL_Y + TIRE_R * 0.82, lift));
  }
  return y;
}

function ringAt(x) {
  const w = sample(WIDTH, x);
  const top = sample(CROWN, x);
  const bot = archBottom(x);
  const cab = sample(CABIN, x);
  const shoulder = lerp(bot, top, cab > 0.05 ? 0.36 : 0.5);
  const plus = [
    [top, 0],
    [top - 0.012, cab > 0.05 ? cab * 0.45 : w * 0.22],
    [lerp(shoulder, top, 0.78), cab > 0.05 ? cab : w * 0.48],
    [shoulder, Math.min(w, cab > 0.05 ? cab + 0.16 : w * 0.96)],
    [lerp(bot, shoulder, 0.55), w],
    [lerp(bot, shoulder, 0.18), w * 0.985],
    [bot, bot > 0.32 ? w * 0.96 : w * 0.7],
    [bot + 0.01, 0.16],
  ];
  const ring = plus.slice();
  for (let i = plus.length - 2; i >= 1; i -= 1) ring.push([plus[i][0], -plus[i][1]]);
  return ring;
}

function loftGeometry(THREE, xs, ringFn) {
  const rings = xs.map((x) => ringFn(x).map(([y, z]) => [x, y, z]));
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
  const nose = rings[0];
  const noseCenter = positions.length / 3;
  positions.push(xs[0], nose.reduce((s, p) => s + p[1], 0) / n, 0);
  for (let j = 0; j < n; j += 1) index.push(noseCenter, j, (j + 1) % n);
  const tailI = rings.length - 1;
  const tailCenter = positions.length / 3;
  const tail = rings[tailI];
  positions.push(xs[tailI], tail.reduce((s, p) => s + p[1], 0) / n, 0);
  for (let j = 0; j < n; j += 1) {
    const a = tailI * n + j;
    const b = tailI * n + ((j + 1) % n);
    index.push(tailCenter, b, a);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(index);
  geo.computeVertexNormals();
  return geo;
}

function stations() {
  const xs = [];
  for (let i = 0; i <= 28; i += 1) xs.push(lerp(2.16, -2.14, i / 28));
  return xs;
}

export function createCar(THREE) {
  const group = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0xf4f4f5,
    roughness: 0.46,
    metalness: 0.06,
  });
  const glassMat = new THREE.MeshStandardMaterial({
    color: 0x1c1c1c,
    roughness: 0.12,
    metalness: 0.72,
    transparent: true,
    opacity: 0.96,
    side: THREE.DoubleSide,
  });
  const lampMat = new THREE.MeshStandardMaterial({
    color: 0x161616,
    roughness: 0.28,
    metalness: 0.45,
  });
  const edgeMat = new THREE.LineBasicMaterial({ color: 0x111111 });
  const sillMat = new THREE.LineBasicMaterial({ color: 0xe10600, transparent: true, opacity: 0.55 });
  const focusMat = new THREE.LineBasicMaterial({ color: 0xe10600 });

  const body = new THREE.Mesh(loftGeometry(THREE, stations(), ringAt), bodyMat);
  body.name = 'body';
  group.add(body);

  addFlushGlass(THREE, group, glassMat);

  const belt = [];
  const beltR = [];
  const hood = [];
  for (let x = 2.05; x >= -2.0; x -= 0.12) {
    const ring = ringAt(x);
    belt.push(new THREE.Vector3(x, ring[3][0] + 0.004, ring[3][1]));
    beltR.push(new THREE.Vector3(x, ring[3][0] + 0.004, -ring[3][1]));
    if (x > 0.05) hood.push(new THREE.Vector3(x, sample(CROWN, x) + 0.006, 0));
  }
  group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(belt), edgeMat));
  group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(beltR), edgeMat));
  const hoodLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints(hood), edgeMat.clone());
  group.add(hoodLine);

  const cowl = [];
  const cowlRing = ringAt(0.02);
  cowl.push(new THREE.Vector3(0.02, cowlRing[2][0], cowlRing[2][1]));
  cowl.push(new THREE.Vector3(0.02, cowlRing[1][0], 0));
  cowl.push(new THREE.Vector3(0.02, cowlRing[2][0], -cowlRing[2][1]));
  const cowlLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints(cowl), edgeMat.clone());
  group.add(cowlLine);

  for (const sign of [1, -1]) {
    const pts = [];
    for (let x = 0.95; x >= -1.65; x -= 0.15) pts.push(new THREE.Vector3(x, 0.2, sign * 0.62));
    group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), sillMat));
    for (const axle of [FRONT, REAR]) {
      const arch = [];
      const z = sign * (WHEEL_Z + TIRE_W / 2 + 0.02);
      for (let a = 0.25; a <= Math.PI - 0.25; a += 0.18) {
        arch.push(new THREE.Vector3(
          axle + Math.cos(a) * (TIRE_R + 0.03),
          WHEEL_Y + Math.sin(a) * (TIRE_R + 0.03),
          z,
        ));
      }
      group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(arch), edgeMat));
    }
  }

  const lip = new THREE.Mesh(
    new THREE.BoxGeometry(0.06, 0.035, 1.35),
    bodyMat,
  );
  lip.position.set(-1.78, sample(CROWN, -1.78) + 0.04, 0);
  group.add(lip);

  const lamp = (w, h, d, x, y, z) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), lampMat);
    mesh.position.set(x, y, z);
    group.add(mesh);
    return mesh;
  };
  lamp(0.04, 0.028, 0.34, 2.1, 0.48, 0.38);
  lamp(0.04, 0.028, 0.34, 2.1, 0.48, -0.38);
  lamp(0.02, 0.025, 0.3, -2.12, 0.52, 0.4);
  lamp(0.02, 0.025, 0.3, -2.12, 0.52, -0.4);

  const wheels = [];
  const wheelRecords = [];
  for (const [x, z, part] of [
    [FRONT, WHEEL_Z, 'lf'],
    [FRONT, -WHEEL_Z, 'rf'],
    [REAR, WHEEL_Z, 'lr'],
    [REAR, -WHEEL_Z, 'rr'],
  ]) {
    const built = makeWheel(THREE, group, x, z, part);
    wheels.push(built.spin);
    wheelRecords.push(built);
  }

  const anchors = {};
  const place = (part, x, y, z) => {
    const node = new THREE.Object3D();
    node.position.set(x, y, z);
    group.add(node);
    anchors[part] = node;
  };
  place('lf', FRONT, WHEEL_Y + TIRE_R + 0.05, WHEEL_Z);
  place('rf', FRONT, WHEEL_Y + TIRE_R + 0.05, -WHEEL_Z);
  place('lr', REAR, WHEEL_Y + TIRE_R + 0.05, WHEEL_Z);
  place('rr', REAR, WHEEL_Y + TIRE_R + 0.05, -WHEEL_Z);
  place('engine', 1.15, sample(CROWN, 1.15) + 0.05, 0);
  place('fluids', -0.35, sample(CROWN, -0.35) + 0.06, 0);
  place('suspension', 0.05, 0.22, 0.7);

  const pick = [];
  group.traverse((obj) => {
    if (obj.isMesh) pick.push(obj);
  });
  group.add(makeShadow(THREE));

  function setFocus(partId) {
    const dim = Boolean(partId);
    bodyMat.transparent = dim;
    bodyMat.opacity = dim ? 0.4 : 1;
    glassMat.opacity = dim ? 0.22 : 0.96;
    bodyMat.needsUpdate = true;
    hoodLine.material.color.set(partId === 'engine' ? 0xe10600 : 0x111111);
    cowlLine.material.color.set(partId === 'fluids' ? 0xe10600 : 0x111111);
    sillMat.opacity = partId === 'suspension' ? 1 : 0.5;
    for (const wheel of wheelRecords) {
      const on = wheel.part === partId;
      wheel.tire.material.transparent = dim && !on;
      wheel.tire.material.opacity = !dim || on ? 1 : 0.28;
      wheel.rim.material.transparent = dim && !on;
      wheel.rim.material.opacity = !dim || on ? 1 : 0.28;
      wheel.ring.visible = on;
    }
  }

  return { group, pick, anchors, wheels, setFocus };
}

function addFlushGlass(THREE, parent, material) {
  const positions = [];
  const index = [];
  const half = 0.4;
  const xs = [];
  for (let x = 0.1; x >= -1.22; x -= 0.07) xs.push(x);
  xs.forEach((x, i) => {
    const y = sample(CROWN, x) + 0.022;
    positions.push(x, y, -half, x, y, half);
    if (i === 0) return;
    const a = (i - 1) * 2;
    index.push(a, a + 1, a + 3, a, a + 3, a + 2);
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(index);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, material);
  mesh.name = 'glass';
  parent.add(mesh);
}

function makeWheel(THREE, parent, x, z, part) {
  const spin = new THREE.Group();
  spin.position.set(x, WHEEL_Y, z);
  const align = new THREE.Group();
  align.rotation.x = Math.PI / 2;
  spin.add(align);
  const side = z > 0 ? 1 : -1;
  const tireMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.72, metalness: 0.05 });
  const rimMat = new THREE.MeshStandardMaterial({ color: 0xf7f7f7, roughness: 0.32, metalness: 0.55 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x2a2a2a, roughness: 0.4, metalness: 0.4 });
  const mark = (mesh) => {
    mesh.userData.part = part;
    return mesh;
  };
  const tire = mark(new THREE.Mesh(new THREE.CylinderGeometry(TIRE_R, TIRE_R, TIRE_W, 24), tireMat));
  align.add(tire);
  const rim = mark(new THREE.Mesh(new THREE.CylinderGeometry(RIM_R, RIM_R, TIRE_W + 0.012, 20), rimMat));
  rim.position.y = side * 0.004;
  align.add(rim);
  const disc = mark(new THREE.Mesh(new THREE.CylinderGeometry(RIM_R * 0.42, RIM_R * 0.42, 0.02, 12), darkMat));
  disc.position.y = side * 0.012;
  align.add(disc);
  for (let i = 0; i < 5; i += 1) {
    const angle = (i / 5) * Math.PI * 2;
    const spoke = mark(new THREE.Mesh(new THREE.BoxGeometry(0.028, 0.02, RIM_R * 0.92), rimMat));
    spoke.position.set(Math.sin(angle) * RIM_R * 0.42, side * 0.016, Math.cos(angle) * RIM_R * 0.42);
    spoke.rotation.y = -angle;
    align.add(spoke);
  }
  parent.add(spin);
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(TIRE_R + 0.02, 0.012, 8, 28),
    new THREE.MeshBasicMaterial({ color: 0xe10600 }),
  );
  ring.position.set(x, WHEEL_Y, z);
  ring.visible = false;
  ring.raycast = () => {};
  parent.add(ring);
  return { spin, part, tire, rim, ring };
}

function makeShadow(THREE) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createRadialGradient(256, 128, 20, 256, 128, 220);
  gradient.addColorStop(0, 'rgba(17,17,17,0.16)');
  gradient.addColorStop(0.55, 'rgba(17,17,17,0.05)');
  gradient.addColorStop(1, 'rgba(17,17,17,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 512, 256);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(5.6, 2.5),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(canvas), transparent: true, depthWrite: false }),
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.008;
  mesh.raycast = () => {};
  return mesh;
}
