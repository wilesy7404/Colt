// Ghost shell over a solid inner frame. The shell fresnel is #111 so the
// silhouette reads on a white page. Red is kept for the selected part.

export function makeShellMaterial(THREE, variant) {
  const named = variant === 'black' ? 'black' : 'silver';
  const silver = named === 'silver';
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    side: THREE.DoubleSide,
    uniforms: {
      uColor: { value: new THREE.Color(silver ? 0x8e949b : 0x101010) },
      uRim: { value: new THREE.Color(0x111111) },
      uOpacity: { value: silver ? 0.3 : 0.74 },
    },
    vertexShader: `
      varying vec3 vNormal;
      varying vec3 vWorld;
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vWorld = world.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * world;
      }
    `,
    fragmentShader: `
      varying vec3 vNormal;
      varying vec3 vWorld;
      uniform vec3 uColor;
      uniform vec3 uRim;
      uniform float uOpacity;
      void main() {
        vec3 viewDir = normalize(cameraPosition - vWorld);
        float fresnel = pow(1.0 - abs(dot(normalize(vNormal), viewDir)), 2.4);
        float alpha = mix(uOpacity, 0.9, fresnel);
        vec3 color = mix(uColor, uRim, fresnel);
        gl_FragColor = vec4(color, alpha);
      }
    `,
  });
}

function solidMaterial(THREE, color, metalness, roughness) {
  return new THREE.MeshStandardMaterial({ color, metalness, roughness });
}

function hotMaterial(THREE, color) {
  return new THREE.MeshStandardMaterial({
    color,
    metalness: 0.15,
    roughness: 0.4,
    emissive: 0xe10600,
    emissiveIntensity: 0.55,
  });
}

function findNamed(root, pattern) {
  const re = new RegExp(pattern, 'i');
  let found = null;
  root.traverse((obj) => {
    if (!found && obj.name && re.test(obj.name)) found = obj;
  });
  return found;
}

function toLocal(THREE, root, obj) {
  const world = new THREE.Vector3();
  obj.getWorldPosition(world);
  return root.worldToLocal(world.clone());
}

function addOutline(THREE, mesh) {
  const edges = new THREE.LineSegments(
    new THREE.EdgesGeometry(mesh.geometry, 28),
    new THREE.LineBasicMaterial({ color: 0xe10600 }),
  );
  edges.name = 'focus-ring';
  edges.userData.part = mesh.userData.part;
  edges.visible = false;
  edges.raycast = () => {};
  mesh.add(edges);
}

// stock size, confirmed by Colton 2026-12-14
// Front 225/45R18, rear 245/45R18. Not shown in the UI.
function tireProfile(THREE, overallRadius, sectionWidth) {
  const half = sectionWidth / 2;
  const rimR = 0.2286;
  const y0 = -half;
  const y1 = half;
  const wall = 0.012;
  const tread = overallRadius;
  const pts = [
    [rimR + 0.006, y0],
    [rimR + 0.012, y0 + 0.003],
    [tread - 0.001, y0 + wall],
    [tread, y0 + wall + 0.001],
  ];
  const tread0 = y0 + wall + 0.001;
  const tread1 = y1 - wall - 0.001;
  pts.push([tread, tread0]);
  for (let i = 1; i <= 4; i += 1) {
    const y = tread0 + ((tread1 - tread0) * i) / 5;
    pts.push([tread, y - 0.007], [tread - 0.014, y], [tread, y + 0.007]);
  }
  pts.push(
    [tread, tread1],
    [tread - 0.001, y1 - wall],
    [rimR + 0.012, y1 - 0.003],
    [rimR + 0.006, y1],
  );
  const geo = new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), 64);
  geo.rotateX(Math.PI / 2);
  return geo;
}

function markPart(mesh, part, solid, hot) {
  mesh.userData.inner = true;
  mesh.userData.part = part;
  mesh.userData.solidMat = solid;
  mesh.userData.hotMat = hot;
}

function partVariant(build, id) {
  const hit = build && Array.isArray(build.parts) ? build.parts.find((item) => item.id === id) : null;
  return hit && hit.variant === 'aftermarket' ? 'aftermarket' : 'factory';
}

function castSpoke(THREE) {
  const shape = new THREE.Shape();
  const inner = 0.05;
  const outer = 0.198;
  shape.moveTo(inner, -0.004);
  shape.lineTo(inner + 0.012, -0.01);
  shape.lineTo(outer - 0.014, -0.016);
  shape.lineTo(outer, -0.007);
  shape.lineTo(outer, 0.007);
  shape.lineTo(outer - 0.014, 0.016);
  shape.lineTo(inner + 0.012, 0.01);
  shape.lineTo(inner, 0.004);
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, { depth: 0.014, bevelEnabled: false, curveSegments: 1 });
  geo.translate(0, 0, -0.007);
  return geo;
}

