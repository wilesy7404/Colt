import { install } from './mechanical.js';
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
      uEdge: { value: 0.9 },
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
      uniform float uEdge;
      void main() {
        vec3 viewDir = normalize(cameraPosition - vWorld);
        float fresnel = pow(1.0 - abs(dot(normalize(vNormal), viewDir)), 2.4);
        float alpha = mix(uOpacity, uEdge, fresnel);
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
  const tread = overallRadius;
  const shoulder = sectionWidth * 0.07;
  const flat = half - shoulder;
  const pts = [];
  pts.push([rimR + 0.004, -half]);
  pts.push([rimR + 0.012, -half + 0.006]);
  pts.push([tread - shoulder, -half]);
  const arc = 5;
  for (let i = 1; i <= arc; i += 1) {
    const a = (i / arc) * (Math.PI / 2);
    pts.push([
      tread - shoulder + Math.sin(a) * shoulder,
      -flat - Math.cos(a) * shoulder,
    ]);
  }
  pts.push([tread, flat]);
  for (let i = arc; i >= 0; i -= 1) {
    const a = (i / arc) * (Math.PI / 2);
    pts.push([
      tread - shoulder + Math.sin(a) * shoulder,
      flat + Math.cos(a) * shoulder,
    ]);
  }
  pts.push([rimR + 0.012, half - 0.006]);
  pts.push([rimR + 0.004, half]);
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
  const outer = 0.252;
  shape.moveTo(inner, -0.004);
  shape.lineTo(inner + 0.012, -0.01);
  shape.lineTo(outer - 0.014, -0.016);
  shape.lineTo(outer, -0.007);
  shape.lineTo(outer, 0.007);
  shape.lineTo(outer - 0.014, 0.016);
  shape.lineTo(inner + 0.012, 0.01);
  shape.lineTo(inner, 0.004);
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.018,
    bevelEnabled: true,
    bevelThickness: 0.0025,
    bevelSize: 0.0022,
    bevelSegments: 3,
    curveSegments: 2,
  });
  geo.translate(0, 0, -0.011);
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
  const lip = new THREE.Mesh(new THREE.LatheGeometry([
    new THREE.Vector2(0.188, -0.012),
    new THREE.Vector2(0.204, -0.004),
    new THREE.Vector2(0.21, 0.002),
    new THREE.Vector2(0.2, 0.01),
    new THREE.Vector2(0.186, 0.014),
  ], 28), materials.wheel);
  lip.rotation.x = Math.PI / 2;
  lip.position.z = face * 0.072;
  const spokeGeo = castSpoke(THREE);
  for (let i = 0; i < 10; i += 1) {
    const spoke = new THREE.Mesh(spokeGeo, materials.wheel);
    spoke.rotation.order = 'ZYX';
    spoke.rotation.z = (i / 10) * Math.PI * 2 + 0.04;
    spoke.rotation.y = face * 0.06;
    spoke.position.z = face * 0.07;
    markPart(spoke, part, materials.wheel, materials.hot);
    spin.add(spoke);
  }
  const hub = new THREE.Mesh(new THREE.LatheGeometry([
    new THREE.Vector2(0.01, -0.006),
    new THREE.Vector2(0.034, -0.004),
    new THREE.Vector2(0.036, 0.002),
    new THREE.Vector2(0.028, 0.008),
    new THREE.Vector2(0.012, 0.01),
  ], 20), materials.wheel);
  hub.rotation.x = Math.PI / 2;
  hub.position.z = face * 0.058;
  const holeGeo = new THREE.CylinderGeometry(0.0065, 0.0065, 0.008, 8);
  for (let i = 0; i < 5; i += 1) {
    const hole = new THREE.Mesh(holeGeo, materials.rim);
    const angle = (i / 5) * Math.PI * 2 - Math.PI / 2;
    hole.rotation.x = Math.PI / 2;
    hole.position.set(Math.cos(angle) * 0.018, Math.sin(angle) * 0.018, face * 0.066);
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
  rotor.position.z = face * 0.004;
  group.add(rotor);
  const caliper = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.038, 0.036), materials.caliper);
  caliper.position.set(rotorRadius * 0.72, 0, face * 0.01);
  const padMat = partVariant(build, 'pads') === 'aftermarket' ? materials.pad : materials.brake;
  const pad = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.028, 0.012), padMat);
  pad.position.set(rotorRadius * 0.72, 0, face * 0.006);
  caliper.userData.brake = true;
  pad.userData.brake = true;
  rotor.traverse((obj) => {
    if (obj.isMesh) obj.userData.brake = true;
  });
  group.add(caliper, pad);
  for (const mesh of [tire, barrel, lip, hub, caliper, pad, ...rotor.children]) {
    markPart(mesh, part, mesh.material, materials.hot);
    if (mesh === caliper) addOutline(THREE, mesh);
  }
  parent.add(group);
  return group;
}

function roundedRect(THREE, length, width, radius) {
  const shape = new THREE.Shape();
  const x = -length / 2;
  const y = -width / 2;
  const r = Math.min(radius, length / 2 - 0.001, width / 2 - 0.001);
  shape.moveTo(x + r, y);
  shape.lineTo(x + length - r, y);
  shape.absarc(x + length - r, y + r, r, -Math.PI / 2, 0, false);
  shape.lineTo(x + length, y + width - r);
  shape.absarc(x + length - r, y + width - r, r, 0, Math.PI / 2, false);
  shape.lineTo(x + r, y + width);
  shape.absarc(x + r, y + width - r, r, Math.PI / 2, Math.PI, false);
  shape.lineTo(x, y + r);
  shape.absarc(x + r, y + r, r, Math.PI, Math.PI * 1.5, false);
  return shape;
}

