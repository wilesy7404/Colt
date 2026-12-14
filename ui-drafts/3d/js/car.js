// Lofted low-poly 2004 Nissan 350Z. No Nissan marks.
// +X nose, +Y up, +Z left side.
// About 4.3 m long, 1.8 m wide, 1.28 m tall, 2.65 m wheelbase.
// Windshield base is near mid-wheelbase. Roof is about 2.5 tire diameters up.

const FRONT = 1.32;
const REAR = FRONT - 2.65;
const TIRE_R = 0.3;
const TIRE_W = 0.18;
const RIM_R = 0.23;
const WHEEL_Y = TIRE_R;
const WHEEL_Z = 0.78;
const ROOF = 1.27;

const CROWN = [
  { x: 2.16, y: 0.5 },
  { x: 1.9, y: 0.58 },
  { x: 1.5, y: 0.66 },
  { x: 0.75, y: 0.74 },
  { x: 0.1, y: 0.8 },
  { x: -0.18, y: 1.12 },
  { x: -0.42, y: ROOF },
  { x: -0.7, y: 1.2 },
  { x: -1.05, y: 1.02 },
  { x: -1.45, y: 0.86 },
  { x: -1.85, y: 0.78 },
  { x: -2.14, y: 0.7 },
];

const WIDTH = [
  { x: 2.16, y: 0.74 },
  { x: 1.95, y: 0.84 },
  { x: 1.55, y: 0.92 },
  { x: 1.15, y: 0.93 },
  { x: 0.55, y: 0.91 },
  { x: 0.05, y: 0.9 },
  { x: -0.45, y: 0.91 },
  { x: -0.95, y: 0.93 },
  { x: -1.4, y: 0.94 },
  { x: -1.8, y: 0.9 },
  { x: -2.14, y: 0.86 },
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
  const bulge = x > 0.2 ? smooth((x - 0.2) / 1.4) * 0.18 : (x < -1.35 ? 0.08 : 0.02);
  const fender = top + bulge;
  const rail = cab > 0.08 ? cab : w * 0.22;
  const plus = [
    [top, 0],
    [top - 0.01, rail * 0.62],
    [lerp(top, fender, cab > 0.08 ? 0.15 : 0.55), rail],
    [fender, w * 0.78],
    [lerp(fender, bot, 0.28), w],
    [lerp(fender, bot, 0.62), w * 0.97],
    [bot, bot > 0.32 ? w * 0.93 : w * 0.74],
    [bot + 0.01, 0.2],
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
    color: 0xededeb,
    roughness: 0.52,
    metalness: 0.04,
    envMapIntensity: 0.7,
  });
  const glassMat = new THREE.MeshPhysicalMaterial({
    color: 0x22262c,
    roughness: 0.06,
    metalness: 0.08,
    transmission: 0.45,
    thickness: 0.2,
    transparent: true,
    opacity: 0.85,
    envMapIntensity: 1.15,
    side: THREE.DoubleSide,
  });
  const lampMat = new THREE.MeshPhysicalMaterial({
    color: 0x1a1c20,
    roughness: 0.08,
    metalness: 0.2,
    transmission: 0.35,
    thickness: 0.12,
    transparent: true,
    opacity: 0.88,
    envMapIntensity: 1.2,
  });
  const edgeMat = new THREE.LineBasicMaterial({ color: 0x111111 });
  const sillMat = new THREE.LineBasicMaterial({ color: 0xe10600, transparent: true, opacity: 0.55 });
  const focusMat = new THREE.LineBasicMaterial({ color: 0xe10600 });

  const body = new THREE.Mesh(loftGeometry(THREE, stations(), ringAt), bodyMat);
  body.name = 'body';
  group.add(body);

  addFlushGlass(THREE, group, glassMat);

  const hoodLine = smoothLine(THREE, group, edgeMat.clone(), (x) => new THREE.Vector3(x, sample(CROWN, x) + 0.008, 0), 0.15, 2.02);
  const cowlLine = smoothLine(THREE, group, edgeMat.clone(), (t) => {
    const z = lerp(-0.55, 0.55, t);
    return new THREE.Vector3(0.08, 0.8, z);
  }, 0, 1, 18);
  for (const sign of [1, -1]) {
    smoothLine(THREE, group, edgeMat, (x) => {
      const top = sample(CROWN, x);
      const bot = archBottom(x);
      const y = lerp(bot, top, 0.4);
      return new THREE.Vector3(x, y, sign * sample(WIDTH, x) * 0.98);
    }, -2.0, 2.02, 48);
    smoothLine(THREE, group, sillMat, (x) => new THREE.Vector3(x, 0.2, sign * 0.66), -1.6, 0.9, 24);
    for (const axle of [FRONT, REAR]) {
      const arch = [];
      const z = sign * (WHEEL_Z + TIRE_W / 2 + 0.015);
      for (let a = 0.2; a <= Math.PI - 0.2; a += 0.08) {
        arch.push(new THREE.Vector3(
          axle + Math.cos(a) * (TIRE_R + 0.025),
          WHEEL_Y + Math.sin(a) * (TIRE_R + 0.025),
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

  for (const sign of [1, -1]) {
    const pod = new THREE.Mesh(new THREE.SphereGeometry(0.13, 16, 12), lampMat);
    pod.scale.set(0.62, 1.35, 0.42);
    pod.position.set(1.62, 0.7, sign * 0.62);
    pod.rotation.z = -0.7;
    pod.rotation.y = sign * 0.45;
    group.add(pod);
    const tail = new THREE.Mesh(new THREE.BoxGeometry(0.025, 0.07, 0.5), lampMat);
    tail.position.set(-2.1, 0.66, sign * 0.42);
    group.add(tail);
  }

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
    glassMat.opacity = dim ? 0.28 : 0.85;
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

function smoothLine(THREE, parent, material, at, from, to, steps = 36) {
  const pts = [];
  for (let i = 0; i <= steps; i += 1) pts.push(at(lerp(from, to, i / steps)));
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), material);
  parent.add(line);
  return line;
}

function glassStrip(THREE, parent, material, x0, x1, width0, width1, lift) {
  const steps = 10;
  const positions = [];
  const index = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = lerp(x0, x1, t);
    const y = sample(CROWN, x) + lift;
    const half = lerp(width0, width1, t) / 2;
    positions.push(x, y, -half, x, y, half);
    if (i === 0) continue;
    const a = (i - 1) * 2;
    index.push(a, a + 2, a + 3, a, a + 3, a + 1);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(index);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, material);
  parent.add(mesh);
  return mesh;
}

function addFlushGlass(THREE, parent, material) {
  glassStrip(THREE, parent, material, 0.16, -0.16, 0.78, 0.62, 0.012);
  glassStrip(THREE, parent, material, -0.58, -1.12, 0.62, 0.06, 0.012);
  for (const sign of [1, -1]) {
    const positions = [
      0.02, 0.9, sign * 0.5,
      -0.42, 1.02, sign * 0.46,
      -0.88, 0.84, sign * 0.36,
    ];
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.computeVertexNormals();
    parent.add(new THREE.Mesh(geo, material));
  }
}

function makeWheel(THREE, parent, x, z, part) {
  const spin = new THREE.Group();
  spin.position.set(x, WHEEL_Y, z);
  const side = z > 0 ? 1 : -1;
  const tireMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.72, metalness: 0.05 });
  const rimMat = new THREE.MeshStandardMaterial({ color: 0xc8c8c4, roughness: 0.35, metalness: 0.6 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x2a2a2a, roughness: 0.4, metalness: 0.4 });
  const mark = (mesh) => {
    mesh.userData.part = part;
    return mesh;
  };
  const tire = mark(new THREE.Mesh(
    new THREE.TorusGeometry((TIRE_R + RIM_R) / 2, (TIRE_R - RIM_R) / 2, 10, 28),
    tireMat,
  ));
  spin.add(tire);
  const brake = mark(new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 0.018, 20), darkMat));
  brake.rotation.x = Math.PI / 2;
  brake.position.z = -side * 0.012;
  spin.add(brake);
  const rim = mark(new THREE.Mesh(
    new THREE.TorusGeometry(RIM_R, 0.018, 8, 24),
    rimMat,
  ));
  rim.position.z = side * 0.02;
  spin.add(rim);
  const hub = mark(new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.03, 12), rimMat));
  hub.rotation.x = Math.PI / 2;
  hub.position.z = side * 0.03;
  spin.add(hub);
  for (let i = 0; i < 5; i += 1) {
    const angle = (i / 5) * Math.PI * 2 + 0.2;
    const spoke = mark(new THREE.Mesh(new THREE.BoxGeometry(0.038, RIM_R * 0.72, 0.016), rimMat));
    spoke.position.set(Math.cos(angle) * RIM_R * 0.42, Math.sin(angle) * RIM_R * 0.42, side * 0.028);
    spoke.rotation.z = angle - Math.PI / 2;
    spin.add(spoke);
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
  gradient.addColorStop(0, 'rgba(17,17,17,0.34)');
  gradient.addColorStop(0.28, 'rgba(17,17,17,0.14)');
  gradient.addColorStop(0.62, 'rgba(17,17,17,0.04)');
  gradient.addColorStop(1, 'rgba(17,17,17,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 512, 256);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(4.6, 2.15),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(canvas), transparent: true, depthWrite: false }),
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.008;
  mesh.raycast = () => {};
  return mesh;
}