function addWheel(THREE, parent, part, position, materials, build) {
  const rear = part === 'lr' || part === 'rr';
  const overallRadius = rear ? 0.339 : 0.33;
  const sectionWidth = rear ? 0.245 : 0.225;
  const group = new THREE.Group();
  group.name = `part-${part}`;
  group.position.copy(position);
  group.userData.part = part;
  const spin = new THREE.Group();
  spin.name = `wheel_${part}`;
  group.add(spin);
  const face = position.z >= 0 ? 1 : -1;
  const tire = new THREE.Mesh(tireProfile(THREE, overallRadius, sectionWidth), materials.tire);
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.198, 0.198, sectionWidth * 0.42, 24, 1, true), materials.wheel);
  barrel.rotation.x = Math.PI / 2;
  // TorusGeometry already lies in XY, so the ring is the wheel face. Do not tip it onto XZ.
  const lip = new THREE.Mesh(new THREE.TorusGeometry(0.206, 0.007, 6, 28), materials.wheel);
  lip.position.z = face * 0.02;
  const spokeGeo = castSpoke(THREE);
  for (let i = 0; i < 10; i += 1) {
    const spoke = new THREE.Mesh(spokeGeo, materials.wheel);
    spoke.rotation.order = 'ZXY';
    spoke.rotation.z = (i / 10) * Math.PI * 2 + 0.04;
    spoke.rotation.x = face * 0.26;
    spoke.position.z = face * 0.02;
    markPart(spoke, part, materials.wheel, materials.hot);
    spin.add(spoke);
  }
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.034, 0.016, 16), materials.wheel);
  hub.rotation.x = Math.PI / 2;
  hub.position.z = face * 0.034;
  const holeGeo = new THREE.CylinderGeometry(0.0065, 0.0065, 0.008, 8);
  for (let i = 0; i < 5; i += 1) {
    const hole = new THREE.Mesh(holeGeo, materials.rim);
    const angle = (i / 5) * Math.PI * 2 - Math.PI / 2;
    hole.rotation.x = Math.PI / 2;
    hole.position.set(Math.cos(angle) * 0.018, Math.sin(angle) * 0.018, face * 0.04);
    markPart(hole, part, materials.rim, materials.hot);
    spin.add(hole);
  }
  spin.add(tire, barrel, lip, hub);
  const aftermarketRotor = partVariant(build, 'brakes') === 'aftermarket';
  const rotorRadius = aftermarketRotor ? 0.15 : 0.14;
  const rotor = new THREE.Group();
  for (const z of [-0.008, 0.008]) {
    const disc = new THREE.Mesh(new THREE.CylinderGeometry(rotorRadius, rotorRadius, 0.005, 18), materials.brake);
    disc.rotation.x = Math.PI / 2;
    disc.position.z = z;
    rotor.add(disc);
  }
  for (let i = 0; i < 10; i += 1) {
    const vane = new THREE.Mesh(new THREE.BoxGeometry(rotorRadius * 0.42, 0.008, 0.01), materials.brake);
    const angle = (i / 10) * Math.PI * 2;
    vane.position.set(Math.cos(angle) * rotorRadius * 0.55, Math.sin(angle) * rotorRadius * 0.55, 0);
    vane.rotation.z = angle;
    rotor.add(vane);
  }
  rotor.position.z = face * 0.012;
  group.add(rotor);
  const caliper = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.038, 0.036), materials.caliper);
  caliper.position.set(-rotorRadius * 0.55, rotorRadius * 0.45, face * 0.016);
  const padMat = partVariant(build, 'pads') === 'aftermarket' ? materials.pad : materials.brake;
  const pad = new THREE.Mesh(new THREE.BoxGeometry(0.028, 0.055, 0.012), padMat);
  pad.position.set(-rotorRadius * 0.55, rotorRadius * 0.45, face * 0.01);
  group.add(caliper, pad);
  for (const mesh of [tire, barrel, lip, hub, caliper, pad, ...rotor.children]) {
    markPart(mesh, part, mesh.material, materials.hot);
    if (mesh === caliper) addOutline(THREE, mesh);
  }
  parent.add(group);
  return group;
}

function helixGeometry(THREE, radius, wire, turns, length) {
  const curve = new THREE.Curve();
  curve.getPoint = (t, target = new THREE.Vector3()) => {
    const angle = t * turns * Math.PI * 2;
    return target.set(Math.cos(angle) * radius, (t - 0.5) * length, Math.sin(angle) * radius);
  };
  return new THREE.TubeGeometry(curve, Math.max(12, Math.round(turns * 6)), wire, 5, false);
}