function beveledPlate(THREE, length, width, depth, radius, bevel) {
  const geo = new THREE.ExtrudeGeometry(roundedRect(THREE, length, width, radius), {
    depth,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel * 0.65,
    bevelSegments: 2,
    curveSegments: 3,
  });
  geo.translate(0, 0, -depth / 2);
  return geo;
}

function helixGeometry(THREE, radius, wire, turns, length) {
  const curve = new THREE.Curve();
  const groundTurns = 1;
  curve.getPoint = (t, target = new THREE.Vector3()) => {
    const angle = t * turns * Math.PI * 2;
    const ground = groundTurns * Math.PI * 2;
    const live = Math.max(0.2, (turns - groundTurns * 2) * Math.PI * 2);
    let y;
    if (angle <= ground) y = -length / 2;
    else if (angle >= ground + live) y = length / 2;
    else y = -length / 2 + ((angle - ground) / live) * length;
    return target.set(Math.cos(angle) * radius, y, Math.sin(angle) * radius);
  };
  const geo = new THREE.TubeGeometry(curve, Math.round(turns * 48), wire, 16, false);
  geo.computeVertexNormals();
  return geo;
}

function forgedArm(THREE, a, b, material) {
  const dir = new THREE.Vector3().subVectors(b, a);
  const length = Math.max(0.04, dir.length());
  const shape = new THREE.Shape();
  const neck = 0.012;
  const belly = 0.03;
  shape.moveTo(0, -neck);
  shape.lineTo(length * 0.2, -belly);
  shape.lineTo(length * 0.68, -belly * 0.62);
  shape.lineTo(length, -neck * 0.8);
  shape.lineTo(length, neck * 0.8);
  shape.lineTo(length * 0.68, belly * 0.62);
  shape.lineTo(length * 0.2, belly);
  shape.lineTo(0, neck);
  shape.closePath();
  const thick = 0.014;
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: thick,
    bevelEnabled: true,
    bevelThickness: 0.0018,
    bevelSize: 0.0016,
    bevelSegments: 3,
    curveSegments: 2,
  });
  geo.translate(-length / 2, 0, -thick / 2);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, material);
  mesh.position.copy(a).add(b).multiplyScalar(0.5);
  const x = dir.clone().normalize();
  const up = new THREE.Vector3(0, 1, 0);
  const y = up.clone().addScaledVector(x, -up.dot(x));
  if (y.lengthSq() < 1e-8) y.set(0, 0, 1);
  y.normalize();
  const z = new THREE.Vector3().crossVectors(x, y).normalize();
  mesh.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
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

function addCatback(THREE, parent, materials) {
  const metal = materials.alloy.clone();
  metal.color.set(0xd5dde4);
  metal.metalness = 0.72;
  metal.roughness = 0.22;
  const group = new THREE.Group();
  group.name = 'part-exhaust';
  const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.032, 0.85, 16), metal);
  pipe.rotation.z = Math.PI / 2;
  pipe.position.set(0.62, 0.04, 0);
  const mufflerGeo = new THREE.LatheGeometry([
    new THREE.Vector2(0.022, -0.26),
    new THREE.Vector2(0.078, -0.18),
    new THREE.Vector2(0.086, 0),
    new THREE.Vector2(0.078, 0.18),
    new THREE.Vector2(0.024, 0.26),
  ], 24);
  mufflerGeo.rotateZ(Math.PI / 2);
  const anchor = new THREE.Object3D();
  anchor.name = 'exhaust-anchor';
  for (const sign of [-1, 1]) {
    const muffler = new THREE.Mesh(mufflerGeo, metal);
    muffler.position.set(0.12, 0.02, sign * 0.26);
    const tip = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.048, 0.32, 24), metal);
    tip.rotation.order = 'YXZ';
    tip.rotation.z = Math.PI / 2;
    tip.rotation.y = sign * 0.28;
    tip.position.set(-0.46, 0.0, sign * 0.38);
    const lip = new THREE.Mesh(new THREE.TorusGeometry(0.042, 0.006, 8, 22), metal);
    lip.position.copy(tip.position);
    lip.quaternion.copy(tip.quaternion);
    lip.translateZ(0.15);
    group.add(muffler, tip, lip);
  }
  anchor.position.set(-0.34, 0.01, 0);
  group.add(pipe, anchor);
  group.userData.anchor = anchor;
  group.traverse((obj) => {
    if (!obj.isMesh) return;
    obj.userData.system = 'exhaust';
    obj.userData.outline = true;
    obj.userData.inner = true;
    obj.userData.part = 'exhaust';
    obj.userData.solidMat = metal;
  });
  parent.add(group);
  return group;
}

