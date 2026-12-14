// Procedural low-poly 2004 Nissan 350Z. No Nissan marks, badges, or text.
// +X is the nose, +Y is up, +Z is the left side of the car.

function offsetMaterial(material) {
  material.polygonOffset = true;
  material.polygonOffsetFactor = 1;
  material.polygonOffsetUnits = 1;
  return material;
}

export function createCar(THREE) {
  const group = new THREE.Group();
  const bodyMat = offsetMaterial(new THREE.MeshBasicMaterial({ color: 0xf5f5f6 }));
  const glassMat = offsetMaterial(new THREE.MeshBasicMaterial({ color: 0x2c2c2c }));
  const tireMat = offsetMaterial(new THREE.MeshBasicMaterial({ color: 0x222222 }));
  const rimMat = offsetMaterial(new THREE.MeshBasicMaterial({ color: 0xf7f7f7 }));
  const darkMat = offsetMaterial(new THREE.MeshBasicMaterial({ color: 0x1a1a1a }));
  const edgeMat = new THREE.LineBasicMaterial({ color: 0x111111 });

  function addMesh(geo, material, parent) {
    const mesh = new THREE.Mesh(geo, material);
    parent.add(mesh);
    mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo, 20), edgeMat));
    return mesh;
  }

  function box(w, h, d, x, y, z, rotZ) {
    const mesh = addMesh(new THREE.BoxGeometry(w, h, d), bodyMat, group);
    mesh.position.set(x, y, z);
    if (rotZ) mesh.rotation.z = rotZ;
    return mesh;
  }

  // Rocker, kept narrow so the wheels and haunches read outside it.
  box(3.2, 0.18, 1.15, 0.0, 0.32, 0);
  // Low nose.
  box(0.5, 0.34, 1.5, 1.94, 0.48, 0);
  // Long hood. The nose end sits lower.
  box(1.62, 0.09, 1.36, 1.02, 0.68, 0, -0.055);
  // Cowl.
  box(0.28, 0.12, 1.22, 0.28, 0.82, 0);
  // Cabin, set back and narrower than the haunches.
  box(0.7, 0.32, 1.12, -0.08, 0.96, 0);
  // Roof.
  box(0.58, 0.06, 0.98, -0.12, 1.2, 0);
  // Fastback: tall at the roof, short at the deck.
  const fast = addMesh(wedge(THREE, 0.82, 0.07, 0.28, 1.05), bodyMat, group);
  fast.position.set(-0.62, 0.9, 0);
  // Short rear deck and upright tail.
  box(0.38, 0.07, 1.22, -1.2, 0.9, 0);
  box(0.28, 0.42, 1.55, -1.78, 0.52, 0);
  // Wide rear haunches.
  box(1.12, 0.3, 0.34, -0.7, 0.58, 0.82);
  box(1.12, 0.3, 0.34, -0.7, 0.58, -0.82);
  // Front fenders over the front wheels.
  box(0.9, 0.22, 0.3, 1.22, 0.55, 0.76);
  box(0.9, 0.22, 0.3, 1.22, 0.55, -0.76);
  box(0.07, 0.045, 1.15, -1.38, 0.96, 0);

  addGlass(THREE, addMesh, glassMat, group);
  addLamps(THREE, addMesh, darkMat, group);

  const wheels = [];
  for (const spec of [
    [1.28, 0.86, 'lf'],
    [1.28, -0.86, 'rf'],
    [-1.22, 0.94, 'lr'],
    [-1.22, -0.94, 'rr'],
  ]) {
    wheels.push(makeWheel(THREE, addMesh, tireMat, rimMat, darkMat, group, spec[0], spec[1], spec[2]));
  }

  const anchors = {};
  function placeAnchor(part, x, y, z) {
    const node = new THREE.Object3D();
    node.position.set(x, y, z);
    group.add(node);
    anchors[part] = node;
  }
  placeAnchor('lf', 1.28, 0.74, 0.86);
  placeAnchor('rf', 1.28, 0.74, -0.86);
  placeAnchor('lr', -1.22, 0.74, 0.94);
  placeAnchor('rr', -1.22, 0.74, -0.94);
  placeAnchor('engine', 1.2, 0.86, 0);
  placeAnchor('fluids', 0.05, 1.28, 0);
  placeAnchor('suspension', 0.05, 0.32, 0.78);

  const pick = [];
  group.traverse((obj) => {
    if (obj.isMesh) pick.push(obj);
  });
  group.add(makeShadow(THREE));
  return { group, pick, anchors, wheels };
}