function forgedArm(THREE, a, b, material) {
  const dir = new THREE.Vector3().subVectors(b, a);
  const length = Math.max(0.04, dir.length());
  const shape = new THREE.Shape();
  const neck = 0.009;
  const belly = 0.02;
  shape.moveTo(0, -neck);
  shape.lineTo(length * 0.18, -belly);
  shape.lineTo(length * 0.72, -belly * 0.65);
  shape.lineTo(length, -neck);
  shape.lineTo(length, neck);
  shape.lineTo(length * 0.72, belly * 0.65);
  shape.lineTo(length * 0.18, belly);
  shape.lineTo(0, neck);
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, { depth: 0.008, bevelEnabled: false, curveSegments: 1 });
  geo.translate(-length / 2, 0, -0.004);
  const mesh = new THREE.Mesh(geo, material);
  mesh.position.copy(a).add(b).multiplyScalar(0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), dir.normalize());
  return mesh;
}

function tubeBetween(THREE, a, b, radius, material, part) {
  const direction = new THREE.Vector3().subVectors(b, a);
  const length = direction.length();
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, length, 8), material);
  mesh.position.copy(a).add(b).multiplyScalar(0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction.normalize());
  mesh.userData.inner = true;
  mesh.userData.part = part;
  mesh.userData.solidMat = material;
  mesh.userData.hotMat = null;
  parentAdd(mesh);
  return mesh;
}

let parentAdd = () => {};

function canvasTexture(THREE, draw) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  draw(canvas.getContext('2d'), canvas);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function decal(THREE, parent, texture, width, height, position, rotation, opacity) {
  const shown = Math.min(0.5, Math.max(0.3, opacity ?? 0.4));
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(width, height),
    new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      opacity: shown,
      depthWrite: false,
      depthTest: false,
      toneMapped: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    }),
  );
  mesh.position.copy(position);
  mesh.rotation.set(rotation[0], rotation[1], rotation[2]);
  const outward = new THREE.Vector3(0, 0, 1).applyEuler(mesh.rotation);
  mesh.position.addScaledVector(outward, 0.035);
  mesh.raycast = () => {};
  mesh.renderOrder = 8;
  parent.add(mesh);
}

function makeLexanMaterial(THREE) {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uColor: { value: new THREE.Color(0xf7f7f7) },
      uRim: { value: new THREE.Color(0x111111) },
      uOpacity: { value: 0.05 },
    },
    vertexShader: `
      varying vec3 vNormal;
      varying vec3 vWorld;
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vWorld = world.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * world;
      }
    `,
    fragmentShader: `
      varying vec3 vNormal;
      varying vec3 vWorld;
      uniform vec3 uColor;
      uniform vec3 uRim;
      uniform float uOpacity;
      void main() {
        vec3 viewDir = normalize(cameraPosition - vWorld);
        float fresnel = pow(1.0 - abs(dot(normalize(vNormal), viewDir)), 3.0);
        float alpha = mix(uOpacity, 0.45, fresnel);
        gl_FragColor = vec4(mix(uColor, uRim, fresnel), alpha);
      }
    `,
  });
}