function addFuelTank(THREE, parent, materials, rearX) {
  const metal = materials.alloy.clone();
  const tank = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.16, 0.72), metal);
  tank.name = 'part-fuel';
  tank.position.set(rearX + 0.25, 0.4, 0);
  tank.userData.system = 'fuel';
  tank.userData.outline = true;
  tank.userData.inner = true;
  tank.userData.part = 'fuel';
  tank.userData.solidMat = metal;
  parent.add(tank);
  return tank;
}

function addDrivetrain(THREE, parent, materials, frontX, rearX) {
  const metal = materials.alloy.clone();
  const group = new THREE.Group();
  group.name = 'part-drivetrain';
  const span = Math.max(0.4, frontX - rearX - 0.8);
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, span, 12), metal);
  shaft.rotation.z = Math.PI / 2;
  shaft.position.set((frontX + rearX) / 2 - 0.15, 0.3, 0);
  const diff = new THREE.Mesh(new THREE.SphereGeometry(0.09, 16, 12), metal);
  diff.name = 'drivetrain-diff';
  diff.scale.set(1.35, 0.75, 1.05);
  diff.position.set(rearX + 0.02, 0.3, 0);
  const trans = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.18, 0.2), metal);
  trans.name = 'drivetrain-trans';
  trans.position.set(frontX - 0.78, 0.34, 0);
  group.add(shaft, diff, trans);
  group.traverse((obj) => {
    if (!obj.isMesh) return;
    obj.userData.system = 'drivetrain';
    obj.userData.outline = true;
    obj.userData.inner = true;
    obj.userData.part = 'drivetrain';
    obj.userData.solidMat = metal;
  });
  parent.add(group);
  return group;
}

const LOOK_COLOR = {
  engine: 0xe09078,
  suspension: 0x5f86aa,
  brakes: 0xff2a1a,
  fuel: 0xf0b040,
  exhaust: 0xf0e0c8,
  drivetrain: 0x6a7888,
};
const LOOK_EMIT = {
  engine: 0xff6040,
  suspension: 0x3080d0,
  brakes: 0xff1008,
  fuel: 0xffb020,
  exhaust: 0xffe2b0,
  drivetrain: 0x203040,
};

function rearFaceX(THREE, root) {
  let minX = Infinity;
  const v = new THREE.Vector3();
  root.traverse((obj) => {
    if (!obj.isMesh || obj.userData.inner || !obj.geometry?.attributes?.position) return;
    const pos = obj.geometry.attributes.position;
    for (let i = 0; i < pos.count; i += 6) {
      v.fromBufferAttribute(pos, i);
      obj.localToWorld(v);
      if (v.y > 0.2 && v.y < 0.58 && Math.abs(v.z) < 0.9) minX = Math.min(minX, v.x);
    }
  });
  if (Number.isFinite(minX)) return minX;
  const box = new THREE.Box3().setFromObject(root);
  return box.min.x;
}

export function applyLook(THREE, root, mode, focus = {}) {
  const highlight = mode === 'highlight';
  const selected = focus.selected || null;
  const hovered = focus.hovered && focus.hovered !== selected ? focus.hovered : null;
  const shell = root.userData.shellMat;
  if (shell) {
    shell.uniforms.uOpacity.value = highlight ? 0.5 : (root.userData.shellClearOpacity ?? 0.3);
    shell.uniforms.uEdge.value = highlight ? 0.58 : 0.9;
    shell.uniforms.uColor.value.set(highlight ? 0xf7f8fa : (root.userData.shellClearColor ?? 0x8e949b));
    shell.uniforms.uRim.value.set(highlight ? 0xd5dbe2 : 0x111111);
  }
  const lookMats = root.userData.lookMats || (root.userData.lookMats = {});
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.userData.system || !obj.material || !obj.material.emissive) return;
    const system = obj.userData.system;
    const category = obj.userData.category || system;
    if (!obj.userData.baseMat) obj.userData.baseMat = obj.material;
    const hot = category === selected ? 'select' : (category === hovered ? 'hover' : '');
    if (hot) {
      const mats = root.userData.focusMats || (root.userData.focusMats = {});
      const key = `${category}:${hot}`;
      if (!mats[key]) {
        mats[key] = obj.userData.baseMat.clone();
        mats[key].transparent = true;
        mats[key].opacity = 1;
        mats[key].depthTest = false;
        mats[key].depthWrite = false;
        if (hot === 'select') {
          mats[key].color.set(0x2a2a2a);
          mats[key].emissive.set(0xe10600);
          mats[key].emissiveIntensity = 1.05;
        } else {
          mats[key].color.set(0x5a5a5a);
          mats[key].emissive.set(0xff6b63);
          mats[key].emissiveIntensity = 0.48;
        }
      }
      obj.material = mats[key];
      obj.renderOrder = 5;
    } else if (highlight) {
      let mat = lookMats[system];
      if (!mat) {
        mat = obj.userData.baseMat.clone();
        mat.color.set(LOOK_COLOR[system] || 0xd0d0d0);
        mat.emissive.set(LOOK_EMIT[system] || 0x888888);
        mat.emissiveIntensity = 1.15;
        mat.metalness = 0.2;
        mat.roughness = 0.42;
        mat.transparent = true;
        mat.opacity = 1;
        mat.depthTest = false;
        mat.depthWrite = false;
        lookMats[system] = mat;
      }
      obj.material = mat;
      obj.renderOrder = 5;
    } else {
      obj.material = obj.userData.baseMat;
      obj.renderOrder = 0;
    }
  });
  if ((highlight || selected || hovered) && !root.userData.outlines) buildLookOutlines(THREE, root);
  const outlines = root.userData.outlines || {};
  for (const [key, lines] of Object.entries(outlines)) {
    const hot = key === selected ? 'select' : (key === hovered ? 'hover' : '');
    lines.visible = Boolean(hot) || highlight;
    if (hot === 'select') lines.material.color.set(0xe10600);
    else if (hot === 'hover') lines.material.color.set(0xff6b63);
    else lines.material.color.set(0x2a3036);
  }
}

