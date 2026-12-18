const AXIS = {
  '+x': [1, 0, 0],
  '-x': [-1, 0, 0],
  x: [1, 0, 0],
  '+y': [0, 1, 0],
  '-y': [0, -1, 0],
  y: [0, 1, 0],
  '+z': [0, 0, 1],
  '-z': [0, 0, -1],
  z: [0, 0, 1],
};

function axisVector(THREE, name) {
  const value = AXIS[name];
  if (!value) throw new Error(`Unknown axis ${name}`);
  return new THREE.Vector3(value[0], value[1], value[2]);
}

export function alignmentQuaternion(THREE, forwardAxis, upAxis) {
  const forward = axisVector(THREE, forwardAxis);
  const up = axisVector(THREE, upAxis);
  const left = new THREE.Vector3().crossVectors(forward, up);
  if (left.lengthSq() < 1e-8) throw new Error('Forward and up axes are parallel');
  left.normalize();
  const upright = new THREE.Vector3().crossVectors(left, forward).normalize();
  const basis = new THREE.Matrix4().makeBasis(forward, upright, left);
  return new THREE.Quaternion().setFromRotationMatrix(basis.invert());
}

export function normalizeRoot(THREE, root, options) {
  const align = alignmentQuaternion(THREE, options.forwardAxis || '-z', options.upAxis || 'y');
  root.quaternion.premultiply(align);
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  const length = Math.max(size.x, 1e-4);
  const scale = (options.targetLength || 4.3) / length;
  root.scale.multiplyScalar(scale);
  root.updateMatrixWorld(true);
  const fitted = new THREE.Box3().setFromObject(root);
  const center = fitted.getCenter(new THREE.Vector3());
  root.position.x -= center.x;
  root.position.z -= center.z;
  root.position.y -= fitted.min.y;
  root.updateMatrixWorld(true);
  return new THREE.Box3().setFromObject(root);
}