export function dressGhost(THREE, root, anchorDoc, options = {}) {
  const shell = makeShellMaterial(THREE, options.shell === 'black' ? 'black' : 'silver');
  const lexan = makeLexanMaterial(THREE);
  const ghostInner = new THREE.MeshStandardMaterial({
    color: 0x222222,
    transparent: true,
    opacity: 0.16,
    depthWrite: false,
  });
  const materials = {
    tire: solidMaterial(THREE, 0x101010, 0.05, 0.92),
    wheel: solidMaterial(THREE, 0x1a1a1a, 0.28, 0.48),
    gloss: solidMaterial(THREE, 0x141414, 0.22, 0.55),
    rim: solidMaterial(THREE, 0x101010, 0.18, 0.62),
    brake: solidMaterial(THREE, 0x3c3c3c, 0.35, 0.45),
    caliper: solidMaterial(THREE, 0x6e7270, 0.4, 0.42),
    pad: solidMaterial(THREE, 0x6a4030, 0.05, 0.7),
    engine: solidMaterial(THREE, 0x2a2a2a, 0.35, 0.45),
    alloy: solidMaterial(THREE, 0x8c9298, 0.55, 0.32),
    fluid: solidMaterial(THREE, 0x163848, 0.08, 0.35),
    strut: solidMaterial(THREE, 0x555552, 0.45, 0.4),
    cage: solidMaterial(THREE, 0xf4f4f2, 0.05, 0.45),
    hot: hotMaterial(THREE, 0x1a1a1a),
  };

  root.traverse((obj) => {
    if (!obj.isMesh) return;
    const label = `${obj.name} ${[].concat(obj.material).map((m) => (m && m.name) || '').join(' ')}`;
    if (/wheel_|brake_|tire|rim|caliper|disc/i.test(label)) {
      obj.visible = false;
      return;
    }
    if (/interior/i.test(label)) {
      obj.visible = false;
      return;
    }
    const lexanWindow = /door_rear/i.test(obj.name) && /glass/i.test(label);
    obj.material = lexanWindow ? lexan : shell;
    obj.renderOrder = 2;
  });

  const inner = new THREE.Group();
  inner.name = 'inner-frame';
  root.add(inner);
  parentAdd = (mesh) => inner.add(mesh);

  const hubs = {};
  // +X nose, +Y up. Facing the nose, +Z is on the viewer's left, which is the car's right.
  const patterns = { lf: '^Wheel_0_1$', rf: '^Wheel_0_0$', lr: '^Wheel_1_1$', rr: '^Wheel_1_0$' };
  for (const [part, pattern] of Object.entries(patterns)) {
    const node = findNamed(root, pattern);
    if (!node) continue;
    hubs[part] = toLocal(THREE, root, node);
    addWheel(THREE, inner, part, hubs[part], materials, options.build);
  }

  const lf = hubs.lf || new THREE.Vector3(1.33, 0.37, -0.78);
  const rf = hubs.rf || new THREE.Vector3(1.33, 0.37, 0.78);
  const lr = hubs.lr || new THREE.Vector3(-1.3, 0.37, -0.78);
  const rr = hubs.rr || new THREE.Vector3(-1.3, 0.37, 0.78);
  const frontX = (lf.x + rf.x) / 2;
  const rearX = (lr.x + rr.x) / 2;

  const engine = new THREE.Group();
  engine.name = 'part-engine';
  engine.position.set(frontX - 0.26, 0.36, 0);
  const crankcase = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.1, 0.2), materials.engine);
  engine.add(crankcase);
  const addBank = (sign) => {
    const bank = new THREE.Group();
    bank.rotation.x = sign * 0.5;
    bank.position.set(0, 0.08, sign * 0.1);
    const head = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.046, 0.38, 10), materials.engine);
    head.rotation.z = Math.PI / 2;
    const v6Cover = new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.038, 0.34, 12), materials.alloy);
    v6Cover.rotation.z = Math.PI / 2;
    v6Cover.position.y = 0.05;
    bank.add(head, v6Cover);
    for (const x of [-0.1, 0, 0.1]) {
      const coilPack = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.028, 0.03), materials.rim);
      coilPack.position.set(x, 0.09, 0);
      bank.add(coilPack);
    }
    engine.add(bank);
  };
  addBank(-1);
  addBank(1);
  const v6Plenum = new THREE.Mesh(new THREE.SphereGeometry(0.09, 12, 8), materials.alloy);
  v6Plenum.scale.set(1.7, 0.55, 0.7);
  v6Plenum.position.set(-0.02, 0.28, 0);
  const v6Throttle = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.036, 0.08, 10), materials.engine);
  v6Throttle.rotation.z = Math.PI / 2;
  v6Throttle.position.set(0.2, 0.27, 0);
  engine.add(v6Plenum, v6Throttle);
  for (const sign of [-1, 1]) {
    for (const x of [-0.09, 0.01, 0.1]) {
      const v6Runner = new THREE.Mesh(
        new THREE.TubeGeometry(new THREE.CatmullRomCurve3([
          new THREE.Vector3(x, 0.24, sign * 0.03),
          new THREE.Vector3(x, 0.18, sign * 0.08),
          new THREE.Vector3(x, 0.13, sign * 0.14),
        ]), 6, 0.011, 5, false),
        materials.engine,
      );
      engine.add(v6Runner);
    }
  }
  const drive = new THREE.Group();
  drive.position.set(0.3, 0.02, 0);
  const pulleys = [
    ['v6CrankPulley', 0.0, 0, 0.062],
    ['v6Alternator', 0.13, 0.09, 0.04],
    ['v6SteeringPump', 0.12, -0.08, 0.036],
    ['v6Compressor', 0.02, 0.1, 0.042],
    ['v6Idler', 0.06, -0.05, 0.022],
    ['v6Tensioner', 0.08, 0.02, 0.026],
  ];
  const beltPoints = [];
  for (const [name, y, z, radius] of pulleys) {
    const pulley = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, 0.016, 12), materials.rim);
    pulley.name = name;
    pulley.rotation.z = Math.PI / 2;
    pulley.position.set(0, y, z);
    drive.add(pulley);
    beltPoints.push(new THREE.Vector3(0.012, y, z));
  }
  beltPoints.sort((a, b) => Math.atan2(a.z, a.y - 0.04) - Math.atan2(b.z, b.y - 0.04));
  const v6Belt = new THREE.Mesh(
    new THREE.TubeGeometry(new THREE.CatmullRomCurve3(beltPoints, true), 28, 0.004, 4, true),
    materials.tire,
  );
  drive.add(v6Belt);
  engine.add(drive);
  engine.traverse((mesh) => {
    if (!mesh.isMesh) return;
    markPart(mesh, 'engine', mesh.material, materials.hot);
  });
  addOutline(THREE, crankcase);
  inner.add(engine);

  const fluidMat = materials.fluid;
  const fluidSpots = [
    ['coolant', new THREE.Vector3(frontX - 0.08, 0.58, -0.28), 0.14],
    ['brake-fluid', new THREE.Vector3(frontX - 0.72, 0.66, -0.18), 0.08],
    ['oil', new THREE.Vector3(frontX - 0.48, 0.58, 0.24), 0.07],
  ];
  for (const [part, pos, height] of fluidSpots) {
    const bottle = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.045, height, 10), fluidMat);
    bottle.name = `part-${part}`;
    bottle.position.copy(pos);
    markPart(bottle, part, fluidMat, materials.hot);
    addOutline(THREE, bottle);
    inner.add(bottle);
  }

  const strutMat = materials.strut;
  const suspension = new THREE.Group();
  suspension.name = 'part-suspension';
  inner.add(suspension);
  const addToInner = parentAdd;
  parentAdd = (mesh) => suspension.add(mesh);
  const coilover = partVariant(options.build, 'suspension') === 'aftermarket';
  const placeOnStrut = (mesh, hub, upper, t, alongZ) => {
    const axis = upper.clone().sub(hub).normalize();
    mesh.position.lerpVectors(hub, upper, t);
    mesh.quaternion.setFromUnitVectors(alongZ ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0), axis);
    markPart(mesh, 'suspension', mesh.material, materials.hot);
    suspension.add(mesh);
  };
  const addLink = (a, b) => {
    const arm = forgedArm(THREE, a, b, strutMat);
    markPart(arm, 'suspension', strutMat, materials.hot);
    const bush = new THREE.Mesh(new THREE.SphereGeometry(0.014, 6, 5), strutMat);
    bush.position.copy(b);
    markPart(bush, 'suspension', strutMat, materials.hot);
    const joint = new THREE.Mesh(new THREE.SphereGeometry(0.012, 6, 5), materials.rim);
    joint.position.copy(a);
    markPart(joint, 'suspension', materials.rim, materials.hot);
    suspension.add(arm, bush, joint);
  };
  for (const hub of [lf, rf, lr, rr]) {
    const front = hub.x > 0;
    const tower = new THREE.Vector3(hub.x, hub.y + 0.36, hub.z * 0.38);
    const knuckleTop = new THREE.Vector3(hub.x, hub.y + 0.06, hub.z * 0.92);
    const inboard = hub.z * 0.32;
    const knuckle = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.055, 0.035), strutMat);
    knuckle.position.copy(hub);
    markPart(knuckle, 'suspension', strutMat, materials.hot);
    suspension.add(knuckle);
    if (front) {
      addLink(hub, new THREE.Vector3(hub.x + 0.2, hub.y - 0.03, inboard));
      addLink(hub, new THREE.Vector3(hub.x - 0.16, hub.y - 0.02, inboard));
      addLink(knuckleTop, new THREE.Vector3(hub.x - 0.02, hub.y + 0.16, inboard));
    } else {
      addLink(hub, new THREE.Vector3(hub.x + 0.04, hub.y - 0.02, inboard));
      addLink(knuckleTop, new THREE.Vector3(hub.x - 0.02, hub.y + 0.12, inboard));
      addLink(hub, new THREE.Vector3(hub.x + 0.26, hub.y + 0.02, hub.z * 0.72));
      addLink(new THREE.Vector3(hub.x - 0.03, hub.y, hub.z * 0.9), new THREE.Vector3(hub.x - 0.14, hub.y + 0.02, inboard));
    }
    const spanLen = tower.distanceTo(knuckleTop);
    if (coilover) {
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, spanLen * 0.55, 10), strutMat);
      placeOnStrut(body, knuckleTop, tower, 0.48, false);
      for (let i = 0; i < 5; i += 1) {
        const thread = new THREE.Mesh(new THREE.TorusGeometry(0.018, 0.0018, 4, 8), materials.rim);
        placeOnStrut(thread, knuckleTop, tower, 0.28 + i * 0.06, true);
      }
      const perch = new THREE.Mesh(new THREE.TorusGeometry(0.028, 0.004, 5, 10), materials.rim);
      placeOnStrut(perch, knuckleTop, tower, 0.3, true);
      const lock = new THREE.Mesh(new THREE.TorusGeometry(0.02, 0.0025, 4, 8), materials.rim);
      placeOnStrut(lock, knuckleTop, tower, 0.26, true);
      const spring = new THREE.Mesh(helixGeometry(THREE, 0.024, 0.0036, 6, spanLen * 0.34), strutMat);
      placeOnStrut(spring, knuckleTop, tower, 0.5, false);
      const hat = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.02, 0.012, 8), materials.rim);
      placeOnStrut(hat, knuckleTop, tower, 0.7, false);
      const ball = new THREE.Mesh(new THREE.SphereGeometry(0.014, 7, 5), materials.rim);
      placeOnStrut(ball, knuckleTop, tower, 0.9, false);
    } else {
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, spanLen * 0.4, 8), strutMat);
      placeOnStrut(body, knuckleTop, tower, 0.5, false);
      const spring = new THREE.Mesh(helixGeometry(THREE, 0.03, 0.0035, 5, spanLen * 0.28), strutMat);
      placeOnStrut(spring, knuckleTop, tower, 0.48, false);
    }
  }
  const addSway = (a, b) => {
    const left = new THREE.Vector3(a.x, 0.2, a.z * 0.5);
    const right = new THREE.Vector3(b.x, 0.2, b.z * 0.5);
    tubeBetween(THREE, left, right, 0.01, strutMat, 'suspension');
    tubeBetween(THREE, left, new THREE.Vector3(a.x, a.y, a.z * 0.72), 0.007, strutMat, 'suspension');
    tubeBetween(THREE, right, new THREE.Vector3(b.x, b.y, b.z * 0.72), 0.007, strutMat, 'suspension');
  };
  addSway(lf, rf);
  addSway(lr, rr);
  parentAdd = addToInner;

  const cageMat = materials.cage;
  const hoopX = rearX + 0.45;
  const roofY = 1.12;
  const cageZ = 0.42;
  const cagePoints = [
    [new THREE.Vector3(hoopX, 0.45, -cageZ), new THREE.Vector3(hoopX, roofY, -cageZ * 0.4), new THREE.Vector3(hoopX, roofY, cageZ * 0.4), new THREE.Vector3(hoopX, 0.45, cageZ)],
    [new THREE.Vector3(frontX - 0.7, 0.7, -0.38), new THREE.Vector3(frontX - 0.85, roofY - 0.05, -0.2), new THREE.Vector3(frontX - 0.85, roofY - 0.05, 0.2), new THREE.Vector3(frontX - 0.7, 0.7, 0.38)],
  ];
  for (const chain of cagePoints) {
    for (let i = 0; i < chain.length - 1; i += 1) {
      tubeBetween(THREE, chain[i], chain[i + 1], 0.02, cageMat, '');
    }
  }
  tubeBetween(THREE, new THREE.Vector3(hoopX, roofY, 0), new THREE.Vector3(frontX - 0.85, roofY - 0.05, 0), 0.016, cageMat, '');
  tubeBetween(THREE, new THREE.Vector3(hoopX, 0.82, -cageZ * 0.7), new THREE.Vector3(hoopX, 0.82, cageZ * 0.7), 0.016, cageMat, '');
  tubeBetween(THREE, new THREE.Vector3(hoopX, 0.55, -cageZ), new THREE.Vector3(frontX - 0.55, 0.9, -0.34), 0.018, cageMat, '');
  tubeBetween(THREE, new THREE.Vector3(hoopX, 0.55, cageZ), new THREE.Vector3(frontX - 0.55, 0.9, 0.34), 0.018, cageMat, '');
  tubeBetween(THREE, new THREE.Vector3(hoopX, roofY, -cageZ * 0.35), new THREE.Vector3(rearX - 0.1, 0.82, -0.26), 0.014, cageMat, '');
  tubeBetween(THREE, new THREE.Vector3(hoopX, roofY, cageZ * 0.35), new THREE.Vector3(rearX - 0.1, 0.82, 0.26), 0.014, cageMat, '');

  const wingMat = solidMaterial(THREE, 0x4a4a48, 0.4, 0.45);
  const wingX = rearX - 0.45;
  for (const z of [0.32, -0.32]) {
    const upright = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.28, 0.015), wingMat);
    upright.position.set(wingX, 1.02, z);
    upright.raycast = () => {};
    inner.add(upright);
  }
  const wing = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.015, 1.15), wingMat);
  wing.position.set(wingX - 0.02, 1.16, 0);
  wing.raycast = () => {};
  inner.add(wing);
  const lip = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.03, 1.05), wingMat);
  lip.position.set(wingX + 0.28, 0.95, 0);
  lip.raycast = () => {};
  inner.add(lip);
  for (const z of [0.28, -0.28]) {
    const exhaust = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.16, 12), wingMat);
    exhaust.rotation.z = Math.PI / 2;
    exhaust.position.set(rearX - 0.72, 0.28, z);
    exhaust.raycast = () => {};
    inner.add(exhaust);
    const lamp = new THREE.Mesh(
      new THREE.BoxGeometry(0.04, 0.08, 0.28),
      new THREE.MeshStandardMaterial({ color: 0x2a0505, roughness: 0.2, transparent: true, opacity: 0.72 }),
    );
    lamp.position.set(rearX - 0.48, 0.78, z < 0 ? -0.62 : 0.62);
    lamp.raycast = () => {};
    inner.add(lamp);
  }
  const hoodVent = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.04, 0.18), wingMat);
  hoodVent.position.set(frontX + 0.35, 0.86, 0);
  hoodVent.raycast = () => {};
  inner.add(hoodVent);
  for (const z of [0.78, -0.78]) {
    const vent = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.05, 0.02), wingMat);
    vent.position.set(frontX - 0.15, 0.62, z);
    vent.raycast = () => {};
    inner.add(vent);
    const lexanPane = new THREE.Mesh(
      new THREE.PlaneGeometry(0.55, 0.28),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.08, side: THREE.DoubleSide, depthWrite: false }),
    );
    lexanPane.position.set(rearX + 0.55, 1.02, z < 0 ? -0.78 : 0.78);
    lexanPane.rotation.y = z < 0 ? -Math.PI / 2 : Math.PI / 2;
    lexanPane.raycast = () => {};
    inner.add(lexanPane);
  }
  const wheel = new THREE.Mesh(new THREE.TorusGeometry(0.14, 0.012, 8, 20), materials.cage);
  wheel.position.set(frontX - 0.95, 0.78, -0.28);
  wheel.raycast = () => {};
  inner.add(wheel);
  const seat = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.4, 0.32), materials.cage);
  seat.position.set(rearX + 0.7, 0.55, -0.22);
  seat.raycast = () => {};
  inner.add(seat);

  const killPos = new THREE.Vector3(rearX - 0.55, 0.72, -0.55);
  const firePos = new THREE.Vector3(rearX - 0.55, 0.6, -0.38);
  for (const [part, pos, color] of [['kill', killPos, 0xc41212], ['fire', firePos, 0xe10600]]) {
    const marker = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.02, 12), solidMaterial(THREE, color, 0.1, 0.4));
    marker.name = `part-${part}`;
    marker.rotation.x = Math.PI / 2;
    marker.position.copy(pos);
    marker.userData.inner = true;
    marker.userData.part = part;
    marker.userData.solidMat = marker.material;
    marker.userData.hotMat = materials.hot;
    addOutline(THREE, marker);
    inner.add(marker);
  }
  const hookMat = solidMaterial(THREE, 0x8a8a86, 0.45, 0.35);
  const towFront = new THREE.Mesh(new THREE.TorusGeometry(0.05, 0.012, 8, 16), hookMat);
  towFront.name = 'part-tow-front';
  towFront.rotation.y = Math.PI / 2;
  towFront.position.set(frontX + 0.72, 0.28, 0);
  towFront.userData.inner = true;
  towFront.userData.part = 'tow-front';
  towFront.userData.solidMat = hookMat;
  towFront.userData.hotMat = materials.hot;
  addOutline(THREE, towFront);
  inner.add(towFront);
  const towRear = new THREE.Mesh(new THREE.TorusGeometry(0.05, 0.012, 8, 16), hookMat);
  towRear.name = 'part-tow-rear';
  towRear.rotation.y = Math.PI / 2;
  towRear.position.set(rearX - 0.66, 0.3, 0.74);
  towRear.userData.inner = true;
  towRear.userData.part = 'tow-rear';
  towRear.userData.solidMat = hookMat;
  towRear.userData.hotMat = materials.hot;
  addOutline(THREE, towRear);
  inner.add(towRear);

  if (options.pack) applyLiveryPack(THREE, inner, options.pack);

  const tags = {};
  const zones = [];
  const place = (part, position, radius, tag) => {
    const node = new THREE.Object3D();
    node.name = `anchor_${part}`;
    node.position.copy(position);
    node.userData.part = part;
    node.userData.radius = radius;
    root.add(node);
    zones.push({ name: node.name, part, position: position.clone(), radius });
    if (tag) tags[part] = node;
  };
  root.updateMatrixWorld(true);
  const anchorOn = (part, radius) => {
    let object = null;
    root.traverse((obj) => {
      if (!object && obj.name === `part-${part}`) object = obj;
    });
    if (!object) return;
    const center = new THREE.Box3().setFromObject(object).getCenter(new THREE.Vector3());
    place(part, root.worldToLocal(center.clone()), radius, true);
  };
  anchorOn('lf', 0.45);
  anchorOn('rf', 0.45);
  anchorOn('lr', 0.45);
  anchorOn('rr', 0.45);
  anchorOn('engine', 0.5);
  anchorOn('coolant', 0.2);
  anchorOn('brake-fluid', 0.16);
  anchorOn('oil', 0.16);
  anchorOn('suspension', 0.45);
  anchorOn('kill', 0.22);
  anchorOn('fire', 0.22);
  anchorOn('tow-front', 0.28);
  anchorOn('tow-rear', 0.28);

  if (anchorDoc && Array.isArray(anchorDoc.anchors)) {
    for (const def of anchorDoc.anchors) {
      if (!def.override) continue;
      const zone = zones.find((item) => item.part === def.part && item.name.endsWith(def.part));
      if (!zone) continue;
      zone.position.fromArray(def.position);
      if (tags[def.part]) tags[def.part].position.fromArray(def.position);
    }
  }

  return {
    tags,
    zones,
    ghostInner,
    setFocus(partId) {
      root.traverse((obj) => {
        if (obj.name === 'focus-ring') obj.visible = Boolean(partId) && obj.userData.part === partId;
        if (!obj.userData || !obj.userData.inner) return;
        const on = Boolean(partId) && obj.userData.part === partId;
        if (!partId) obj.material = obj.userData.solidMat;
        else obj.material = on ? (obj.userData.hotMat || obj.userData.solidMat) : ghostInner;
        obj.material.transparent = obj.material.opacity < 0.999;
      });
    },
  };
}