function buildLookOutlines(THREE, root) {
  root.updateWorldMatrix(true, true);
  const buckets = new Map();
  root.traverse((mesh) => {
    if (!mesh.isMesh || !mesh.userData.outline || !mesh.userData.system) return;
    const geo = mesh.geometry;
    const tris = geo.index ? geo.index.count / 3 : (geo.attributes.position?.count || 0) / 3;
    if (tris > 2800) return;
    const edges = new THREE.EdgesGeometry(geo, 28);
    const parentInv = new THREE.Matrix4().copy(root.matrixWorld).invert();
    edges.applyMatrix4(parentInv.multiply(mesh.matrixWorld));
    const key = mesh.userData.category || mesh.userData.system;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(edges);
  });
  const outlines = {};
  for (const [system, geos] of buckets) {
    let offset = 0;
    const positions = [];
    for (const geo of geos) {
      const attr = geo.getAttribute('position');
      for (let i = 0; i < attr.count; i += 1) positions.push(attr.getX(i), attr.getY(i), attr.getZ(i));
      offset += attr.count;
    }
    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    const lines = new THREE.LineSegments(merged, new THREE.LineBasicMaterial({
      color: 0x2a3036,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
    }));
    lines.renderOrder = 7;
    lines.raycast = () => {};
    lines.frustumCulled = false;
    root.add(lines);
    outlines[system] = lines;
  }
  root.userData.outlines = outlines;
}

function shellGrid(THREE, root) {
  root.updateWorldMatrix(true, true);
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const roof = new Map();
  const side = new Map();
  const stash = (map, key, value) => map.set(key, Math.max(map.get(key) || -Infinity, value));
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry || !obj.geometry.attributes || !obj.geometry.attributes.position) return;
    let parent = obj.parent;
    while (parent) {
      if (parent.name === 'inner-frame' || parent.name === 'roll-cage') return;
      parent = parent.parent;
    }
    const pos = obj.geometry.attributes.position;
    const matrix = new THREE.Matrix4().multiplyMatrices(inv, obj.matrixWorld);
    const step = Math.max(1, Math.floor(pos.count / 700));
    const point = new THREE.Vector3();
    for (let i = 0; i < pos.count; i += step) {
      point.fromBufferAttribute(pos, i).applyMatrix4(matrix);
      if (point.y < 0.08 || point.y > 1.7) continue;
      const ix = Math.round(point.x / 0.1);
      const iz = Math.round(point.z / 0.1);
      stash(roof, `${ix}:${iz}`, point.y);
      if (point.y > 0.35 && point.y < 1.15) stash(side, String(ix), Math.abs(point.z));
    }
  });
  return {
    roof(x, z = 0) {
      const ix = Math.round(x / 0.1);
      const iz = Math.round(z / 0.1);
      let y = -Infinity;
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dz = -1; dz <= 1; dz += 1) y = Math.max(y, roof.get(`${ix + dx}:${iz + dz}`) || -Infinity);
      }
      return Number.isFinite(y) && y > 0.4 ? y : 1.08;
    },
    side(x) {
      const ix = Math.round(x / 0.1);
      let z = 0;
      for (let dx = -2; dx <= 2; dx += 1) z = Math.max(z, side.get(String(ix + dx)) || 0);
      return z > 0.2 ? z : 0.86;
    },
  };
}

