import { loadMechanical } from './mechanical.js';
import { GLTFLoader } from '../vendor/addons/loaders/GLTFLoader.js';
import { modelConfig, profileFor } from '../model-config.js';
import { createCar } from './car.js';
import { allowLocalAssets, dressGhost, loadBuild, loadLiveryPack } from './ghost.js';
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

function setFocus(THREE, root, partId) {
  const white = new THREE.Color(0xffffff);
  root.traverse((obj) => {
    if (obj.name === 'focus-ring') {
      const wheel = obj.parent && obj.parent.name;
      obj.visible = Boolean(partId) && wheel === `wheel_${partId}`;
      return;
    }
    if (!obj.isMesh) return;
    const wheel = obj.parent && String(obj.parent.name || '').startsWith('wheel_') ? obj.parent.name : '';
    const on = Boolean(partId) && wheel === `wheel_${partId}`;
    const mats = [].concat(obj.material);
    for (const mat of mats) {
      if (!mat || !mat.color) continue;
      if (!mat.userData.baseColor) mat.userData.baseColor = mat.color.clone();
      const baseOpacity = mat.userData.baseOpacity ?? mat.opacity;
      mat.color.copy(mat.userData.baseColor);
      if (partId && !on) mat.color.lerp(white, 0.42);
      mat.opacity = baseOpacity;
      mat.transparent = baseOpacity < 0.999;
      if (mat.emissive) mat.emissive.set(0x000000);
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

const OUTLINE_DIRS = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
  [1, 1, 0], [1, -1, 0], [-1, 1, 0], [1, 0, 1], [1, 0, -1], [0, 1, 1], [0, 1, -1],
];

function shellOutline(THREE, root) {
  const points = [];
  root.updateMatrixWorld(true);
  const v = new THREE.Vector3();
  const dirs = OUTLINE_DIRS.map((d) => new THREE.Vector3(...d).normalize());
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry || !obj.geometry.attributes.position) return;
    if (obj.userData.team_id) return;
    const pos = obj.geometry.attributes.position;
    const best = dirs.map(() => ({ dot: -Infinity, point: null }));
    for (let i = 0; i < pos.count; i += 1) {
      v.fromBufferAttribute(pos, i);
      obj.localToWorld(v);
      for (let d = 0; d < dirs.length; d += 1) {
        const dot = v.dot(dirs[d]);
        if (dot > best[d].dot) {
          best[d].dot = dot;
          best[d].point = v.clone();
        }
      }
    }
    for (const hit of best) {
      if (hit.point) points.push(root.worldToLocal(hit.point));
    }
  });
  return points;
}

export async function loadRaceCar(THREE, anchorDoc, edit) {
  let group = null;
  let placeholder = false;
  let procedural = false;
  let fileName = '';
  const file = allowLocalAssets() ? await fetchGltf(modelConfig.modelPath) : null;
  if (file) {
    group = file.scene;
    fileName = 'car.glb';
  } else {
    const fallback = await fetchGltf(modelConfig.fallbackPath);
    if (fallback) {
      group = fallback.scene;
      placeholder = true;
      fileName = 'placeholder-350z.glb';
    }
  }
  if (!group) {
    group = createCar(THREE).group;
    procedural = true;
  }
  const profile = profileFor(fileName);
  const axes = procedural
    ? { forwardAxis: '+x', upAxis: '+y' }
    : { forwardAxis: profile.forwardAxis, upAxis: profile.upAxis };
  normalizeRoot(THREE, group, { ...axes, targetLength: modelConfig.targetLength });
  const matte = typeof location !== 'undefined' && new URLSearchParams(location.search).get('matte') === '1';
  let bound;
  let buildDoc = null;
  let focus = (partId) => setFocus(THREE, group, partId);
  if (!procedural && matte) {
    const gray = new THREE.MeshStandardMaterial({ color: 0xdedede, roughness: 0.7, metalness: 0 });
    group.traverse((obj) => {
      if (obj.isMesh) obj.material = gray;
    });
    bound = bindAnchors(THREE, group, anchorDoc, edit);
  } else if (!procedural) {
    const params = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
    const shell = 'silver';
    const pack = await loadLiveryPack(params.get('livery'));
    buildDoc = await loadBuild(params.get('build'));
    const mechanical = await loadMechanical().catch(err => {
      console.warn('Mechanical model unavailable. Using dashboard fallback.', err);
      return null;
    });
    const dressed = dressGhost(THREE, group, anchorDoc, { shell, pack, build: buildDoc, mechanical });
    bound = dressed;
    focus = dressed.setFocus;
  } else {
    bound = bindAnchors(THREE, group, anchorDoc, edit);
  }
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
    callouts: bound.callouts || {},
    zones: bound.zones,
    wheels,
    placeholder,
    procedural,
    triangles,
    corners: restCorners(THREE, group),
    outline: shellOutline(THREE, group),
    build: buildDoc,
    setFocus: focus,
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
