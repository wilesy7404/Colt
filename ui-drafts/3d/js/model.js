import { GLTFLoader } from '../vendor/addons/loaders/GLTFLoader.js';
import { modelConfig } from '../model-config.js';
import { createCar } from './car.js';
import { normalizeRoot } from './normalize.js';

const BUDGET = modelConfig.triangleBudget || 150000;

async function fetchGltf(url) {
  let response;
  try {
    response = await fetch(url);
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const data = await response.arrayBuffer();
  const loader = new GLTFLoader();
  return loader.parseAsync(data, '');
}

function triangleCount(root) {
  let count = 0;
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry) return;
    const geo = obj.geometry;
    const tris = geo.index ? geo.index.count / 3 : (geo.attributes.position?.count || 0) / 3;
    count += tris;
  });
  return Math.round(count);
}

function rememberMaterials(root) {
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    const mats = [].concat(obj.material);
    for (const mat of mats) {
      if (mat && mat.userData.baseOpacity == null) mat.userData.baseOpacity = mat.opacity;
    }
  });
}

function setFocus(root, partId) {
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    const wheel = obj.parent && String(obj.parent.name || '').startsWith('wheel_') ? obj.parent.name : '';
    const on = Boolean(partId) && wheel === `wheel_${partId}`;
    const mats = [].concat(obj.material);
    for (const mat of mats) {
      if (!mat) continue;
      const base = mat.userData.baseOpacity ?? 1;
      mat.opacity = !partId || on ? base : 0.34;
      mat.transparent = mat.opacity < 0.999;
      if (mat.emissive) mat.emissive.set(on ? 0x6a1a14 : 0x000000);
      mat.needsUpdate = true;
    }
  });
}

function collectEmpties(root) {
  const found = new Map();
  root.traverse((obj) => {
    if (obj !== root && obj.name && obj.name.startsWith('anchor_')) found.set(obj.name, obj);
  });
  return found;
}

function bindAnchors(THREE, root, defs, edit) {
  const empties = collectEmpties(root);
  const zones = [];
  const tags = {};
  for (const def of defs.anchors) {
    const node = new THREE.Object3D();
    node.name = def.name;
    const empty = empties.get(def.name);
    if (empty) {
      const world = new THREE.Vector3();
      empty.getWorldPosition(world);
      root.worldToLocal(world);
      node.position.copy(world);
    } else {
      node.position.fromArray(def.position);
    }
    node.userData.part = def.part;
    node.userData.radius = def.radius ?? 0.35;
    root.add(node);
    const zone = {
      name: def.name,
      part: def.part,
      position: node.position.clone(),
      radius: node.userData.radius,
    };
    zones.push(zone);
    if (def.tag && !tags[def.part]) tags[def.part] = node;
    if (edit) {
      const marker = new THREE.Mesh(
        new THREE.SphereGeometry(0.07, 12, 8),
        new THREE.MeshBasicMaterial({ color: 0xe10600 }),
      );
      marker.position.copy(node.position);
      marker.raycast = () => {};
      marker.name = `edit-${def.name}`;
      root.add(marker);
    }
  }
  return { zones, tags };
}

function restCorners(THREE, root) {
  const box = new THREE.Box3().setFromObject(root);
  const corners = [];
  for (const x of [box.min.x, box.max.x]) {
    for (const y of [box.min.y, box.max.y]) {
      for (const z of [box.min.z, box.max.z]) corners.push(new THREE.Vector3(x, y, z));
    }
  }
  return corners;
}

export async function loadRaceCar(THREE, anchorDoc, edit) {
  let group = null;
  let placeholder = false;
  let procedural = false;
  const file = await fetchGltf(modelConfig.modelPath);
  if (file) {
    group = file.scene;
  } else {
    const fallback = await fetchGltf(modelConfig.fallbackPath);
    if (fallback) {
      group = fallback.scene;
      placeholder = true;
    }
  }
  if (!group) {
    group = createCar(THREE).group;
    procedural = true;
  }
  const axes = procedural
    ? { forwardAxis: '+x', upAxis: '+y' }
    : { forwardAxis: modelConfig.forwardAxis, upAxis: modelConfig.upAxis };
  normalizeRoot(THREE, group, { ...axes, targetLength: modelConfig.targetLength });
  const bound = bindAnchors(THREE, group, anchorDoc, edit);
  rememberMaterials(group);
  const triangles = triangleCount(group);
  if (triangles > BUDGET) {
    console.warn(`Car model has ${triangles} triangles. The phone budget is ${BUDGET}. Use a decimated scan.`);
  }
  const wheels = [];
  group.traverse((obj) => {
    if (obj.name && obj.name.startsWith('wheel_')) wheels.push(obj);
  });
  return {
    group,
    anchors: bound.tags,
    zones: bound.zones,
    wheels,
    placeholder,
    procedural,
    triangles,
    corners: restCorners(THREE, group),
    setFocus(partId) {
      setFocus(group, partId);
    },
  };
}

export function pickZone(root, zones, point) {
  const local = root.worldToLocal(point.clone());
  let best = null;
  let bestD = Infinity;
  for (const zone of zones) {
    const d = local.distanceTo(zone.position);
    if (d <= zone.radius && d < bestD) {
      best = zone;
      bestD = d;
    }
  }
  return { zone: best, local };
}