function addRollCage(THREE, parent, root) {
  const mainR = (1.75 * 0.0254) / 2;
  const supportR = (1.5 * 0.0254) / 2;
  const material = new THREE.MeshStandardMaterial({
    color: 0x5c6770,
    metalness: 0.78,
    roughness: 0.28,
    emissive: 0x1a1e22,
    emissiveIntensity: 0.35,
  });
  const cage = new THREE.Group();
  cage.name = 'roll-cage';
  cage.raycast = () => {};
  const grid = shellGrid(THREE, root);
  let crownX = 0;
  let crownY = 0;
  for (let x = -1.15; x <= 0.7; x += 0.05) {
    const y = grid.roof(x, 0);
    if (y > crownY) {
      crownY = y;
      crownX = x;
    }
  }
  const hoopX = crownX - 0.3;
  const headerX = crownX + 0.22;
  const skin = 0.07;
  const underRoof = (x, z = 0) => grid.roof(x, z) - skin;
  const floorY = 0.22;
  const doorZ = Math.min(0.46, Math.max(0.38, grid.side(crownX) * 0.5));
  const roofZ = Math.min(0.28, doorZ * 0.62);
  const sillZ = Math.min(doorZ * 0.88, 0.42);
  const harnessY = Math.min(0.8, underRoof(hoopX) - 0.22);
  const v = (x, y, z) => new THREE.Vector3(x, y, z);
  const joints = [];
  const addTube = (points, radius) => {
    const curve = points.length < 3
      ? new THREE.LineCurve3(points[0], points[1])
      : new THREE.CatmullRomCurve3(points, false, 'centripetal', 0.1);
    const length = curve.getLength();
    const geo = new THREE.TubeGeometry(curve, Math.max(1, Math.round(length / 0.09)), radius, 7, false);
    const mesh = new THREE.Mesh(geo, material);
    mesh.raycast = () => {};
    mesh.userData.cage = true;
    cage.add(mesh);
    for (const point of points) joints.push(point);
    return mesh;
  };
  addTube([
    v(hoopX, floorY, -sillZ),
    v(hoopX, 0.7, -doorZ),
    v(hoopX, underRoof(hoopX, -roofZ), -roofZ),
    v(hoopX, underRoof(hoopX, 0), 0),
    v(hoopX, underRoof(hoopX, roofZ), roofZ),
    v(hoopX, 0.7, doorZ),
    v(hoopX, floorY, sillZ),
  ], mainR);
  const baseX = headerX + 0.2;
  const baseY = 0.5;
  addTube([
    v(baseX, baseY, -sillZ),
    v(headerX + 0.1, (baseY + underRoof(headerX)) * 0.55, -doorZ * 0.88),
    v(headerX, underRoof(headerX, -roofZ), -roofZ),
    v(headerX, underRoof(headerX, 0), 0),
    v(headerX, underRoof(headerX, roofZ), roofZ),
    v(headerX + 0.1, (baseY + underRoof(headerX)) * 0.55, doorZ * 0.88),
    v(baseX, baseY, sillZ),
  ], mainR);
  for (const z of [-0.15, 0.15]) {
    addTube([
      v(headerX, underRoof(headerX, z), z),
      v((headerX + hoopX) / 2, underRoof((headerX + hoopX) / 2, z), z),
      v(hoopX, underRoof(hoopX, z), z),
    ], supportR);
  }
  for (const sign of [-1, 1]) {
    addTube([
      v(baseX, floorY, sign * sillZ),
      v((baseX + hoopX) / 2, floorY + 0.02, sign * sillZ),
      v(hoopX, floorY, sign * sillZ),
    ], mainR);
    addTube([
      v(baseX, floorY + 0.04, sign * sillZ),
      v((baseX + hoopX) / 2, 0.76, sign * doorZ),
      v(hoopX, harnessY, sign * doorZ * 0.94),
    ], mainR);
    addTube([
      v(baseX, baseY, sign * sillZ),
      v((baseX + hoopX) / 2, 0.52, sign * doorZ),
      v(hoopX, floorY + 0.06, sign * sillZ),
    ], mainR);
    addTube([
      v(baseX, 0.62, sign * sillZ * 0.96),
      v((baseX + hoopX) / 2, 0.64, sign * doorZ),
      v(hoopX, 0.66, sign * doorZ * 0.94),
    ], supportR);
    addTube([
      v((baseX + hoopX) / 2, 0.66, sign * doorZ),
      v((baseX + hoopX) / 2, floorY + 0.02, sign * sillZ),
    ], supportR);
  }
  addTube([
    v(baseX, baseY, -sillZ),
    v(baseX - 0.04, baseY + 0.03, 0),
    v(baseX, baseY, sillZ),
  ], mainR);
  addTube([
    v(hoopX, harnessY, -doorZ * 0.94),
    v(hoopX + 0.015, harnessY + 0.01, 0),
    v(hoopX, harnessY, doorZ * 0.94),
  ], mainR);
  addTube([
    v(hoopX, floorY + 0.05, -sillZ * 0.8),
    v(hoopX, underRoof(hoopX) - 0.08, doorZ * 0.45),
  ], mainR);
  const rearX = hoopX - 0.42;
  const towerY = Math.min(0.58, underRoof(rearX) - 0.22);
  const towerZ = Math.min(0.36, Math.max(0.26, grid.side(rearX) * 0.4));
  for (const sign of [-1, 1]) {
    addTube([
      v(hoopX, underRoof(hoopX, sign * roofZ) - 0.02, sign * roofZ),
      v((hoopX + rearX) / 2, (underRoof(hoopX) + towerY) / 2, sign * (roofZ + towerZ) * 0.5),
      v(rearX, towerY, sign * towerZ),
    ], mainR);
  }
  addTube([
    v(hoopX, underRoof(hoopX) - 0.05, -roofZ * 0.75),
    v(rearX + 0.06, towerY + 0.02, towerZ),
  ], supportR);
  addTube([
    v(hoopX, underRoof(hoopX) - 0.05, roofZ * 0.75),
    v(rearX + 0.06, towerY + 0.02, -towerZ),
  ], supportR);
  const seen = [];
  for (const point of joints) {
    if (seen.some((other) => other.distanceToSquared(point) < 0.002)) continue;
    seen.push(point);
    const ball = new THREE.Mesh(new THREE.SphereGeometry(mainR * 1.25, 8, 6), material);
    ball.position.copy(point);
    ball.raycast = () => {};
    ball.userData.cage = true;
    cage.add(ball);
  }
  let tris = 0;
  cage.traverse((obj) => {
    if (!obj.isMesh) return;
    obj.raycast = () => {};
    obj.userData.cage = true;
    const geo = obj.geometry;
    tris += geo.index ? geo.index.count / 3 : (geo.attributes.position ? geo.attributes.position.count / 3 : 0);
  });
  cage.userData.triangles = Math.round(tris);
  parent.add(cage);
  return cage;
}