function wedge(THREE, length, heightRear, heightFront, width) {
  const hw = width / 2;
  const x0 = -length / 2;
  const x1 = length / 2;
  const verts = new Float32Array([
    x0, 0, -hw, x0, heightRear, -hw, x0, heightRear, hw, x0, 0, hw,
    x1, 0, -hw, x1, heightFront, -hw, x1, heightFront, hw, x1, 0, hw,
  ]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
  geo.setIndex([
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    3, 7, 6, 3, 6, 2,
    1, 2, 6, 1, 6, 5,
    0, 4, 7, 0, 7, 3,
  ]);
  geo.computeVertexNormals();
  return geo;
}

function addGlass(THREE, addMesh, material, parent) {
  const pane = (w, h, d, x, y, z, rotZ) => {
    const mesh = addMesh(new THREE.BoxGeometry(w, h, d), material, parent);
    mesh.position.set(x, y, z);
    if (rotZ) mesh.rotation.z = rotZ;
    return mesh;
  };
  pane(0.48, 0.03, 0.96, 0.12, 1.02, 0, 0.72);
  pane(0.62, 0.028, 0.9, -0.52, 1.08, 0, -0.38);
  pane(0.42, 0.2, 0.028, -0.02, 1.02, 0.58);
  pane(0.42, 0.2, 0.028, -0.02, 1.02, -0.58);
}

function addLamps(THREE, addMesh, material, parent) {
  const lamp = (w, h, d, x, y, z) => {
    const mesh = addMesh(new THREE.BoxGeometry(w, h, d), material, parent);
    mesh.position.set(x, y, z);
    return mesh;
  };
  lamp(0.12, 0.07, 0.36, 2.08, 0.46, 0.48);
  lamp(0.12, 0.07, 0.36, 2.08, 0.46, -0.48);
  lamp(0.05, 0.08, 0.28, -1.96, 0.56, 0.5);
  lamp(0.05, 0.08, 0.28, -1.96, 0.56, -0.5);
}

function makeWheel(THREE, addMesh, tireMat, rimMat, darkMat, parent, x, z, part) {
  const spin = new THREE.Group();
  spin.position.set(x, 0.32, z);
  const align = new THREE.Group();
  align.rotation.x = Math.PI / 2;
  spin.add(align);
  const side = z > 0 ? 1 : -1;
  const mark = (mesh) => {
    mesh.userData.part = part;
    return mesh;
  };
  mark(addMesh(new THREE.CylinderGeometry(0.32, 0.32, 0.22, 16), tireMat, align));
  const rim = mark(addMesh(new THREE.CylinderGeometry(0.2, 0.2, 0.24, 14), rimMat, align));
  rim.position.y = side * 0.012;
  const disc = mark(addMesh(new THREE.CylinderGeometry(0.22, 0.22, 0.03, 12), darkMat, align));
  disc.position.y = -side * 0.05;
  for (let i = 0; i < 5; i += 1) {
    const angle = (i / 5) * Math.PI * 2;
    const spoke = mark(addMesh(new THREE.BoxGeometry(0.03, 0.035, 0.16), rimMat, align));
    spoke.position.set(Math.sin(angle) * 0.09, side * 0.035, Math.cos(angle) * 0.09);
    spoke.rotation.y = -angle;
    const lug = mark(addMesh(new THREE.CylinderGeometry(0.015, 0.015, 0.025, 5), darkMat, align));
    const lugA = angle + 0.3;
    lug.position.set(Math.cos(lugA) * 0.065, side * 0.05, Math.sin(lugA) * 0.065);
  }
  parent.add(spin);
  return spin;
}

function makeShadow(THREE) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createRadialGradient(256, 128, 18, 256, 128, 220);
  gradient.addColorStop(0, 'rgba(17,17,17,0.16)');
  gradient.addColorStop(0.6, 'rgba(17,17,17,0.05)');
  gradient.addColorStop(1, 'rgba(17,17,17,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 512, 256);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(5.2, 2.6),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(canvas), transparent: true, depthWrite: false }),
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.01;
  mesh.raycast = () => {};
  return mesh;
}