export async function loadBuild(force) {
  const order = force === 'sample'
    ? ['build.sample.json']
    : ['models/local/build.json', 'build.sample.json'];
  for (const url of order) {
    try {
      const response = await fetch(url);
      if (!response.ok) continue;
      return await response.json();
    } catch {
      // try the next file
    }
  }
  return { parts: [] };
}

export async function loadLiveryPack(force) {
  const order = force === 'sample'
    ? ['livery/sample/']
    : force === 'local'
      ? ['models/local/livery/', 'livery/sample/']
      : ['models/local/livery/', 'livery/sample/'];
  for (const base of order) {
    try {
      const response = await fetch(`${base}livery.json`);
      if (!response.ok) continue;
      const pack = await response.json();
      return { base, pack };
    } catch {
      // try the next pack
    }
  }
  return null;
}

function applyLiveryPack(THREE, parent, loaded) {
  const decals = loaded.pack.decals || [];
  for (const decalDef of decals) {
    const texture = decalTexture(THREE, loaded.base, decalDef);
    const position = new THREE.Vector3(...decalDef.position);
    const rotation = decalDef.rotation || [0, 0, 0];
    const size = decalDef.size || [0.3, 0.12];
    decal(THREE, parent, texture, size[0], size[1], position, rotation, decalDef.opacity ?? 0.4);
    if (decalDef.mirror) {
      const mirrored = position.clone();
      mirrored.z *= -1;
      const rot = rotation.slice();
      rot[1] = -rot[1];
      decal(THREE, parent, texture, size[0], size[1], mirrored, rot, decalDef.opacity ?? 0.4);
    }
  }
}