export function dressGhost(THREE, root, anchorDoc, options = {}) {
  const shell = makeShellMaterial(THREE, options.shell === 'black' ? 'black' : 'silver');
  root.userData.shellMat = shell;
  root.userData.shellClearOpacity = shell.uniforms.uOpacity.value;
  root.userData.shellClearColor = shell.uniforms.uColor.value.getHex();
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
    obj.renderOrder = 1;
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
  const blockGeo = beveledPlate(THREE, 0.46, 0.24, 0.15, 0.02, 0.006);
  blockGeo.rotateX(-Math.PI / 2);
  const crankcase = new THREE.Mesh(blockGeo, materials.engine);
  engine.add(crankcase);
  const coverGeo = beveledPlate(THREE, 0.36, 0.09, 0.028, 0.012, 0.003);
  coverGeo.rotateX(-Math.PI / 2);
  const packGeo = beveledPlate(THREE, 0.048, 0.026, 0.01, 0.004, 0.0014);
  packGeo.rotateX(-Math.PI / 2);
  const addBank = (sign) => {
    const bank = new THREE.Group();
    bank.rotation.x = sign * (Math.PI / 6);
    bank.position.set(0, 0.09, sign * 0.07);
    const head = new THREE.Mesh(beveledPlate(THREE, 0.38, 0.07, 0.04, 0.01, 0.003), materials.engine);
    head.geometry.rotateX(-Math.PI / 2);
    head.position.y = 0.02;
    const v6Cover = new THREE.Mesh(coverGeo, materials.alloy);
    v6Cover.position.y = 0.055;
    bank.add(head, v6Cover);
    for (const x of [-0.12, -0.04, 0.04, 0.12]) {
      const rib = new THREE.Mesh(new THREE.BoxGeometry(0.01, 0.006, 0.062), materials.alloy);
      rib.position.set(x, 0.078, 0);
      bank.add(rib);
    }
    for (const x of [-0.1, 0, 0.1]) {
      const coilPack = new THREE.Mesh(packGeo, materials.engine);
      coilPack.position.set(x, 0.09, sign * 0.01);
      bank.add(coilPack);
    }
    engine.add(bank);
  };
  addBank(-1);
  addBank(1);
  const plenumGeo = beveledPlate(THREE, 0.32, 0.1, 0.06, 0.012, 0.004);
  const plenumPos = plenumGeo.attributes.position;
  for (let i = 0; i < plenumPos.count; i += 1) {
    const taper = 1 - 0.22 * (plenumPos.getX(i) / 0.16);
    plenumPos.setY(i, plenumPos.getY(i) * taper);
    plenumPos.setZ(i, plenumPos.getZ(i) * taper);
  }
  plenumPos.needsUpdate = true;
  plenumGeo.computeVertexNormals();
  plenumGeo.rotateX(-Math.PI / 2);
  const v6Plenum = new THREE.Mesh(plenumGeo, materials.alloy);
  v6Plenum.position.set(0.01, 0.28, 0);
  const v6Throttle = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.026, 0.06, 16), materials.engine);
  v6Throttle.rotation.z = Math.PI / 2;
  v6Throttle.position.set(0.22, 0.27, 0);
  const v6Flange = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.008, 16), materials.alloy);
  v6Flange.rotation.z = Math.PI / 2;
  v6Flange.position.set(0.248, 0.27, 0);
  engine.add(v6Plenum, v6Throttle, v6Flange);
  for (const sign of [-1, 1]) {
    for (const x of [-0.08, 0.01, 0.1]) {
      const v6Runner = new THREE.Mesh(
        new THREE.TubeGeometry(new THREE.CatmullRomCurve3([
          new THREE.Vector3(x * 0.55, 0.255, sign * 0.01),
          new THREE.Vector3(x, 0.2, sign * 0.07),
          new THREE.Vector3(x, 0.125, sign * 0.125),
        ]), 14, 0.009, 8, false),
        materials.alloy,
      );
      engine.add(v6Runner);
    }
  }
  const drive = new THREE.Group();
  drive.position.set(0.3, 0.0, 0);
  const pulleys = [
    ['v6CrankPulley', -0.05, 0, 0.055],
    ['v6Alternator', 0.11, 0.06, 0.036],
    ['v6SteeringPump', 0.1, -0.065, 0.032],
    ['v6Compressor', 0.0, 0.085, 0.04],
    ['v6Idler', 0.02, -0.04, 0.018],
    ['v6Tensioner', 0.055, 0.012, 0.022],
  ];
  const beltPoints = [];
  let beltY = 0;
  let beltZ = 0;
  for (const [, y, z] of pulleys) {
    beltY += y;
    beltZ += z;
  }
  beltY /= pulleys.length;
  beltZ /= pulleys.length;
  for (const [name, y, z, radius] of pulleys) {
    const profile = [
      new THREE.Vector2(radius * 0.45, -0.008),
      new THREE.Vector2(radius, -0.007),
      new THREE.Vector2(radius * 0.9, -0.002),
      new THREE.Vector2(radius, 0.002),
      new THREE.Vector2(radius * 0.9, 0.006),
      new THREE.Vector2(radius, 0.008),
      new THREE.Vector2(radius * 0.45, 0.009),
    ];
    const pulley = new THREE.Mesh(new THREE.LatheGeometry(profile, 16), materials.alloy);
    pulley.name = name;
    pulley.rotation.z = Math.PI / 2;
    pulley.position.set(0, y, z);
    drive.add(pulley);
    const outY = y - beltY;
    const outZ = z - beltZ;
    const outLen = Math.hypot(outY, outZ) || 1;
    beltPoints.push(new THREE.Vector3(0, y + (outY / outLen) * radius, z + (outZ / outLen) * radius));
  }
  const compressor = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.055, 0.05), materials.engine);
  compressor.position.set(-0.03, 0.0, 0.085);
  drive.add(compressor);
  beltPoints.sort((a, b) => Math.atan2(a.z - beltZ, a.y - beltY) - Math.atan2(b.z - beltZ, b.y - beltY));
  const beltCurve = new THREE.CatmullRomCurve3(beltPoints, true);
  const beltN = 56;
  const beltPos = [];
  const beltIdx = [];
  const halfW = 0.005;
  for (let i = 0; i <= beltN; i += 1) {
    const p = beltCurve.getPoint(i / beltN);
    const tan = beltCurve.getTangent(i / beltN);
    const side = new THREE.Vector3(-tan.z, 0, tan.y);
    if (side.lengthSq() < 1e-8) side.set(0, 1, 0);
    side.normalize().multiplyScalar(halfW);
    beltPos.push(p.x, p.y + side.y, p.z + side.z, p.x, p.y - side.y, p.z - side.z);
  }
  for (let i = 0; i < beltN; i += 1) {
    const o = i * 2;
    beltIdx.push(o, o + 1, o + 2, o + 1, o + 3, o + 2, o, o + 2, o + 1, o + 1, o + 2, o + 3);
  }
  const beltGeo = new THREE.BufferGeometry();
  beltGeo.setAttribute('position', new THREE.Float32BufferAttribute(beltPos, 3));
  beltGeo.setIndex(beltIdx);
  beltGeo.computeVertexNormals();
  const v6Belt = new THREE.Mesh(beltGeo, materials.tire);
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
  const bootGeo = new THREE.LatheGeometry([
    new THREE.Vector2(0.005, 0),
    new THREE.Vector2(0.014, 0.01),
    new THREE.Vector2(0.007, 0.02),
  ], 8);
  const addLink = (a, b) => {
    const arm = forgedArm(THREE, a, b, strutMat);
    markPart(arm, 'suspension', strutMat, materials.hot);
    const bush = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 0.024, 16), materials.tire);
    bush.position.copy(b);
    markPart(bush, 'suspension', materials.tire, materials.hot);
    const joint = new THREE.Mesh(new THREE.SphereGeometry(0.011, 10, 8), materials.rim);
    joint.position.copy(a);
    markPart(joint, 'suspension', materials.rim, materials.hot);
    const boot = new THREE.Mesh(bootGeo, materials.tire);
    boot.position.copy(a);
    boot.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3().subVectors(b, a).normalize());
    markPart(boot, 'suspension', materials.tire, materials.hot);
    suspension.add(arm, bush, joint, boot);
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
      addLink(hub, new THREE.Vector3(hub.x + 0.22, hub.y - 0.04, inboard));
      addLink(hub, new THREE.Vector3(hub.x - 0.18, hub.y - 0.03, inboard * 0.82));
      addLink(knuckleTop, new THREE.Vector3(hub.x + 0.14, hub.y + 0.18, inboard * 0.72));
      addLink(knuckleTop, new THREE.Vector3(hub.x - 0.12, hub.y + 0.16, inboard * 0.68));
    } else {
      addLink(hub, new THREE.Vector3(hub.x + 0.02, hub.y - 0.03, inboard));
      addLink(knuckleTop, new THREE.Vector3(hub.x - 0.04, hub.y + 0.14, inboard));
      addLink(hub, new THREE.Vector3(hub.x - 0.18, hub.y + 0.01, inboard * 0.88));
    }
    const spanLen = tower.distanceTo(knuckleTop);
    const springR = 0.07;
    const springLen = spanLen * 0.42;
    if (coilover) {
      const teeth = [];
      const bodyR = 0.018;
      const bodyLen = spanLen * 0.62;
      for (let i = 0; i <= 18; i += 1) {
        const y = -bodyLen / 2 + (i / 18) * bodyLen;
        teeth.push(new THREE.Vector2(bodyR, y));
        teeth.push(new THREE.Vector2(bodyR * 1.28, y + bodyLen / 18 * 0.42));
      }
      const body = new THREE.Mesh(new THREE.LatheGeometry(teeth, 24), strutMat);
      placeOnStrut(body, knuckleTop, tower, 0.48, false);
      const perch = new THREE.Mesh(new THREE.LatheGeometry([
        new THREE.Vector2(0.02, -0.006),
        new THREE.Vector2(springR + 0.008, -0.005),
        new THREE.Vector2(springR + 0.004, 0),
        new THREE.Vector2(springR + 0.008, 0.004),
        new THREE.Vector2(0.02, 0.006),
      ], 48), materials.alloy);
      placeOnStrut(perch, knuckleTop, tower, 0.3, false);
      const lock = new THREE.Mesh(new THREE.LatheGeometry([
        new THREE.Vector2(0.016, -0.004),
        new THREE.Vector2(0.028, -0.003),
        new THREE.Vector2(0.022, 0),
        new THREE.Vector2(0.028, 0.003),
        new THREE.Vector2(0.016, 0.004),
      ], 48), materials.alloy);
      placeOnStrut(lock, knuckleTop, tower, 0.24, false);
      const spring = new THREE.Mesh(helixGeometry(THREE, springR, 0.0065, 6, springLen), strutMat);
      placeOnStrut(spring, knuckleTop, tower, 0.5, false);
      const hat = new THREE.Mesh(new THREE.LatheGeometry([
        new THREE.Vector2(0.016, -0.008),
        new THREE.Vector2(0.055, -0.004),
        new THREE.Vector2(0.06, 0.004),
        new THREE.Vector2(0.02, 0.012),
        new THREE.Vector2(0.012, 0.02),
      ], 48), materials.alloy);
      placeOnStrut(hat, knuckleTop, tower, 0.74, false);
      const ball = new THREE.Mesh(new THREE.SphereGeometry(0.014, 10, 8), materials.alloy);
      placeOnStrut(ball, knuckleTop, tower, 0.9, false);
    } else {
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, spanLen * 0.4, 12), strutMat);
      placeOnStrut(body, knuckleTop, tower, 0.5, false);
      const spring = new THREE.Mesh(helixGeometry(THREE, 0.045, 0.005, 5, spanLen * 0.3), strutMat);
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

  addRollCage(THREE, inner, root);

  const replaced = inner.children.filter(o => !/^part-(coolant|brake-fluid|oil)$/.test(o.name));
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
  const exhaust = addCatback(THREE, inner, materials);
  exhaust.visible = false;
  root.updateMatrixWorld(true);
  const bumperX = rearFaceX(THREE, root);
  exhaust.visible = true;
  exhaust.position.set(bumperX + 0.28, 0.32, 0);
  const previousCount = inner.children.length;
  addFuelTank(THREE, inner, materials, rearX);
  addDrivetrain(THREE, inner, materials, frontX, rearX);
  replaced.push(exhaust,...inner.children.slice(previousCount));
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

  root.traverse((obj) => {
    if (!obj.isMesh) return;
    const part = obj.userData.part;
    if (part === 'engine') obj.userData.system = 'engine';
    else if (part === 'suspension') obj.userData.system = 'suspension';
    else if (obj.userData.brake) obj.userData.system = 'brakes';
    if (!obj.userData.system) return;
    const geo = obj.geometry;
    const tris = geo && (geo.index ? geo.index.count / 3 : (geo.attributes.position?.count || 0) / 3);
    obj.userData.outline = tris > 0 && tris < 2800;
    const spot = new THREE.Vector3();
    obj.getWorldPosition(spot);
    const front = root.worldToLocal(spot.clone()).x >= 0;
    if (obj.userData.system === 'suspension') obj.userData.category = front ? 'front-suspension' : 'rear-suspension';
    else if (obj.userData.system === 'brakes') obj.userData.category = (part === 'lr' || part === 'rr' || !front) ? 'rear-brakes' : 'front-brakes';
    else if (obj.userData.system === 'engine') obj.userData.category = 'engine';
    else obj.userData.category = obj.userData.system;
  });

  const midNode = (a, b, lift) => {
    const node = new THREE.Object3D();
    if (a && b) node.position.copy(a.position).lerp(b.position, 0.5);
    node.position.y += lift || 0;
    root.add(node);
    return node;
  };
  const callouts = {
    engine: tags.engine,
    'front-suspension': midNode(tags.lf, tags.rf, 0),
    'rear-suspension': midNode(tags.lr, tags.rr, 0),
    'front-brakes': midNode(tags.lf, tags.rf, 0),
    'rear-brakes': midNode(tags.lr, tags.rr, 0),
    fuel: root.getObjectByName('part-fuel'),
    exhaust: exhaust.userData.anchor,
    drivetrain: root.getObjectByName('drivetrain-trans'),
  };

  if (anchorDoc && Array.isArray(anchorDoc.anchors)) {
    for (const def of anchorDoc.anchors) {
      if (!def.override) continue;
      const zone = zones.find((item) => item.part === def.part && item.name.endsWith(def.part));
      if (!zone) continue;
      zone.position.fromArray(def.position);
      if (tags[def.part]) tags[def.part].position.fromArray(def.position);
    }
  }

  if (options.mechanical && hubs.lf && hubs.rf && hubs.lr && hubs.rr) install(THREE, options.mechanical, inner, hubs, callouts, replaced);
  return {
    tags,
    zones,
    callouts,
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

export function allowLocalAssets() {
  if (typeof location === 'undefined') return false;
  if (location.protocol === 'file:') return true;
  const host = location.hostname;
  if (host === 'localhost' || host === '127.0.0.1') return true;
  try {
    return new URLSearchParams(location.search).get('local') === '1';
  } catch {
    return false;
  }
}

export async function loadBuild(force) {
  const order = force === 'sample' || !allowLocalAssets()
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
  const order = force === 'sample' || !allowLocalAssets()
    ? ['livery/sample/']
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