function decalTexture(THREE, base, def) {
  if (def.src) {
    const texture = new THREE.TextureLoader().load(base + def.src);
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
  }
  return canvasTexture(THREE, (ctx, canvas) => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (def.plate && def.shape !== 'bar' && def.shape !== 'hand') {
      ctx.fillStyle = def.plate;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    if (def.shape === 'hand') {
      ctx.fillStyle = def.fill || '#111111';
      ctx.beginPath();
      ctx.ellipse(canvas.width * 0.5, canvas.height * 0.62, canvas.width * 0.22, canvas.height * 0.28, 0, 0, Math.PI * 2);
      ctx.fill();
      for (const x of [0.28, 0.4, 0.52, 0.64]) {
        ctx.beginPath();
        ctx.ellipse(canvas.width * x, canvas.height * 0.34, canvas.width * 0.07, canvas.height * 0.28, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.beginPath();
      ctx.ellipse(canvas.width * 0.78, canvas.height * 0.5, canvas.width * 0.06, canvas.height * 0.16, 0.6, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    ctx.fillStyle = def.fill || '#111111';
    if (def.shape === 'bar') {
      ctx.fillRect(0, canvas.height * 0.4, canvas.width, canvas.height * 0.2);
      return;
    }
    if (def.shape === 'circle') {
      ctx.lineWidth = 14;
      ctx.strokeStyle = def.fill || '#c41212';
      ctx.beginPath();
      ctx.arc(canvas.width / 2, canvas.height / 2, 90, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.font = `${def.weight || 700} ${def.fontSize || 72}px sans-serif`;
    ctx.fillText(def.text || '', canvas.width / 2, canvas.height / 2);
    if (def.sub) {
      ctx.font = `600 ${Math.round((def.fontSize || 72) * 0.4)}px sans-serif`;
      ctx.fillText(def.sub, canvas.width / 2, canvas.height * 0.78);
    }
  });
}
