import * as THREE from 'three';
import { OrbitControls } from '../vendor/addons/controls/OrbitControls.js';
import { RoomEnvironment } from '../vendor/addons/environments/RoomEnvironment.js';
import { createContactShadow } from './car.js';
import { cameraPresets, presetById } from './camera-presets.js';
import { applyLook } from './ghost.js';
import { CHECKLIST, HEALTH, HEALTH_CYCLE, applyHealth, applyOverview, exampleChecks, groupStatus } from './health-car.js';
import { loadRaceCar, pickZone } from './model.js';
import { TELEMETRY_SAMPLE } from './example-status.js';
import { DOT, LEGEND, PANEL_FOOTER, PARTS, TORQUE_SOURCE, openItemsLine, partById } from './view.js';

const GLIDE_MS = cameraPresets.glideMs;

function directionFrom(azimuth, elevation) {
  const pose = orbitPose(1, azimuth, elevation, [0, 0, 0]);
  return new THREE.Vector3(...pose.position);
}

function orbitPose(dist, azimuthDeg, elevationDeg, target) {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (elevationDeg * Math.PI) / 180;
  const horiz = dist * Math.cos(el);
  return {
    position: [
      target[0] + horiz * Math.cos(az),
      target[1] + dist * Math.sin(el),
      target[2] + horiz * Math.sin(az),
    ],
    target,
  };
}

const CAR_RADIUS = 2.2;

function carSphere() {
  if (sceneBits && sceneBits.sphere) return sceneBits.sphere;
  const sphere = new THREE.Sphere(new THREE.Vector3(0, 0.55, 0), CAR_RADIUS);
  if (sceneBits && sceneBits.model) {
    new THREE.Box3().setFromObject(sceneBits.model.group).getBoundingSphere(sphere);
    sceneBits.sphere = sphere;
  }
  return sphere;
}

function sphereDistance(fovDeg, aspect, radius) {
  const v = (fovDeg * Math.PI) / 180;
  const halfH = Math.atan(Math.tan(v / 2) * Math.max(0.2, aspect));
  return Math.max(radius / Math.sin(v / 2), radius / Math.sin(halfH)) * 1.02;
}

function frameAspect(frame) {
  return Math.max(0.2, (frame.right - frame.left) / Math.max(1, frame.bottom - frame.top));
}

function ndcToStage(ndc) {
  const frame = sceneBits && sceneBits.free;
  if (!frame) {
    const w = Math.max(1, stage.clientWidth);
    const h = Math.max(1, stage.clientHeight);
    return { x: (ndc.x * 0.5 + 0.5) * w, y: (-ndc.y * 0.5 + 0.5) * h };
  }
  const w = Math.max(1, frame.right - frame.left);
  const h = Math.max(1, frame.bottom - frame.top);
  return {
    x: frame.left + (ndc.x * 0.5 + 0.5) * w,
    y: frame.top + (-ndc.y * 0.5 + 0.5) * h,
  };
}

function shiftPose(pose, ndcX, ndcY, fovDeg, aspect) {
  const look = new THREE.Vector3(...pose.target);
  const cam = new THREE.Vector3(...pose.position);
  const dist = cam.distanceTo(look);
  const probe = new THREE.PerspectiveCamera(fovDeg, aspect, 0.1, 80);
  probe.position.copy(cam);
  probe.lookAt(look);
  probe.updateMatrixWorld();
  const right = new THREE.Vector3().setFromMatrixColumn(probe.matrixWorld, 0);
  const up = new THREE.Vector3().setFromMatrixColumn(probe.matrixWorld, 1);
  const fov = (fovDeg * Math.PI) / 180;
  const height = 2 * Math.tan(fov / 2) * dist;
  const width = height * aspect;
  const shift = new THREE.Vector3()
    .addScaledVector(right, -ndcX * width / 2)
    .addScaledVector(up, -ndcY * height / 2);
  look.add(shift);
  cam.add(shift);
  return { position: [cam.x, cam.y, cam.z], target: [look.x, look.y, look.z] };
}

const CAR_CORNERS = [];
for (const x of [-2.15, 2.16]) {
  for (const y of [0, 1.28]) {
    for (const z of [-0.96, 0.96]) CAR_CORNERS.push(new THREE.Vector3(x, y, z));
  }
}

function currentCorners() {
  return sceneBits && sceneBits.corners ? sceneBits.corners : CAR_CORNERS;
}

function projectPoints(cam, points, vw, vh) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const corner of points) {
    const p = corner.clone().project(cam);
    const sx = (p.x * 0.5 + 0.5) * vw;
    const sy = (-p.y * 0.5 + 0.5) * vh;
    minX = Math.min(minX, sx);
    maxX = Math.max(maxX, sx);
    minY = Math.min(minY, sy);
    maxY = Math.max(maxY, sy);
  }
  return { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
}

function projectSpan(cam, vw, vh) {
  const outline = sceneBits && sceneBits.model && sceneBits.model.outline;
  if (outline && outline.length && sceneBits.model.group) {
    const world = outline.map((point) => point.clone().applyMatrix4(sceneBits.model.group.matrixWorld));
    return projectPoints(cam, world, vw, vh);
  }
  return projectPoints(cam, currentCorners(), vw, vh);
}

function railsMode(vw, vh) {
  return vw < 760 && vw < vh * 1.15;
}

function safeFrame(phone, open) {
  document.body.classList.toggle('pin-layout', stage.clientWidth < 600 && mode === 'pre');
  const vw = Math.max(1, stage.clientWidth);
  const vh = Math.max(1, stage.clientHeight);
  const stageBox = stage.getBoundingClientRect();
  const rails = railsMode(vw, vh) && !open && mode === 'pre';
  let top = phone ? 12 : 8;
  const crumbBox = crumb.getBoundingClientRect();
  const crumbBottom = crumbBox.bottom - stageBox.top;
  if (crumbBottom > 0 && crumbBottom < vh * 0.45) top = Math.max(top, crumbBottom + 6);
  let bottom = vh - 12;
  let left = phone ? 8 : 16;
  let right = vw - (phone ? 8 : 16);
  if (!open) {
    for (const id of phone ? ['cams', 'open-items', 'hint'] : ['open-items', 'hint']) {
      const el = document.getElementById(id);
      if (!el || el.hidden) continue;
      const box = el.getBoundingClientRect();
      const y = box.top - stageBox.top;
      if (y > 40 && y < vh) bottom = Math.min(bottom, y - 8);
    }
  }
  if (open && phone) bottom = vh * 0.46;
  if (open && !phone) right = vw * 0.56;
  if (rails) {
    const band = 64;
    top += band;
    bottom -= band;
    left = 8;
    right = vw - 8;
  } else if (!open && mode === 'pre') {
    let col = 0;
    document.querySelectorAll('.callout').forEach((el) => { col = Math.max(col, el.offsetWidth || 0); });
    if (col < 48) col = vw < 600 ? 148 : 176;
    left = Math.max(left, col + 8);
    right = Math.min(right, vw - col - 8);
  }
  if (bottom < top + 80) bottom = vh - 12;
  if (right < left + 48) {
    const mid = vw / 2;
    left = mid - 24;
    right = mid + 24;
  }
  return { vw, vh, top, bottom, left, right, rails };
}

function modelCorners() {
  if (!sceneBits || !sceneBits.model) return CAR_CORNERS;
  const box = new THREE.Box3().setFromObject(sceneBits.model.group);
  const pts = [];
  for (const x of [box.min.x, box.max.x]) {
    for (const y of [box.min.y, box.max.y]) {
      for (const z of [box.min.z, box.max.z]) pts.push(new THREE.Vector3(x, y, z));
    }
  }
  return pts;
}

function projectCanvas(cam, points) {
  const vw = Math.max(1, stage.clientWidth);
  const vh = Math.max(1, stage.clientHeight);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const corner of points) {
    const p = corner.clone().project(cam);
    const sx = (p.x * 0.5 + 0.5) * vw;
    const sy = (-p.y * 0.5 + 0.5) * vh;
    minX = Math.min(minX, sx);
    maxX = Math.max(maxX, sx);
    minY = Math.min(minY, sy);
    maxY = Math.max(maxY, sy);
  }
  return { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY };
}

function projectInto(cam, points, frame) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const spanX = Math.max(1, frame.right - frame.left);
  const spanY = Math.max(1, frame.bottom - frame.top);
  for (const corner of points) {
    const p = corner.clone().project(cam);
    const sx = frame.left + (p.x * 0.5 + 0.5) * spanX;
    const sy = frame.top + (-p.y * 0.5 + 0.5) * spanY;
    minX = Math.min(minX, sx);
    maxX = Math.max(maxX, sx);
    minY = Math.min(minY, sy);
    maxY = Math.max(maxY, sy);
  }
  return { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY };
}

function fitOrbit(azimuth, elevation, phone, open) {
  const frame = safeFrame(phone, open);
  const fov = phone ? 30 : 26;
  const aspect = frameAspect(frame);
  const sphere = carSphere();
  const center = [sphere.center.x, sphere.center.y, sphere.center.z];
  const corners = modelCorners();
  const wantW = frame.vw * (frame.rails ? 0.88 : 0.7);
  const wantH = Math.max(40, (frame.bottom - frame.top) * 0.92);
  let dist = sphereDistance(fov, aspect, sphere.radius);
  const cam = new THREE.PerspectiveCamera(fov, aspect, 0.02, 200);
  for (let i = 0; i < 8; i += 1) {
    const pose = orbitPose(dist, azimuth, elevation, center);
    cam.position.set(...pose.position);
    cam.up.set(0, 1, 0);
    cam.lookAt(center[0], center[1], center[2]);
    cam.updateProjectionMatrix();
    const box = projectInto(cam, corners, frame);
    if (box.w > 8 && box.h > 8) dist *= Math.max(box.w / wantW, box.h / wantH);
  }
  const pose = orbitPose(dist, azimuth, elevation, center);
  pose.fitDistance = dist;
  window.__frame = {
    dist,
    radius: sphere.radius,
    left: frame.left,
    right: frame.right,
    top: frame.top,
    bottom: frame.bottom,
    rails: frame.rails,
  };
  return pose;
}

let holdFrame = true;
let dragging = false;

function visibleRect() {
  const vw = Math.max(1, stage.clientWidth);
  const vh = Math.max(1, stage.clientHeight);
  const stageBox = stage.getBoundingClientRect();
  let top = 8;
  const crumbBox = crumb.getBoundingClientRect();
  const crumbBottom = crumbBox.bottom - stageBox.top;
  if (crumbBottom > 0 && crumbBottom < vh * 0.4) top = Math.max(top, crumbBottom + 8);
  let bottom = vh - 8;
  let left = 8;
  let right = vw - 8;
  const panelOpen = panel.classList.contains('open');
  if (panelOpen && vw >= 800) {
    const box = panel.getBoundingClientRect();
    const edge = box.left - stageBox.left;
    if (edge > vw * 0.35 && edge < vw) right = Math.min(right, edge - 8);
  }
  if (!panelOpen || vw < 800) {
    const chrome = vw < 800 ? ['cams', 'open-items'] : ['cams', 'open-items', 'hint'];
    for (const id of chrome) {
      const el = document.getElementById(id);
      if (!el || el.hidden) continue;
      const box = el.getBoundingClientRect();
      const y = box.top - stageBox.top;
      if (y > 40 && y < vh) bottom = Math.min(bottom, y - 8);
    }
  }
  if (panelOpen && vw < 800) bottom = Math.min(bottom, vh * 0.46);
  if (bottom < top + 80) bottom = vh - 8;
  if (right < left + 80) right = Math.min(vw - 8, left + 80);
  return { vw, vh, top, bottom, left, right };
}

function sphereFitDistance(fovDeg, visible, radius) {
  const v = (fovDeg * Math.PI) / 180;
  const aspect = visible.vw / visible.vh;
  const halfH = Math.atan(Math.tan(v / 2) * aspect);
  const widthFrac = Math.max(0.25, (visible.right - visible.left) / visible.vw);
  const heightFrac = Math.max(0.25, (visible.bottom - visible.top) / visible.vh);
  const fitV = Math.atan(Math.tan(v / 2) * heightFrac);
  const fitH = Math.atan(Math.tan(halfH) * widthFrac);
  return Math.max(radius / Math.sin(fitV), radius / Math.sin(fitH)) * 1.08;
}

function aimVisible(camera, visible) {
  const goalX = (visible.left + visible.right) / 2;
  const goalY = (visible.top + visible.bottom) / 2;
  let ox = 0;
  let oy = 0;
  camera.aspect = visible.vw / visible.vh;
  for (let i = 0; i < 8; i += 1) {
    camera.setViewOffset(visible.vw, visible.vh, ox, oy, visible.vw, visible.vh);
    const box = projectCanvas(camera, modelCorners());
    const ex = (box.minX + box.maxX) / 2 - goalX;
    const ey = (box.minY + box.maxY) / 2 - goalY;
    ox += ex * 0.85;
    oy += ey * 0.85;
    if (Math.abs(ex) < 1 && Math.abs(ey) < 1) break;
  }
}

function frameCar(dir) {
  if (!sceneBits) return;
  const { camera, controls } = sceneBits;
  const visible = visibleRect();
  sceneBits.free = visible;
  const sphere = carSphere();
  const direction = dir && dir.lengthSq() > 1e-6
    ? dir.clone().normalize()
    : camera.position.clone().sub(sphere.center).normalize();
  if (direction.lengthSq() < 1e-6) direction.set(0.7, 0.35, 0.8).normalize();
  camera.fov = visible.vw < 800 ? 30 : 26;
  let dist = sphereFitDistance(camera.fov, visible, sphere.radius);
  controls.target.copy(sphere.center);
  camera.up.set(0, 1, 0);
  const visW = Math.max(40, visible.right - visible.left);
  const visH = Math.max(40, visible.bottom - visible.top);
  const phoneFit = visible.vw < 800;
  const widthGoal = phoneFit ? visible.vw * 0.88 : visW * 0.88;
  const heightGoal = phoneFit ? visH * 1.15 : visH * 0.9;
  for (let i = 0; i < 8; i += 1) {
    camera.position.copy(sphere.center).add(direction.clone().multiplyScalar(dist));
    camera.lookAt(sphere.center);
    aimVisible(camera, visible);
    const box = projectCanvas(camera, modelCorners());
    const scale = Math.max(box.w / widthGoal, box.h / heightGoal);
    if (!Number.isFinite(scale) || scale <= 0) break;
    dist *= scale;
    if (Math.abs(scale - 1) < 0.02) break;
  }
  camera.position.copy(sphere.center).add(direction.clone().multiplyScalar(dist));
  camera.lookAt(sphere.center);
  aimVisible(camera, visible);
  controls.minDistance = dist * 0.98;
  controls.maxDistance = dist * 2.3;
  window.__fitDistance = dist;
  window.__frame = visible;
}

function syncCarFrame() {
  if (!sceneBits || !holdFrame) {
    if (sceneBits) {
      sceneBits.camera.clearViewOffset();
      sceneBits.camera.aspect = Math.max(1, stage.clientWidth) / Math.max(1, stage.clientHeight);
      sceneBits.camera.updateProjectionMatrix();
    }
    return;
  }
  const { camera, controls } = sceneBits;
  const visible = visibleRect();
  sceneBits.free = visible;
  if (!dragging && !glide) {
    const sphere = carSphere();
    const offset = camera.position.clone().sub(sphere.center);
    const dist = Math.max(controls.minDistance || 1, offset.length());
    if (offset.lengthSq() > 1e-6) {
      controls.target.copy(sphere.center);
      camera.position.copy(sphere.center).add(offset.normalize().multiplyScalar(dist));
      camera.lookAt(sphere.center);
    }
  }
  aimVisible(camera, visible);
}

function paintView() {
  const { renderer, camera, scene } = sceneBits;
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, stage.clientWidth, stage.clientHeight);
  renderer.render(scene, camera);
}

function isoView(phone, open = false) {
  return fitOrbit(phone ? 62 : 36, phone ? 20 : 28, phone, open);
}

function namedView(name, phone, open = false) {
  const view = presetById(name);
  return fitOrbit(view.azimuth, view.elevation, phone, open);
}
const Y_AXIS = new THREE.Vector3(0, 1, 0);

const stage = document.getElementById('stage');
const canvas = document.getElementById('view');
const labels = document.getElementById('labels');
const leaders = document.getElementById('leaders');
const fallback = document.getElementById('fallback');
const fallbackList = document.getElementById('fallback-list');
const crumb = document.getElementById('crumb');
const modeNote = document.getElementById('mode-note');
const openLine = document.getElementById('open-line');
const legend = document.getElementById('legend');
const panel = document.getElementById('panel');
const panelTitle = document.getElementById('panel-title');
const panelDesc = document.getElementById('panel-desc');
const panelCounts = document.getElementById('panel-counts');
const panelRows = document.getElementById('panel-rows');
const panelFoot = document.getElementById('panel-foot');
const backBtn = document.getElementById('panel-back');
const tabPre = document.getElementById('tab-pre');
const tabTel = document.getElementById('tab-tel');
const tabOver = document.getElementById('tab-over');

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let mode = 'pre';
let openId = null;
let returnFocus = null;
let viewName = 'iso';
let autoOn = false;
let savedPose = null;
let glide = null;
let sceneBits = null;
let loopOn = false;
let kick = () => {};
const anchorSlots = {};

openLine.textContent = openItemsLine();
for (const item of LEGEND) {
  const li = document.createElement('li');
  const dot = document.createElement('i');
  dot.className = `dot ${item.key}`;
  li.append(dot, document.createTextNode(` ${item.label}`));
  legend.append(li);
}
for (const line of PANEL_FOOTER) {
  const p = document.createElement('p');
  p.textContent = line;
  panelFoot.append(p);
}

const tags = PARTS.map((part) => makeTag(part));
const pinHost = document.getElementById('pins');
const chipHost = document.getElementById('chips');
const pinMarks = PARTS.map((part, index) => {
  const n = index + 1;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'pin';
  btn.dataset.part = part.id;
  const dot = document.createElement('i');
  dot.className = `dot ${DOT[part.status].key}`;
  btn.append(dot, document.createTextNode(String(n)));
  btn.addEventListener('click', () => openPart(part.id));
  pinHost.append(btn);
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'chip';
  chip.dataset.part = part.id;
  const chipDot = document.createElement('i');
  chipDot.className = `dot ${DOT[part.status].key}`;
  const num = document.createElement('b');
  num.textContent = String(n);
  chip.append(chipDot, num, document.createTextNode(` ${part.tag}`));
  chip.addEventListener('click', () => openPart(part.id));
  chipHost.append(chip);
  return { partId: part.id, n, el: btn };
});
const BAY_IDS = ['coolant', 'brake-fluid', 'oil', 'suspension', 'engine'];
let bayOpen = false;
const bayBtn = document.createElement('button');
bayBtn.type = 'button';
bayBtn.className = 'pin bay';
bayBtn.textContent = '5–9';
const bayMenu = document.createElement('div');
bayMenu.className = 'bay-menu';
bayMenu.hidden = true;
for (const id of BAY_IDS) {
  const part = partById(id);
  const mark = pinMarks.find((item) => item.partId === id);
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'chip';
  row.textContent = `${mark.n} ${part.tag}`;
  row.addEventListener('click', (event) => {
    event.stopPropagation();
    bayOpen = false;
    bayMenu.hidden = true;
    openPart(id);
  });
  bayMenu.append(row);
}
bayBtn.addEventListener('click', (event) => {
  event.stopPropagation();
  bayOpen = !bayOpen;
  bayMenu.hidden = !bayOpen;
});
pinHost.append(bayBtn, bayMenu);

const CATEGORIES = [
  { id: 'engine', label: 'Engine', column: 'left', parts: [
    { part: 'engine', anchor: 'engine', name: 'Engine' },
    { part: 'oil', anchor: 'oil', name: 'Oil' },
    { part: 'coolant', anchor: 'coolant', name: 'Coolant' },
  ] },
  { id: 'front-suspension', label: 'Front Suspension', column: 'left', parts: [
    { part: 'suspension', anchor: 'lf', name: 'LF' },
    { part: 'suspension', anchor: 'rf', name: 'RF' },
  ] },
  { id: 'front-brakes', label: 'Front Brakes', column: 'left', parts: [
    { part: 'lf', anchor: 'lf', name: 'LF brake' },
    { part: 'rf', anchor: 'rf', name: 'RF brake' },
  ] },
  { id: 'fuel', label: 'Fuel', column: 'left', parts: [
    { part: 'fuel', anchor: 'fuel', name: 'Fuel' },
  ] },
  { id: 'drivetrain', label: 'Drivetrain', column: 'right', parts: [
    { part: 'drivetrain', anchor: 'drivetrain', name: 'Drivetrain' },
  ] },
  { id: 'rear-suspension', label: 'Rear Suspension', column: 'right', parts: [
    { part: 'suspension', anchor: 'lr', name: 'LR' },
    { part: 'suspension', anchor: 'rr', name: 'RR' },
  ] },
  { id: 'rear-brakes', label: 'Rear Brakes', column: 'right', parts: [
    { part: 'lr', anchor: 'lr', name: 'LR brake' },
    { part: 'rr', anchor: 'rr', name: 'RR brake' },
  ] },
  { id: 'exhaust', label: 'Exhaust', column: 'right', parts: [
    { part: 'exhaust', anchor: 'exhaust', name: 'Catback exhaust' },
  ] },
];
let openSystem = null;
let lookMode = 'clear';
let selectedId = null;
let hoverId = null;
let blockHoverUntil = 0;
const STATUS_RANK = { failed_inspection: 6, overdue: 5, due: 4, unknown: 3, approaching: 2, not_due: 1 };
function categoryStatus(cat) {
  let best = 'unknown';
  for (const entry of cat.parts) {
    const part = partById(entry.part);
    const status = part ? part.status : 'unknown';
    if ((STATUS_RANK[status] || 0) > (STATUS_RANK[best] || 0)) best = status;
  }
  return best;
}
const calloutMarks = CATEGORIES.map((cat) => {
  const status = categoryStatus(cat);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'float-tag';
  const row = document.createElement('span');
  row.className = 'tag-row';
  const dot = document.createElement('i');
  dot.className = `dot ${DOT[status].key}`;
  const name = document.createElement('b');
  name.textContent = cat.label;
  row.append(dot, name);
  const pills = document.createElement('span');
  pills.className = 'pills';
  const pill = document.createElement('span');
  pill.className = 'pill';
  pill.textContent = status === 'unknown' ? 'No data' : `${cat.parts.length} parts`;
  pills.append(pill);
  const stem = document.createElement('span');
  stem.className = 'stem';
  stem.append(document.createElement('i'));
  btn.append(row, pills, stem);
  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    selectCategory(cat.id);
  });
  btn.addEventListener('pointerenter', (event) => {
    if (!mouseHover(event)) return;
    setHover(cat.id);
  });
  btn.addEventListener('pointerleave', (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (hoverId === cat.id) setHover(null);
  });
  labels.append(btn);
  return {
    ...cat, el: btn, sx: null, sy: null, opacity: 1, want: 1, hidden: false, depth: 0,
  };
});
const systemPinMarks = [];
for (const cat of CATEGORIES) {
  cat.parts.forEach((entry, index) => {
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'pin system';
    pin.hidden = true;
    pin.textContent = String(index + 1);
    pin.addEventListener('click', () => openPart(entry.part));
    pinHost.append(pin);
    systemPinMarks.push({ ...entry, cat: cat.id, el: pin, ax: null, ay: null });
  });
}
document.getElementById('system-back').addEventListener('click', () => leaveSystem());
document.getElementById('look').addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-look]');
  if (!btn) return;
  setLook(btn.dataset.look);
});
const readouts = PARTS.filter((part) => part.corner).map((part) => makeReadout(part));
const leaderLines = new Map();
const leaderRay = new THREE.Raycaster();
for (const item of [...tags, ...readouts]) {
  const halo = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  halo.setAttribute('stroke', '#ffffff');
  halo.setAttribute('stroke-width', '4');
  halo.setAttribute('stroke-linecap', 'round');
  halo.setAttribute('vector-effect', 'non-scaling-stroke');
  halo.setAttribute('opacity', '0');
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  line.setAttribute('stroke', '#111111');
  line.setAttribute('stroke-width', '1.25');
  line.setAttribute('stroke-linecap', 'round');
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  line.setAttribute('opacity', '0');
  const dashHalo = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  dashHalo.setAttribute('stroke', '#ffffff');
  dashHalo.setAttribute('stroke-width', '4');
  dashHalo.setAttribute('stroke-linecap', 'round');
  dashHalo.setAttribute('stroke-dasharray', '5 4');
  dashHalo.setAttribute('vector-effect', 'non-scaling-stroke');
  dashHalo.setAttribute('opacity', '0');
  const dash = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  dash.setAttribute('stroke', '#111111');
  dash.setAttribute('stroke-width', '1.25');
  dash.setAttribute('stroke-linecap', 'round');
  dash.setAttribute('stroke-dasharray', '5 4');
  dash.setAttribute('vector-effect', 'non-scaling-stroke');
  dash.setAttribute('opacity', '0');
  const ring = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  ring.setAttribute('r', '4.5');
  ring.setAttribute('fill', '#ffffff');
  ring.setAttribute('opacity', '0');
  const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  dot.setAttribute('r', '2.4');
  dot.setAttribute('fill', '#111111');
  dot.setAttribute('opacity', '0');
  leaders.append(halo, line, dashHalo, dash, ring, dot);
  leaderLines.set(item, { halo, line, dashHalo, dash, ring, dot });
}

tabPre.addEventListener('click', () => setMode('pre'));
tabTel.addEventListener('click', () => setMode('tel'));
tabOver.addEventListener('click', () => setMode('over'));
backBtn.addEventListener('click', () => closePart());
panel.addEventListener('keydown', onPanelKey);
buildCameraButtons();
document.getElementById('cams').addEventListener('click', onCameraClick);
document.getElementById('about-open').addEventListener('click', () => document.getElementById('about').showModal());
document.getElementById('about-close').addEventListener('click', () => document.getElementById('about').close());
document.body.dataset.mode = 'pre';

if (!glAvailable()) {
  showFallback('WebGL is unavailable, so the car is shown as a list.');
} else {
  startWebGL().catch((error) => {
    console.error(error);
    showFallback('The 3D view did not start, so the car is shown as a list.');
  });
}

function glAvailable() {
  try {
    const probe = document.createElement('canvas');
    return !!(window.WebGLRenderingContext && (probe.getContext('webgl2') || probe.getContext('webgl')));
  } catch {
    return false;
  }
}

function showFallback(message) {
  document.body.classList.add('no-webgl');
  fallback.hidden = false;
  fallback.querySelector('p').textContent = message;
  fallbackList.replaceChildren();
  for (const part of PARTS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fallback-row';
    const dot = document.createElement('i');
    dot.className = `dot ${DOT[part.status].key}`;
    const text = document.createElement('span');
    const name = document.createElement('b');
    name.textContent = part.tag;
    text.append(name);
    if (part.line) {
      const small = document.createElement('small');
      small.textContent = part.line;
      text.append(small);
    }
    btn.append(dot, text);
    btn.addEventListener('click', () => openPart(part.id));
    fallbackList.append(btn);
  }
  window.__ready = true;
}

function makeTag(part) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'tag';
  btn.dataset.part = part.id;
  const dot = document.createElement('i');
  dot.className = `dot ${DOT[part.status].key}`;
  const text = document.createElement('span');
  const name = document.createElement('b');
  name.textContent = part.tag;
  text.append(name);
  if (part.line) {
    const small = document.createElement('small');
    small.textContent = part.line;
    text.append(small);
  }
  btn.append(dot, text);
  btn.addEventListener('click', () => openPart(part.id));
  labels.append(btn);
  return blankItem(btn, part.id, 'pre');
}

function makeReadout(part) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'readout';
  btn.dataset.part = part.id;
  btn.hidden = true;
  btn.setAttribute('aria-label', `${part.corner} sample tire and brake readings`);
  const top = document.createElement('span');
  top.className = 'readout-top';
  const name = document.createElement('b');
  name.textContent = part.corner;
  const chip = document.createElement('span');
  chip.className = 'sample';
  chip.textContent = 'SAMPLE';
  top.append(name, chip);
  const unit = document.createElement('span');
  unit.className = 'unit';
  unit.textContent = 'Tire °F';
  const temps = document.createElement('span');
  temps.className = 'temps';
  const more = document.createElement('span');
  more.className = 'more';
  for (const key of ['inner', 'middle', 'outer']) {
    const span = document.createElement('span');
    span.dataset.field = key;
    temps.append(span);
  }
  for (const key of ['psi', 'brake']) {
    const span = document.createElement('span');
    span.dataset.field = key;
    more.append(span);
  }
  btn.append(top, unit, temps, more);
  btn.addEventListener('click', () => openPart(part.id));
  labels.append(btn);
  return blankItem(btn, part.id, 'tel');
}

function blankItem(el, partId, kind) {
  return { el, partId, kind, x: 0, y: 0, w: 44, h: 44, ax: 0, ay: 0, show: false };
}

const checkState = exampleChecks();

function healthMap() {
  const map = {};
  for (const group of CHECKLIST) map[group.id] = groupStatus(group, checkState);
  return map;
}

function paintInspection() {
  if (!sceneBits || (mode !== 'pre' && mode !== 'tel')) return;
  applyHealth(THREE, sceneBits.model.group, healthMap());
}

function viewDirection(id) {
  const view = presetById(id || 'iso');
  const phone = stage.clientWidth < 800;
  if (view.id === 'iso' && phone) return directionFrom(62, 20);
  return directionFrom(view.azimuth, view.elevation);
}

function fittedPose(azimuth, elevation) {
  const { camera, controls } = sceneBits;
  const savedPos = camera.position.clone();
  const savedTarget = controls.target.clone();
  frameCar(directionFrom(azimuth, elevation));
  const pose = livePose();
  camera.position.copy(savedPos);
  controls.target.copy(savedTarget);
  camera.lookAt(controls.target);
  return pose;
}

function refitStage() {
  if (!sceneBits) return;
  const { renderer } = sceneBits;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(Math.max(1, stage.clientWidth), Math.max(1, stage.clientHeight), false);
  renderer.setViewport(0, 0, stage.clientWidth, stage.clientHeight);
  if (!glide) frameCar(viewDirection(viewName || 'iso'));
  if (mode === 'pre' || mode === 'tel') paintInspection();
  sceneBits.controls.enabled = false;
  kick();
}

function refitAfterLayout() {
  requestAnimationFrame(() => requestAnimationFrame(refitStage));
}

function lockInspection() {
  if (!sceneBits || (mode !== 'pre' && mode !== 'tel')) return;
  viewName = 'iso';
  glide = null;
  refitStage();
}

function renderTelemetry() {
  const host = document.getElementById('telemetry-rows');
  if (!host) return;
  host.replaceChildren();
  const corners = [['lf', 'LF'], ['rf', 'RF'], ['lr', 'LR'], ['rr', 'RR']];
  for (const [id, label] of corners) {
    const sample = TELEMETRY_SAMPLE[id];
    const section = document.createElement('section');
    section.className = 'check-group';
    const title = document.createElement('h3');
    title.textContent = label;
    const spec = document.createElement('p');
    spec.className = 'spec';
    spec.textContent = 'Threshold: Not set';
    const line = document.createElement('p');
    line.textContent = `In ${sample.inner} °F · Mid ${sample.middle} °F · Out ${sample.outer} °F`;
    const more = document.createElement('p');
    more.textContent = `${sample.psi.toFixed(1)} psi · Brake ${sample.brake} °F`;
    section.append(title, spec, line, more);
    host.append(section);
  }
}
renderTelemetry();

function renderChecklist() {
  const host = document.getElementById('check-groups');
  if (!host) return;
  host.replaceChildren();
  for (const group of CHECKLIST) {
    const section = document.createElement('section');
    section.className = 'check-group';
    const title = document.createElement('h3');
    title.textContent = group.label;
    const spec = document.createElement('p');
    spec.className = 'spec';
    spec.textContent = group.spec;
    section.append(title, spec);
    for (const item of group.items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'check-row';
      const dot = document.createElement('i');
      const name = document.createElement('span');
      name.textContent = item.label;
      const state = document.createElement('b');
      const paint = () => {
        const health = HEALTH[checkState[item.id] || 'nodata'];
        dot.className = `dot ${health.key}`;
        state.textContent = health.label;
      };
      paint();
      btn.append(dot, name, state);
      btn.addEventListener('click', () => {
        const key = checkState[item.id] || 'nodata';
        const index = HEALTH_CYCLE.indexOf(key);
        checkState[item.id] = HEALTH_CYCLE[(index + 1) % HEALTH_CYCLE.length];
        paint();
        paintInspection();
        kick();
      });
      section.append(btn);
    }
    host.append(section);
  }
}
renderChecklist();

const OVERVIEW_SYSTEMS = [
  ...['engine', 'drivetrain', 'front-suspension', 'rear-suspension', 'front-brakes', 'rear-brakes', 'fuel', 'exhaust'].map((id) => {
    const cat = CATEGORIES.find((item) => item.id === id);
    return { id, label: cat.label, parts: cat.parts.map((item) => item.name), spec: 'No spec entered' };
  }),
  {
    id: 'wheels',
    label: 'Wheels/Tires',
    parts: ['LF wheel', 'RF wheel', 'LR wheel', 'RR wheel'],
    spec: TORQUE_SOURCE,
  },
];

function paintOverview() {
  if (!sceneBits || mode !== 'over') return;
  applyOverview(THREE, sceneBits.model.group, selectedId);
}

function paintOverviewList() {
  const host = document.getElementById('overview-list');
  const detail = document.getElementById('overview-detail');
  if (!host || !detail) return;
  if (!host.childElementCount) {
    for (const system of OVERVIEW_SYSTEMS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'system-row';
      btn.dataset.system = system.id;
      const name = document.createElement('b');
      name.textContent = system.label;
      const count = document.createElement('small');
      count.textContent = `${system.parts.length} ${system.parts.length === 1 ? 'part' : 'parts'}`;
      btn.append(name, count);
      btn.addEventListener('click', () => toggleOverview(system.id));
      host.append(btn);
    }
  }
  for (const btn of host.querySelectorAll('.system-row')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.system === selectedId));
  }
  const system = OVERVIEW_SYSTEMS.find((item) => item.id === selectedId);
  detail.hidden = !system;
  detail.replaceChildren();
  if (!system) return;
  const title = document.createElement('h3');
  title.textContent = system.label;
  const count = document.createElement('p');
  count.textContent = `${system.parts.length} ${system.parts.length === 1 ? 'part' : 'parts'}`;
  const spec = document.createElement('p');
  spec.className = 'spec';
  spec.textContent = system.id === 'wheels' ? `Lug nut torque. ${system.spec}` : system.spec;
  const names = document.createElement('p');
  names.textContent = system.parts.join(', ');
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'check-row';
  clear.textContent = 'Clear';
  clear.addEventListener('click', () => toggleOverview(null));
  detail.append(title, count, spec, names, clear);
}

function toggleOverview(id) {
  selectedId = id && selectedId === id ? null : id;
  hoverId = null;
  paintOverview();
  paintOverviewList();
  kick();
}
paintOverviewList();

function setMode(next) {
  if (mode === next) return;
  mode = next;
  document.body.dataset.mode = next;
  tabPre.setAttribute('aria-selected', String(next === 'pre'));
  tabTel.setAttribute('aria-selected', String(next === 'tel'));
  tabOver.setAttribute('aria-selected', String(next === 'over'));
  modeNote.textContent = 'EXAMPLE DATA · SAMPLE BUILD';
  if (openId) closePart();
  selectedId = null;
  hoverId = null;
  openSystem = null;
  viewName = 'iso';
  glide = null;
  paintOverviewList();
  refitAfterLayout();
  if (next === 'over') paintOverview();
  else paintInspection();
}

function buildCameraButtons() {
  const cams = document.getElementById('cams');
  cams.replaceChildren();
  for (const view of cameraPresets.views) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.view = view.id;
    btn.textContent = view.label;
    btn.setAttribute('aria-pressed', String(view.id === 'iso'));
    cams.append(btn);
  }
}

function onCameraClick(event) {
  const btn = event.target.closest('button');
  if (!btn || openId || !sceneBits) return;
  viewName = btn.dataset.view;
  autoOn = false;
  const view = presetById(viewName);
  const phone = stage.clientWidth < 800 && view.id === 'iso';
  glideTo(fittedPose(phone ? 62 : view.azimuth, phone ? 20 : view.elevation));
  paintCams();
  kick();
}

function paintCams() {
  for (const btn of document.querySelectorAll('#cams button')) {
    const on = btn.dataset.view === 'auto' ? autoOn : btn.dataset.view === viewName && !autoOn;
    btn.setAttribute('aria-pressed', String(on));
  }
}

function openPart(id) {
  const part = partById(id);
  if (!part) return;
  if (!sceneBits) {
    showPanel(part);
    document.body.classList.add('is-open');
    return;
  }
  if (!openId) savedPose = livePose();
  openId = id;
  showPanel(part);
  document.body.classList.add('is-open');
  sceneBits.model.setFocus(id);
  glideTo(frameOpen(savedPose));
}

function closePart() {
  const wasOpen = openId || panel.getAttribute('aria-hidden') === 'false';
  if (!wasOpen) return;
  const backTo = returnFocus;
  openId = null;
  hidePanel();
  document.body.classList.remove('is-open');
  if (sceneBits) sceneBits.model.setFocus(null);
  if (sceneBits && savedPose) {
    const pose = savedPose;
    viewName = pose.viewName || 'iso';
    autoOn = !!pose.auto;
    savedPose = null;
    glideTo(pose);
    paintCams();
  }
  if (backTo && typeof backTo.focus === 'function') backTo.focus();
}

function buildCaption(partId) {
  const parts = sceneBits && sceneBits.model && sceneBits.model.build && sceneBits.model.build.parts;
  if (!parts) return '';
  const ids = partId === 'suspension' ? ['suspension'] : ['lf', 'rf', 'lr', 'rr'].includes(partId) ? ['brakes', 'pads'] : [];
  return ids.map((id) => {
    const hit = parts.find((item) => item.id === id);
    return hit && hit.label ? hit.label : '';
  }).filter(Boolean).join(' · ');
}

function showPanel(part) {
  returnFocus = document.activeElement;
  panelTitle.textContent = part.title;
  panelDesc.textContent = part.description;
  panelCounts.textContent = `Checks ${part.counts.checks} · No data ${part.counts.noData} · Defects ${part.counts.defects}`;
  crumb.textContent = `Car › ${part.crumb}`;
  panelRows.replaceChildren();
  const buildLine = buildCaption(part.id);
  if (buildLine) {
    const note = document.createElement('p');
    note.textContent = buildLine;
    panelRows.append(note);
  }
  for (const group of part.groups) {
    if (group.label) {
      const heading = document.createElement('h3');
      heading.textContent = group.label;
      panelRows.append(heading);
    }
    for (const item of group.rows) panelRows.append(renderRow(item));
  }
  if (part.groups.every((group) => group.rows.length === 0)) {
    const note = document.createElement('p');
    note.textContent = 'No checklist items are defined yet.';
    panelRows.append(note);
  }
  panel.classList.add('open');
  panel.setAttribute('aria-hidden', 'false');
  stage.inert = true;
  backBtn.focus();
}

function hidePanel() {
  panel.classList.remove('open');
  panel.setAttribute('aria-hidden', 'true');
  stage.inert = false;
  crumb.textContent = 'Car';
}

function renderRow(item) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'row';
  const dot = document.createElement('i');
  dot.className = `dot ${DOT[item.status].key}`;
  const text = document.createElement('span');
  const title = document.createElement('b');
  title.textContent = item.title;
  const sub = document.createElement('small');
  sub.textContent = item.sub;
  text.append(title, sub);
  if (item.note) {
    const note = document.createElement('small');
    note.className = 'note';
    note.textContent = item.note;
    text.append(note);
  }
  btn.append(dot, text);
  if (!item.extra) return btn;
  const chev = document.createElement('span');
  chev.className = 'chev';
  chev.setAttribute('aria-hidden', 'true');
  chev.textContent = '›';
  const more = document.createElement('span');
  more.className = 'extra';
  more.hidden = true;
  more.textContent = item.extra;
  btn.append(chev, more);
  btn.setAttribute('aria-expanded', 'false');
  btn.addEventListener('click', () => {
    const open = btn.getAttribute('aria-expanded') === 'true';
    btn.setAttribute('aria-expanded', String(!open));
    more.hidden = open;
  });
  return btn;
}

function onPanelKey(event) {
  if (event.key === 'Escape') {
    event.preventDefault();
    closePart();
    return;
  }
  if (event.key !== 'Tab' || panel.getAttribute('aria-hidden') === 'true') return;
  const items = [...panel.querySelectorAll('button')];
  if (items.length === 0) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

async function startWebGL() {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: true,
  });
  renderer.setClearColor(0xffffff, 1);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  renderer.shadowMap.enabled = false;

  const scene = new THREE.Scene();
  scene.background = null;
  renderer.setClearColor(0xffffff, 1);
  const camera = new THREE.PerspectiveCamera(30, 1, 0.02, 200);
  const controls = new OrbitControls(camera, canvas);
  controls.enabled = false;
  controls.enableDamping = false;
  controls.enablePan = false;
  controls.enableRotate = false;
  controls.enableZoom = false;
  controls.autoRotate = false;
  controls.minPolarAngle = 0.02;
  controls.maxPolarAngle = Math.PI - 0.08;
  canvas.style.touchAction = 'pan-y';

  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 1.05;
  pmrem.dispose();
  scene.add(new THREE.HemisphereLight(0xfff8f2, 0x6e6e68, 0.85));
  const key = new THREE.DirectionalLight(0xfff1e4, 2.05);
  key.position.set(5.5, 9, 3.5);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xd5dbe6, 0.22);
  fill.position.set(-6, 3, -3);
  scene.add(fill);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(80, 80),
    new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false, depthWrite: false }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.raycast = () => {};
  scene.add(floor);

  const rig = new THREE.Group();
  const yaw = new THREE.Group();
  const anchorDoc = await (await fetch('anchors.json')).json();
  const editAnchors = new URLSearchParams(location.search).get('anchors') === 'edit';
  const model = await loadRaceCar(THREE, anchorDoc, editAnchors);
  const modelNote = document.getElementById('model-note');
  if (model.procedural) {
    modelNote.hidden = false;
    modelNote.textContent = 'Model file did not load. Showing the built-in car.';
  } else if (model.placeholder) {
    modelNote.hidden = false;
    modelNote.textContent = 'PLACEHOLDER MODEL';
  }
  yaw.add(model.group);
  const shadow = createContactShadow(THREE);
  yaw.add(shadow);
  rig.add(yaw);
  scene.add(rig);
  const bounds = new THREE.Box3().setFromObject(model.group);
  const span = bounds.getSize(new THREE.Vector3());
  const reach = 0.5 * Math.hypot(span.x, span.y, span.z);
  controls.minDistance = Math.max(0.6, reach * 0.45);
  controls.maxDistance = reach * 10;

  sceneBits = { camera, controls, rig, yaw, model, renderer, scene, corners: model.corners, editAnchors, floor, shadow };
  window.__triangles = model.triangles;
  const cage = model.group.getObjectByName('roll-cage');
  window.__cageTris = cage && cage.userData.triangles ? cage.userData.triangles : 0;
  window.__cagePass = () => {
    if (!cage) return { ok: false, reason: 'missing' };
    const target = model.group.getObjectByName('part-engine') || model.group.getObjectByName('part-drivetrain');
    if (!target) return { ok: false, reason: 'no-part' };
    const cageBox = new THREE.Box3().setFromObject(cage);
    const partBox = new THREE.Box3().setFromObject(target);
    const cageCenter = cageBox.getCenter(new THREE.Vector3());
    const partCenter = partBox.getCenter(new THREE.Vector3());
    const toward = partCenter.clone().sub(cageCenter);
    if (toward.lengthSq() < 1e-4) return { ok: false, reason: 'overlap' };
    toward.normalize();
    const origin = cageCenter.clone().addScaledVector(toward, -0.25);
    const raycaster = new THREE.Raycaster(origin, toward, 0, 6);
    const hits = raycaster.intersectObject(model.group, true);
    const cageHit = hits.some((hit) => hit.object.userData && hit.object.userData.cage);
    const partHit = hits.find((hit) => hit.object.userData && (hit.object.userData.part === 'engine' || hit.object.userData.category === 'engine' || hit.object.userData.part === 'drivetrain'));
    let screen = null;
    const tube = cage.children.find((child) => child.isMesh);
    if (tube) {
      const point = new THREE.Vector3();
      new THREE.Box3().setFromObject(tube).getCenter(point);
      point.project(camera);
      const screenRay = new THREE.Raycaster();
      screenRay.setFromCamera(point, camera);
      const screenHits = screenRay.intersectObject(model.group, true);
      const screenCage = screenHits.some((hit) => hit.object.userData && hit.object.userData.cage);
      let selected = null;
      for (const hit of screenHits) {
        let obj = hit.object;
        while (obj) {
          if (obj.userData && obj.userData.category) {
            selected = obj.userData.category;
            break;
          }
          obj = obj.parent;
        }
        if (selected) break;
      }
      screen = { cageHit: screenCage, selected };
    }
    return {
      ok: !cageHit && Boolean(partHit) && (!screen || !screen.cageHit),
      cageHit,
      part: partHit ? (partHit.object.userData.part || partHit.object.userData.category) : null,
      first: hits[0] ? (hits[0].object.name || hits[0].object.userData.part || 'mesh') : null,
      screen,
    };
  };
  window.__renderer = renderer;
  window.__setLook = setLook;
  window.__renderOnce = () => {
    renderer.info.reset();
    const t0 = performance.now();
    paintView();
    return {
      ms: performance.now() - t0,
      calls: renderer.info.render.calls,
      triangles: renderer.info.render.triangles,
    };
  };
  const phoneOpen = stage.clientWidth < 800;
  frameCar(directionFrom(phoneOpen ? 62 : 36, phoneOpen ? 20 : 28));
  controls.update();
  paintCams();

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let down = null;
  let hoverPoint = null;
  function categoryAt(clientX, clientY) {
    const box = canvas.getBoundingClientRect();
    pointer.x = ((clientX - box.left) / box.width) * 2 - 1;
    pointer.y = -((clientY - box.top) / box.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObject(model.group, true);
    for (const hit of hits) {
      let obj = hit.object;
      while (obj) {
        if (obj.userData && obj.userData.category) return obj.userData.category;
        obj = obj.parent;
      }
    }
    return null;
  }
  canvas.addEventListener('pointerdown', (event) => {
    down = { x: event.clientX, y: event.clientY };
  });
  canvas.addEventListener('pointerup', (event) => {
    if (event.pointerType !== 'mouse') blockHoverUntil = performance.now() + 700;
    if (!down) return;
    const dx = event.clientX - down.x;
    const dy = event.clientY - down.y;
    down = null;
    if (dx * dx + dy * dy > 64) return;
    if (mode === 'pre' || mode === 'tel' || mode === 'over') return;
    const category = categoryAt(event.clientX, event.clientY);
    if (sceneBits.editAnchors) return;
    if (category) selectCategory(category);
    else clearSelection();
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!mouseHover(event)) return;
    hoverPoint = { x: event.clientX, y: event.clientY };
  });
  canvas.addEventListener('pointerleave', (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    hoverPoint = null;
    setHover(null);
  });
  controls.addEventListener('start', () => {
    dragging = true;
    glide = null;
    viewName = 'custom';
    autoOn = false;
    paintCams();
    kick();
  });
  controls.addEventListener('end', () => {
    dragging = false;
  });
  controls.addEventListener('change', () => {
    syncCarFrame();
    kick();
  });

  const world = new THREE.Vector3();
  const ndc = new THREE.Vector3();
  const forward = new THREE.Vector3();
  let frames = 0;
  let sampleT = 0;

  function resize() {
    refitStage();
  }
  resize();
  paintInspection();
  new ResizeObserver(resize).observe(stage);
  window.addEventListener('orientationchange', () => refitAfterLayout());
  if (window.visualViewport) window.visualViewport.addEventListener('resize', () => refitAfterLayout());

  function frame() {
    if (window.__pause) {
      loopOn = false;
      return;
    }
    const dt = 0.016;
    sampleT += dt;
    const gliding = stepGlide();
    if (!gliding) syncCarFrame();
    else sceneBits.free = safeFrame(stage.clientWidth < 800, Boolean(openId));
    controls.autoRotate = false;
    controls.enabled = false;
    const moved = gliding ? false : controls.update();
    const under = camera.position.y < 0.02;
    floor.visible = !under;
    shadow.material.opacity = under ? 0 : 1;
    const busy = moved || gliding || autoOn || mode === 'tel' || frames < 4 || (window.__pump || 0) > 0;
    if (window.__pump > 0) window.__pump -= 1;
    if (busy && !reduceMotion) {
      for (const wheel of model.wheels) wheel.rotation.z += dt * 0.08;
    }
    if (hoverPoint && mode !== 'pre' && mode !== 'tel' && mode !== 'over' && performance.now() >= blockHoverUntil) {
      setHover(categoryAt(hoverPoint.x, hoverPoint.y));
      hoverPoint = null;
    }
    paintView();
    {
      const box = projectCanvas(camera, modelCorners());
      const visible = sceneBits.free || visibleRect();
      window.__carWidth = box.w / Math.max(1, stage.clientWidth);
      window.__center = {
        carX: (box.minX + box.maxX) / 2,
        carY: (box.minY + box.maxY) / 2,
        viewX: stage.clientWidth / 2,
        viewY: stage.clientHeight / 2,
        visibleX: (visible.left + visible.right) / 2,
        visibleY: (visible.top + visible.bottom) / 2,
        width: box.w,
        height: box.h,
      };
    }
    if (!openId) layoutLabels(camera, model.anchors, world, ndc, forward);
    else clearLeaders();
    const layoutMoving = calloutMarks.some((item) => (
      item.targetY != null && item.slotY != null
      && (Math.abs(item.slotY - item.targetY) > 1.5 || Math.abs((item.slotX || 0) - (item.targetX || 0)) > 1.5)
    ));
    if (mode === 'tel') paintSamples(sampleT);
    frames += 1;
    if (frames === 1) canvas.classList.add('is-shown');
    if (frames === 3) window.__ready = true;
    window.__eyeY = camera.position.y;
    placeModelNote();
    if (busy || layoutMoving) requestAnimationFrame(frame);
    else loopOn = false;
  }
  kick = () => {
    if (loopOn) return;
    loopOn = true;
    requestAnimationFrame(frame);
  };
  window.__tick = (count = 1) => {
    for (let i = 0; i < count; i += 1) frame();
  };
  kick();
  window.__open = openPart;
  window.__close = closePart;
  window.__pose = (azimuth, elevation, distance) => {
    const pose = orbitPose(distance || 7.2, azimuth, elevation, [0, 0.55, 0]);
    applyPose(viewPose(pose));
    kick();
  };
  window.__orbit = (azimuth, elevation) => {
    glide = null;
    viewName = 'custom';
    holdFrame = true;
    frameCar(directionFrom(azimuth, elevation == null ? 20 : elevation));
    kick();
  };
  window.__holdFrame = (on) => {
    holdFrame = on !== false;
    if (sceneBits) sceneBits.frameKey = '';
    kick();
  };
  window.__anchors = () => {
    const world = new THREE.Vector3();
    const out = {};
    const nodes = { ...(model.callouts || {}), ...(model.anchors || {}) };
    for (const [id, node] of Object.entries(nodes)) {
      if (!node || !node.getWorldPosition) continue;
      node.getWorldPosition(world);
      out[id] = [Number(world.x.toFixed(3)), Number(world.y.toFixed(3)), Number(world.z.toFixed(3))];
    }
    const sphere = carSphere();
    out.sphere = [Number(sphere.center.x.toFixed(3)), Number(sphere.center.y.toFixed(3)), Number(sphere.center.z.toFixed(3)), Number(sphere.radius.toFixed(3))];
    return out;
  };
  window.__look = (px, py, pz, tx, ty, tz) => {
    glide = null;
    viewName = 'custom';
    holdFrame = false;
    camera.clearViewOffset();
    camera.position.set(px, py, pz);
    controls.target.set(tx, ty, tz);
    camera.lookAt(controls.target);
    const wanted = camera.position.distanceTo(controls.target);
    controls.minDistance = Math.max(0.2, wanted * 0.5);
    controls.maxDistance = Math.max(controls.maxDistance, wanted * 2);
    controls.update();
    kick();
  };
}


function phoneLayout() {
  return window.matchMedia('(max-width: 800px)').matches;
}

function viewPose(view) {
  return {
    cam: new THREE.Vector3(...view.position),
    target: new THREE.Vector3(...view.target),
    rig: new THREE.Vector3(),
    yaw: 0,
    auto: false,
    viewName,
  };
}

function livePose() {
  const { camera, controls, rig, yaw } = sceneBits;
  return {
    cam: camera.position.clone(),
    target: controls.target.clone(),
    rig: rig.position.clone(),
    yaw: yaw.rotation.y,
    auto: autoOn,
    viewName,
  };
}

function clonePose(pose) {
  return {
    cam: pose.cam.clone(),
    target: pose.target.clone(),
    rig: pose.rig.clone(),
    yaw: pose.yaw,
    auto: pose.auto,
    viewName: pose.viewName,
  };
}

function applyPose(pose) {
  const { camera, controls, rig, yaw } = sceneBits;
  camera.position.copy(pose.cam);
  controls.target.copy(pose.target);
  rig.position.copy(pose.rig);
  yaw.rotation.y = pose.yaw;
  camera.lookAt(controls.target);
}

function glideTo(pose) {
  if (!sceneBits) return;
  const from = glide ? clonePose(glide.to) : livePose();
  glide = {
    from,
    to: clonePose(pose),
    start: performance.now(),
    ms: reduceMotion ? 1 : GLIDE_MS,
  };
  kick();
}

function stepGlide() {
  if (!glide || !sceneBits) return false;
  const { camera, controls, rig, yaw } = sceneBits;
  const t = Math.min(1, (performance.now() - glide.start) / glide.ms);
  const eased = easeInOutCubic(t);
  camera.position.lerpVectors(glide.from.cam, glide.to.cam, eased);
  controls.target.lerpVectors(glide.from.target, glide.to.target, eased);
  rig.position.lerpVectors(glide.from.rig, glide.to.rig, eased);
  yaw.rotation.y = glide.from.yaw + (glide.to.yaw - glide.from.yaw) * eased;
  camera.lookAt(controls.target);
  if (t < 1) return true;
  applyPose(glide.to);
  glide = null;
  controls.update();
  return false;
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
}

function frameOpen(base) {
  const phone = phoneLayout();
  const fitted = isoView(phone, true);
  return {
    cam: new THREE.Vector3(...fitted.position),
    target: new THREE.Vector3(...fitted.target),
    rig: new THREE.Vector3(),
    yaw: base.yaw,
    auto: false,
    viewName: 'custom',
  };
}

const PHONE_PRE = {
  fluids: { x: 0.2, y: 0.14 },
  lf: { x: 0.16, y: 0.3 },
  lr: { x: 0.15, y: 0.46 },
  suspension: { x: 0.22, y: 0.6 },
  rf: { x: 0.84, y: 0.26 },
  engine: { x: 0.86, y: 0.42 },
  rr: { x: 0.84, y: 0.56 },
};
const PHONE_TEL = {
  lf: { x: 0.24, y: 0.16 },
  rf: { x: 0.76, y: 0.16 },
  lr: { x: 0.24, y: 0.52 },
  rr: { x: 0.76, y: 0.52 },
};
const LEFT_PARTS = new Set(['lf', 'lr', 'suspension', 'fluids']);

function pinLayout(rect) {
  return rect.width < 600 && mode === 'pre';
}

const PIN_FACE = {
  lf: new THREE.Vector3(0, 0, -1),
  rf: new THREE.Vector3(0, 0, 1),
  lr: new THREE.Vector3(0, 0, -1),
  rr: new THREE.Vector3(0, 0, 1),
  engine: new THREE.Vector3(0, 1, 0),
  coolant: new THREE.Vector3(0, 1, 0),
  'brake-fluid': new THREE.Vector3(0, 1, 0),
  oil: new THREE.Vector3(0, 1, 0),
  kill: new THREE.Vector3(0, 0, -1),
  fire: new THREE.Vector3(0, 0, -1),
  'tow-front': new THREE.Vector3(1, 0, 0),
  'tow-rear': new THREE.Vector3(-1, 0, 0),
};

function pinFacesAway(partId, anchorWorld, camera) {
  const face = PIN_FACE[partId];
  if (!face || !sceneBits) return false;
  const faceWorld = face.clone().transformDirection(sceneBits.model.group.matrixWorld);
  return camera.position.clone().sub(anchorWorld).dot(faceWorld) < -0.05;
}

function pinBlocked(camera, anchorWorld, partId, dist) {
  const direction = anchorWorld.clone().sub(camera.position);
  if (direction.lengthSq() < 1e-6) return true;
  leaderRay.set(camera.position, direction.normalize());
  leaderRay.far = Math.max(0.05, dist - 0.06);
  const hits = leaderRay.intersectObject(sceneBits.model.group, true);
  return hits.some((hit) => hit.object.userData?.inner && hit.object.userData.part !== partId);
}

function layoutPins(camera, anchors, world, ndc, forward, rect) {
  for (const item of tags) item.el.hidden = true;
  for (const item of readouts) item.el.hidden = true;
  const baySpots = [];
  for (const pin of pinMarks) {
    const anchor = anchors[pin.partId];
    const bay = BAY_IDS.includes(pin.partId);
    if (!anchor) {
      pin.el.hidden = true;
      continue;
    }
    anchor.getWorldPosition(world);
    const anchorWorld = world.clone();
    const behind = anchorWorld.clone().sub(camera.position).dot(forward) <= 0.05;
    ndc.copy(anchorWorld).project(camera);
    const dist = anchorWorld.distanceTo(camera.position);
    const show = !behind && ndc.z < 1 && ndc.z > -1 && !pinFacesAway(pin.partId, anchorWorld, camera) && !pinBlocked(camera, anchorWorld, pin.partId, dist);
    if (bay) {
      pin.el.hidden = true;
      if (show) {
        const spot = ndcToStage(ndc);
        baySpots.push(spot);
      }
      continue;
    }
    pin.el.hidden = !show;
    if (!show) continue;
    const pinAt = ndcToStage(ndc);
    pin.el.style.left = `${pinAt.x}px`;
    pin.el.style.top = `${pinAt.y}px`;
  }
  bayBtn.hidden = baySpots.length === 0;
  bayMenu.hidden = bayBtn.hidden || !bayOpen;
  if (baySpots.length) {
    const x = baySpots.reduce((sum, spot) => sum + spot.x, 0) / baySpots.length;
    const y = baySpots.reduce((sum, spot) => sum + spot.y, 0) / baySpots.length;
    bayBtn.style.left = `${x}px`;
    bayBtn.style.top = `${y}px`;
    bayMenu.style.left = `${x}px`;
    bayMenu.style.top = `${y}px`;
  }
}

function anchorNode(id) {
  const model = sceneBits && sceneBits.model;
  if (!model) return null;
  return (model.anchors && model.anchors[id]) || (model.callouts && model.callouts[id]) || null;
}

function syncSystemHead() {
  let head = document.getElementById('system-head');
  if (!head) {
    head = document.createElement('div');
    head.id = 'system-head';
    head.className = 'system-head';
    chipHost.before(head);
  }
  const cat = CATEGORIES.find((item) => item.id === openSystem);
  head.hidden = !cat;
  head.replaceChildren();
  if (!cat) return;
  const name = document.createElement('b');
  name.textContent = cat.label;
  const pill = document.createElement('span');
  pill.className = 'pill';
  const count = cat.parts.length;
  pill.textContent = `${count} ${count === 1 ? 'part' : 'parts'}`;
  head.append(name, pill);
}

function enterSystem(id) {
  openSystem = id;
  const cat = CATEGORIES.find((item) => item.id === id);
  crumb.textContent = cat ? cat.label : 'Car';
  document.getElementById('system-back').hidden = false;
  syncSystemHead();
  bayOpen = false;
  kick();
}

function leaveSystem() {
  openSystem = null;
  crumb.textContent = 'Car';
  document.getElementById('system-back').hidden = true;
  syncSystemHead();
  kick();
}

function lockFit(view) {
  if (!view || !view.fitDistance || !sceneBits) return;
  sceneBits.controls.minDistance = view.fitDistance * 0.98;
  sceneBits.controls.maxDistance = view.fitDistance * 2.4;
  window.__fitDistance = view.fitDistance;
}

function mouseHover(event) {
  if (performance.now() < blockHoverUntil) return false;
  if (event && event.pointerType && event.pointerType !== 'mouse') return false;
  return window.matchMedia('(hover: hover) and (pointer: fine)').matches || (event && event.pointerType === 'mouse');
}

function refreshFocus() {
  if (mode === 'over') {
    paintOverview();
    return;
  }
  if (mode === 'pre' || mode === 'tel') {
    paintInspection();
    return;
  }
  if (sceneBits) applyLook(THREE, sceneBits.model.group, lookMode, { selected: selectedId, hovered: hoverId });
  for (const item of calloutMarks) {
    item.el.classList.toggle('is-selected', item.id === selectedId);
    item.el.classList.toggle('is-hover', item.id === hoverId && item.id !== selectedId);
  }
}

function selectCategory(id) {
  if (selectedId === id) {
    selectedId = null;
    hoverId = null;
    if (openSystem) leaveSystem();
    refreshFocus();
    return;
  }
  selectedId = id;
  hoverId = null;
  enterSystem(id);
  refreshFocus();
}

function clearSelection() {
  if (!selectedId && !openSystem && !hoverId) return;
  selectedId = null;
  hoverId = null;
  if (openSystem) leaveSystem();
  refreshFocus();
}

function setHover(id) {
  const next = id && id !== selectedId ? id : null;
  if (next === hoverId) return;
  hoverId = next;
  refreshFocus();
}

function setLook(modeName) {
  lookMode = modeName === 'highlight' ? 'highlight' : 'clear';
  for (const node of document.querySelectorAll('#look button')) {
    node.setAttribute('aria-pressed', String(node.dataset.look === lookMode));
  }
  refreshFocus();
  kick();
}

function nearerAnchor(a, b, camera) {
  const left = anchorNode(a);
  const right = anchorNode(b);
  if (!left) return right;
  if (!right) return left;
  const la = new THREE.Vector3();
  const lb = new THREE.Vector3();
  left.getWorldPosition(la);
  right.getWorldPosition(lb);
  return la.distanceToSquared(camera.position) <= lb.distanceToSquared(camera.position) ? left : right;
}

const CALLOUT_LIFT = {
  engine: 0.2,
  'front-suspension': 0.36,
  'rear-suspension': 0.36,
  'front-brakes': 0.05,
  'rear-brakes': 0.05,
  fuel: 0.16,
  exhaust: 0.12,
  drivetrain: 0.22,
};
function calloutNode(item, camera) {
  if (item.id === 'front-brakes') return nearerAnchor('lf', 'rf', camera);
  if (item.id === 'rear-brakes') return nearerAnchor('lr', 'rr', camera);
  return anchorNode(item.id);
}

function tagBox(x, y, w, h, place) {
  const lift = place.lift || 0;
  const dx = place.dx || 0;
  const cx = x + dx;
  const gap = 12 + Math.abs(lift);
  if (lift < 0) {
    const top = y + gap;
    return { left: cx - w / 2, right: cx + w / 2, top, bottom: top + h };
  }
  const bottom = y - gap;
  return { left: cx - w / 2, right: cx + w / 2, top: bottom - h, bottom };
}

function applyTagPlace(item, x, y, place) {
  const lift = place.lift || 0;
  const dx = place.dx || 0;
  const gap = 12 + Math.abs(lift);
  const px = Math.round(x + dx);
  const py = Math.round(lift < 0 ? y + gap : y - gap);
  const shiftY = lift < 0 ? '0%' : '-100%';
  item.el.style.transform = `translate3d(${px}px, ${py}px, 0) translate(-50%, ${shiftY})`;
  const reach = Math.hypot(dx, gap);
  const angle = Math.atan2(dx, gap) * (180 / Math.PI);
  const stemEl = item.el.querySelector('.stem');
  if (stemEl) {
    stemEl.style.top = lift < 0 ? '0' : '100%';
    stemEl.style.height = `${reach}px`;
    stemEl.style.transformOrigin = lift < 0 ? 'bottom center' : 'top center';
    const spin = lift < 0 ? -angle : angle;
    const liftStem = lift < 0 ? ' translateY(-100%)' : '';
    stemEl.style.transform = `translateX(-50%)${liftStem} rotate(${spin.toFixed(2)}deg)`;
  }
  return tagBox(x, y, item.w, item.h, place);
}

function rectsOverlap(a, b, pad) {
  return a.left - pad < b.right + pad && a.right + pad > b.left - pad && a.top - pad < b.bottom + pad && a.bottom + pad > b.top - pad;
}

function tagOnStage(box, stageW, stageH) {
  return box.left >= 4 && box.top >= 4 && box.right <= stageW - 4 && box.bottom <= stageH - 4;
}

function farOfCenter(camera, point) {
  const center = carSphere().center;
  const toCam = camera.position.clone().sub(center);
  const toAnchor = point.clone().sub(center);
  toCam.y = 0;
  toAnchor.y = 0;
  if (toCam.length() < 1e-4 || toAnchor.length() < 0.25) return false;
  return toCam.normalize().dot(toAnchor) < -0.12;
}

function tagCandidates(item, x, y, stageW, car) {
  const outward = x >= stageW / 2 ? 1 : -1;
  const w = Math.max(36, item.w);
  const shifts = [0];
  for (const step of [0.35, 0.7, 1.05]) shifts.push(outward * w * step, -outward * w * step);
  const lifts = [0, 12, 24, -12, -24];
  if (car) {
    const above = Math.round(y - car.top - 8);
    const below = -Math.round(car.bottom - y - 8);
    if (above > 20 && above < 240) lifts.push(above);
    if (below < -20 && below > -240) lifts.push(below);
  }
  const list = [];
  if (item.place) list.push(item.place);
  for (const lift of lifts) {
    for (const dx of shifts) list.push({ dx, lift });
  }
  return list;
}

function onCarBody(box, car) {
  if (!car) return false;
  return rectsOverlap(box, car, -4);
}

function pickTagPlace(item, x, y, owners, stageW, stageH, car) {
  const current = item.place || { dx: 0, lift: 0 };
  const currentBox = tagBox(x, y, item.w, item.h, current);
  const clear = (box, pad) => tagOnStage(box, stageW, stageH) && !owners.some((other) => rectsOverlap(box, other, pad));
  if (clear(currentBox, 0) && !onCarBody(currentBox, car)) return current;
  let best = null;
  let bestScore = Infinity;
  for (const place of tagCandidates(item, x, y, stageW, car)) {
    const box = tagBox(x, y, item.w, item.h, place);
    if (!clear(box, 4)) continue;
    const score = Math.abs(place.dx || 0) + Math.abs(place.lift || 0) * 0.45 + (onCarBody(box, car) ? 280 : 0);
    if (score < bestScore) {
      best = place;
      bestScore = score;
    }
  }
  return best;
}

function layoutCallouts(camera, world, ndc, forward, rect) {
  for (const pin of systemPinMarks) pin.el.hidden = true;
  camera.getWorldDirection(forward);
  const stageW = Math.max(1, stage.clientWidth);
  const stageH = Math.max(1, stage.clientHeight);
  const placed = [];
  for (const item of calloutMarks) {
    const node = calloutNode(item, camera);
    item.el.hidden = false;
    if (!node) {
      item.want = 0;
      item.far = false;
      continue;
    }
    node.getWorldPosition(world);
    world.y += CALLOUT_LIFT[item.id] || 0.12;
    const behind = world.clone().sub(camera.position).dot(forward) <= 0.05;
    ndc.copy(world).project(camera);
    const tx = (ndc.x * 0.5 + 0.5) * stageW;
    const ty = (-ndc.y * 0.5 + 0.5) * stageH;
    if (item.sx == null) {
      item.sx = tx;
      item.sy = ty;
    } else {
      item.sx += (tx - item.sx) * 0.45;
      item.sy += (ty - item.sy) * 0.45;
    }
    item.w = item.el.offsetWidth || 96;
    item.h = item.el.offsetHeight || 36;
    item.depth = world.distanceTo(camera.position);
    item.far = farOfCenter(camera, world);
    item.off = behind || ndc.z < -1 || ndc.z > 1;
    placed.push(item);
  }
  placed.sort((a, b) => a.depth - b.depth);
  const carProj = projectCanvas(camera, modelCorners());
  const car = { left: carProj.minX + 8, right: carProj.maxX - 8, top: carProj.minY + 6, bottom: carProj.maxY - 6 };
  const owners = [];
  for (const item of placed) {
    const x = item.sx;
    const y = item.sy;
    if (item.off) {
      item.want = 0;
      item.hidden = true;
    } else {
      const place = pickTagPlace(item, x, y, owners, stageW, stageH, car);
      if (place) {
        item.place = place;
        item.hidden = false;
        item.want = item.id === selectedId ? 1 : (item.far ? 0.6 : 1);
        owners.push(tagBox(x, y, item.w, item.h, place));
      } else if (item.far) {
        item.hidden = true;
        item.want = 0;
      } else {
        item.hidden = true;
        item.want = 0;
      }
    }
    const place = item.place || { dx: 0, lift: 0 };
    applyTagPlace(item, x, y, place);
    const step = 0.016 / 0.15;
    const delta = item.want - item.opacity;
    item.opacity += Math.sign(delta) * Math.min(Math.abs(delta), step);
    item.el.style.opacity = String(item.opacity);
    item.el.style.pointerEvents = item.opacity > 0.5 && !item.hidden ? 'auto' : 'none';
  }
  window.__calloutState = calloutMarks.map((item) => ({
    id: item.id,
    x: Math.round(item.sx || 0),
    y: Math.round(item.sy || 0),
    opacity: Number((item.opacity || 0).toFixed(3)),
    hidden: Boolean(item.hidden) || (item.opacity || 0) < 0.5,
    place: item.place || null,
  }));
  window.__leaderCrossings = 0;
}

function segmentHitsBox(a, b, box) {
  const steps = 14;
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    const x = a.x + (b.x - a.x) * t;
    const y = a.y + (b.y - a.y) * t;
    if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) {
      const prev = (i - 1) / steps;
      return { x: a.x + (b.x - a.x) * prev, y: a.y + (b.y - a.y) * prev };
    }
  }
  return null;
}

function layoutSystemPins(camera, world, ndc, forward, rect) {
  for (const item of calloutMarks) item.el.hidden = item.id !== selectedId;
  const active = new Set((CATEGORIES.find((item) => item.id === openSystem) || { parts: [] }).parts.map((item) => item.part));
  for (const chip of chipHost.children) chip.hidden = !active.has(chip.dataset.part);
  for (const pin of systemPinMarks) {
    const showCat = pin.cat === openSystem;
    const node = anchorNode(pin.anchor);
    if (!showCat || !node) {
      pin.el.hidden = true;
      continue;
    }
    node.getWorldPosition(world);
    const behind = world.clone().sub(camera.position).dot(forward) <= 0.05;
    ndc.copy(world).project(camera);
    pin.el.hidden = behind || ndc.z > 1;
    if (pin.el.hidden) continue;
    const sysAt = ndcToStage(ndc);
    const tx = sysAt.x;
    const ty = sysAt.y;
    if (pin.ax == null) {
      pin.ax = tx;
      pin.ay = ty;
    } else {
      pin.ax += (tx - pin.ax) * 0.2;
      pin.ay += (ty - pin.ay) * 0.2;
    }
    pin.el.style.left = `${pin.ax}px`;
    pin.el.style.top = `${pin.ay}px`;
  }
}

function layoutLabels(camera, anchors, world, ndc, forward) {
  const rect = stage.getBoundingClientRect();
  camera.getWorldDirection(forward);
  const phone = rect.width < 800;
  const narrow = rect.width < 600;
  if (mode === 'pre' || mode === 'tel' || mode === 'over') {
    document.body.classList.remove('callout-layout', 'pin-layout', 'system-layout');
    for (const item of calloutMarks) item.el.hidden = true;
    for (const item of tags) item.el.hidden = true;
    for (const item of readouts) item.el.hidden = true;
    for (const pin of pinMarks) pin.el.hidden = true;
    bayBtn.hidden = true;
    bayMenu.hidden = true;
    clearLeaders();
    return;
  }
  if (mode === 'pre' && !openSystem) {
    document.body.classList.add('callout-layout');
    document.body.classList.remove('pin-layout', 'system-layout');
    for (const item of tags) item.el.hidden = true;
    for (const item of readouts) item.el.hidden = true;
    for (const pin of pinMarks) pin.el.hidden = true;
    bayBtn.hidden = true;
    bayMenu.hidden = true;
    layoutCallouts(camera, world, ndc, forward, rect);
    clearLeaders();
    return;
  }
  document.body.classList.remove('callout-layout');
  if (mode === 'pre' && openSystem) {
    document.body.classList.add('system-layout');
    document.body.classList.remove('pin-layout');
    for (const item of tags) item.el.hidden = true;
    for (const item of readouts) item.el.hidden = true;
    for (const pin of pinMarks) pin.el.hidden = true;
    bayBtn.hidden = true;
    document.body.classList.add('callout-layout');
    layoutCallouts(camera, world, ndc, forward, rect);
    layoutSystemPins(camera, world, ndc, forward, rect);
    clearLeaders();
    return;
  }
  document.body.classList.remove('system-layout');
  document.body.classList.toggle('pin-layout', narrow && mode === 'pre');
  const shown = mode === 'pre' ? tags : readouts;
  for (const item of tags) item.el.hidden = mode !== 'pre';
  for (const item of readouts) item.el.hidden = mode !== 'tel';
  const topL = topLimit(rect, 'left');
  const topR = topLimit(rect, 'right');
  const bot = bottomLimit(rect);
  for (const item of shown) {
    item.w = item.el.offsetWidth || item.w;
    item.h = item.el.offsetHeight || item.h;
    anchors[item.partId].getWorldPosition(world);
    const anchorWorld = world.clone();
    const behind = anchorWorld.clone().sub(camera.position).dot(forward) <= 0.15;
    ndc.copy(anchorWorld).project(camera);
    item.show = !(behind || ndc.z > 1);
    const labelAt = ndcToStage(ndc);
    item.ax = labelAt.x;
    item.ay = labelAt.y;
    item.anchorDist = anchorWorld.distanceTo(camera.position);
  }
  placeByAnchorSide(shown.filter((item) => item.show), rect, topL, topR, bot);
  clampTags(shown, rect);
  for (const item of shown) {
    item.el.style.visibility = item.show ? 'visible' : 'hidden';
    if (!item.show) continue;
    item.el.style.left = `${item.x}px`;
    item.el.style.top = `${item.y}px`;
  }
  if (narrow) clearLeaders();
  else drawLeaders(shown);
}

function placeModelNote() {
  const note = document.getElementById('model-note');
  if (!note || note.hidden) return;
  const stageBox = stage.getBoundingClientRect();
  const crumbBox = crumb.getBoundingClientRect();
  note.style.left = '12px';
  note.style.top = `${crumbBox.bottom - stageBox.top + 10}px`;
}

function placeByAnchorSide(list, rect, topL, topR, bot) {
  const cam = sceneBits.camera;
  const car = projectPoints(cam, currentCorners(), rect.width, rect.height);
  const phone = rect.width < 800;
  if (phone && mode === 'tel') {
    placePhoneTelemetry(list, rect, Math.max(topL, topR), bot, car);
    return;
  }
  const left = [];
  const right = [];
  for (const item of list) {
    item.onLeft = item.ax < car.cx;
    (item.onLeft ? left : right).push(item);
  }
  packPhoneColumn(left, false, rect, topL, bot);
  packPhoneColumn(right, true, rect, topR, bot);
  uncrossLabels(left.concat(right), Math.max(topL, topR), bot);
}

function placePhonePre(list, rect, top, bot, car) {
  const left = [];
  const right = [];
  for (const item of list) (item.ax < car.cx ? left : right).push(item);
  packPhoneColumn(left, false, rect, top, bot);
  packPhoneColumn(right, true, rect, top, bot);
  uncrossLabels(left.concat(right), top, bot);
}

function uncrossLabels(list, top, bot) {
  const segmentsOf = () => list.map((item) => ({
    item,
    p: {
      x: item.ax >= item.x ? item.x + item.w / 2 : item.x - item.w / 2,
      y: item.y,
    },
    q: { x: item.ax, y: item.ay },
  }));
  const crossings = (segments) => {
    let count = 0;
    for (let i = 0; i < segments.length; i += 1) {
      for (let j = i + 1; j < segments.length; j += 1) {
        if (segmentsCross(segments[i], segments[j])) count += 1;
      }
    }
    return count;
  };
  for (let pass = 0; pass < 12; pass += 1) {
    const segments = segmentsOf();
    if (crossings(segments) === 0) return;
    let improved = false;
    for (let i = 0; i < segments.length && !improved; i += 1) {
      for (let j = i + 1; j < segments.length; j += 1) {
        if (!segmentsCross(segments[i], segments[j])) continue;
        const a = segments[i].item;
        const b = segments[j].item;
        const ay = a.y;
        const by = b.y;
        a.y = by;
        b.y = ay;
        if (crossings(segmentsOf()) < crossings(segments)) {
          improved = true;
          break;
        }
        a.y = ay;
        b.y = by;
      }
    }
    if (!improved) return;
  }
  for (const item of list) {
    item.y = clamp(item.y, top + item.h / 2, bot - item.h / 2);
  }
}

function countLeaderCrossings(list) {
  const segments = list.filter((item) => item.show).map((item) => ({
    p: {
      x: item.ax >= item.x ? item.x + item.w / 2 : item.x - item.w / 2,
      y: item.y,
    },
    q: { x: item.ax, y: item.ay },
  }));
  let count = 0;
  for (let i = 0; i < segments.length; i += 1) {
    for (let j = i + 1; j < segments.length; j += 1) {
      if (segmentsCross(segments[i], segments[j])) count += 1;
    }
  }
  return count;
}

function shortenEnd(p, q, dist) {
  const dx = q.x - p.x;
  const dy = q.y - p.y;
  const len = Math.hypot(dx, dy) || 1;
  const scale = Math.max(0, (len - dist) / len);
  return { x: p.x + dx * scale, y: p.y + dy * scale };
}

function segmentsCross(a, b) {
  const aq = shortenEnd(a.p, a.q, 14);
  const bq = shortenEnd(b.p, b.q, 14);
  const o1 = turn(a.p, aq, b.p);
  const o2 = turn(a.p, aq, bq);
  const o3 = turn(b.p, bq, a.p);
  const o4 = turn(b.p, bq, aq);
  if (o1 === 0 || o2 === 0 || o3 === 0 || o4 === 0) return false;
  return o1 !== o2 && o3 !== o4;
}

function turn(p, q, r) {
  return Math.sign((q.y - p.y) * (r.x - q.x) - (q.x - p.x) * (r.y - q.y));
}

function packPhoneColumn(list, fromRight, rect, top, bot) {
  list.sort((a, b) => a.ay - b.ay || a.partId.localeCompare(b.partId));
  for (const item of list) {
    item.w = item.el.offsetWidth || item.w;
    item.h = item.el.offsetHeight || item.h;
    item.x = fromRight ? rect.width - 8 - item.w / 2 : 8 + item.w / 2;
    item.y = item.ay;
  }
  separateColumn(list, top, bot);
  const inner = fromRight
    ? Math.min(...list.map((item) => item.x - item.w / 2))
    : Math.max(...list.map((item) => item.x + item.w / 2));
  for (const item of list) {
    item.x = fromRight ? inner + item.w / 2 : inner - item.w / 2;
    if (!fromRight) item.x = Math.max(item.x, 8 + item.w / 2);
    else item.x = Math.min(item.x, rect.width - 8 - item.w / 2);
  }
  const gutter = fromRight
    ? Math.min(...list.map((item) => item.x - item.w / 2))
    : Math.max(...list.map((item) => item.x + item.w / 2));
  for (const item of list) {
    item.x = fromRight ? gutter + item.w / 2 : gutter - item.w / 2;
  }
  for (const item of list) {
    item.x = clamp(item.x, 8 + item.w / 2, rect.width - 8 - item.w / 2);
  }
}

function separateColumn(list, top, bot) {
  list.sort((a, b) => a.ay - b.ay || a.y - b.y);
  for (const item of list) {
    item.y = clamp(item.ay, top + item.h / 2, bot - item.h / 2);
  }
  for (let i = 1; i < list.length; i += 1) {
    const prev = list[i - 1];
    const minY = prev.y + (prev.h + list[i].h) / 2 + 8;
    if (list[i].y < minY) list[i].y = minY;
  }
  const last = list[list.length - 1];
  if (last && last.y + last.h / 2 > bot) {
    const shift = last.y + last.h / 2 - bot;
    for (const item of list) item.y -= shift;
  }
  const first = list[0];
  if (first && first.y - first.h / 2 < top) {
    const shift = top - (first.y - first.h / 2);
    for (const item of list) item.y += shift;
  }
  for (const item of list) {
    item.y = clamp(item.y, top + item.h / 2, bot - item.h / 2);
  }
}

function placePhoneTelemetry(list, rect, top, bot, car) {
  const above = list.filter((item) => item.partId === 'lr' || item.partId === 'rr');
  const below = list.filter((item) => item.partId === 'lf' || item.partId === 'rf');
  const row = (items, y) => {
    for (const item of items) {
      const onLeft = item.partId === 'lf' || item.partId === 'lr';
      item.x = onLeft ? 8 + item.w / 2 : rect.width - 8 - item.w / 2;
      item.y = y;
    }
  };
  const aboveH = above.reduce((max, item) => Math.max(max, item.h), 44);
  const belowH = below.reduce((max, item) => Math.max(max, item.h), 44);
  const yAbove = clamp(car.minY - 10 - aboveH / 2, top + aboveH / 2, bot - aboveH / 2);
  const yBelow = clamp(car.maxY + 10 + belowH / 2, top + belowH / 2, bot - belowH / 2);
  row(above, yAbove);
  row(below, yBelow);
}

function overlapsCar(item, car) {
  const left = item.x - item.w / 2;
  const right = item.x + item.w / 2;
  const top = item.y - item.h / 2;
  const bottom = item.y + item.h / 2;
  return right > car.minX && left < car.maxX && bottom > car.minY && top < car.maxY;
}

function seatColumn(list, fromRight, top, bot, car, rect) {
  list.sort((a, b) => a.ay - b.ay);
  const edge = fromRight ? rect.width - 8 : 8;
  const phone = rect.width < 800;
  for (const item of list) {
    item.x = fromRight ? edge - item.w / 2 : edge + item.w / 2;
    item.y = item.ay;
    if (phone && overlapsCar(item, car)) {
      item.y = item.ay < car.cy ? car.minY - 8 - item.h / 2 : car.maxY + 8 + item.h / 2;
    }
  }
  if (phone) {
    const above = list.filter((item) => item.y < car.cy);
    const below = list.filter((item) => item.y >= car.cy);
    packDown(above, top, Math.max(top, Math.min(bot, car.minY - 6)));
    packDown(below, Math.max(top, car.maxY + 6), bot);
  } else {
    packDown(list, top, bot);
  }
}

function packDown(list, top, bot) {
  list.sort((a, b) => a.ay - b.ay);
  let cursor = top;
  const limit = Math.max(top, bot);
  for (const item of list) {
    const minY = cursor + item.h / 2;
    item.y = Math.max(minY, Math.min(item.y, limit - item.h / 2));
    cursor = item.y + item.h / 2 + 6;
  }
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function topLimit(rect, side) {
  let y = 8;
  const bar = document.querySelector('header.bar');
  if (bar) y = Math.max(y, bar.getBoundingClientRect().bottom - rect.top + 8);
  const crumb = document.getElementById('crumb').getBoundingClientRect();
  y = Math.max(y, crumb.bottom - rect.top + 6);
  const note = document.getElementById('model-note');
  if (note && !note.hidden) {
    const box = note.getBoundingClientRect();
    y = Math.max(y, box.bottom - rect.top + 8);
  }
  if (side === 'right') {
    const cams = document.getElementById('cams').getBoundingClientRect();
    const camTop = cams.top - rect.top;
    if (camTop < rect.height * 0.45) y = Math.max(y, cams.bottom - rect.top + 8);
  }
  return y;
}

function bottomLimit(rect) {
  let y = rect.height - 8;
  for (const id of ['cams', 'open-items', 'hint']) {
    const el = document.getElementById(id);
    if (!el || el.offsetParent === null) continue;
    const box = el.getBoundingClientRect();
    const top = box.top - rect.top;
    if (top > 30 && top < rect.height) y = Math.min(y, top - 8);
  }
  return y;
}

function resolveVertical(list, top, bot) {
  if (list.length === 0) return;
  list.sort((a, b) => a.y - b.y);
  let cursor = top;
  for (const item of list) {
    item.y = Math.max(item.y, cursor + item.h / 2);
    cursor = item.y + item.h / 2 + 8;
  }
  const last = list[list.length - 1];
  const overflow = last.y + last.h / 2 - bot;
  if (overflow > 0) {
    for (const item of list) item.y -= overflow;
  }
}

function clearLeaders() {
  for (const mark of leaderLines.values()) {
    mark.halo.setAttribute('opacity', '0');
    mark.line.setAttribute('opacity', '0');
    mark.dashHalo.setAttribute('opacity', '0');
    mark.dash.setAttribute('opacity', '0');
    mark.ring.setAttribute('opacity', '0');
    mark.dot.setAttribute('opacity', '0');
  }
}

function reservedRects(stageRect) {
  const rects = [];
  const nodes = [
    document.querySelector('header.bar'),
    document.getElementById('crumb'),
    document.getElementById('model-note'),
    document.getElementById('cams'),
    document.getElementById('open-items'),
    document.getElementById('hint'),
  ];
  for (const el of nodes) {
    if (!el || el.hidden) continue;
    const box = el.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) continue;
    rects.push({
      x: box.left - stageRect.left - 6,
      y: box.top - stageRect.top - 6,
      w: box.width + 12,
      h: box.height + 12,
    });
  }
  return rects;
}

function clampTags(list, rect) {
  const obstacles = reservedRects(rect);
  let top = 8;
  let bot = rect.height - 8;
  for (const obs of obstacles) {
    const mid = obs.y + obs.h / 2;
    if (mid < rect.height * 0.42) top = Math.max(top, obs.y + obs.h + 4);
    if (mid > rect.height * 0.55) bot = Math.min(bot, obs.y - 4);
  }
  if (bot < top + 40) bot = rect.height - 8;
  const phone = rect.width < 800;
  for (let pass = 0; pass < 8; pass += 1) {
    for (const item of list) {
      if (!item.show) continue;
      item.x = clamp(item.x, 8 + item.w / 2, rect.width - 8 - item.w / 2);
      item.y = clamp(item.y, top + item.h / 2, bot - item.h / 2);
      for (const obs of obstacles) (phone ? nudgeDown : nudgeOut)(item, obs);
      item.x = clamp(item.x, 8 + item.w / 2, rect.width - 8 - item.w / 2);
      item.y = clamp(item.y, top + item.h / 2, bot - item.h / 2);
    }
    const shown = list.filter((item) => item.show);
    keepColumnGap(shown, top, bot, rect);
    uncrossLabels(shown, top, bot);
  }
  const shown = list.filter((item) => item.show);
  uncrossLabels(shown, top, bot);
  window.__leaderCrossings = countLeaderCrossings(shown);
}

function keepColumnGap(list, top, bot, rect) {
  const columns = [
    list.filter((item) => item.onLeft !== false && (item.onLeft || item.ax < rect.width / 2)),
    list.filter((item) => item.onLeft === false || (item.onLeft == null && item.ax >= rect.width / 2)),
  ];
  for (const column of columns) {
    separateColumn(column, top, bot);
    for (const item of column) {
      item.x = clamp(item.x, 8 + item.w / 2, rect.width - 8 - item.w / 2);
    }
  }
}

function nudgeDown(item, obs) {
  const left = item.x - item.w / 2;
  const top = item.y - item.h / 2;
  const overlapX = Math.min(left + item.w, obs.x + obs.w) - Math.max(left, obs.x);
  const overlapY = Math.min(top + item.h, obs.y + obs.h) - Math.max(top, obs.y);
  if (overlapX <= 0 || overlapY <= 0) return;
  item.y += overlapY;
}

function separateTags(list, top, bot, rect) {
  list.sort((a, b) => a.y - b.y || a.x - b.x);
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const a = list[i];
      const b = list[j];
      const overlapX = (a.w + b.w) / 2 + 6 - Math.abs(b.x - a.x);
      const overlapY = (a.h + b.h) / 2 + 4 - Math.abs(b.y - a.y);
      if (overlapX <= 0 || overlapY <= 0) continue;
      const sign = b.y >= a.y ? 1 : -1;
      a.y -= (sign * overlapY) / 2;
      b.y += (sign * overlapY) / 2;
      a.y = clamp(a.y, top + a.h / 2, bot - a.h / 2);
      b.y = clamp(b.y, top + b.h / 2, bot - b.h / 2);
      a.x = clamp(a.x, 8 + a.w / 2, rect.width - 8 - a.w / 2);
      b.x = clamp(b.x, 8 + b.w / 2, rect.width - 8 - b.w / 2);
    }
  }
}

function nudgeOut(item, obs) {
  const left = item.x - item.w / 2;
  const top = item.y - item.h / 2;
  const overlapX = Math.min(left + item.w, obs.x + obs.w) - Math.max(left, obs.x);
  const overlapY = Math.min(top + item.h, obs.y + obs.h) - Math.max(top, obs.y);
  if (overlapX <= 0 || overlapY <= 0) return;
  if (overlapY <= overlapX) item.y += item.y < obs.y + obs.h / 2 ? -overlapY : overlapY;
  else item.x += item.x < obs.x + obs.w / 2 ? -overlapX : overlapX;
}

function obstacleRects(stageRect) {
  const rects = [];
  for (const id of ['crumb', 'cams', 'open-items', 'hint']) {
    const el = document.getElementById(id);
    if (!el || el.offsetParent === null) continue;
    const box = el.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) continue;
    rects.push({
      x: box.left - stageRect.left - 4,
      y: box.top - stageRect.top - 4,
      w: box.width + 8,
      h: box.height + 8,
    });
  }
  return rects;
}

function separate(items, stageRect, obstacles) {
  const margin = 8;
  for (let pass = 0; pass < 18; pass += 1) {
    for (const item of items) {
      item.x = clamp(item.x, margin + item.w / 2, stageRect.width - margin - item.w / 2);
      item.y = clamp(item.y, margin + item.h / 2, stageRect.height - margin - item.h / 2);
      for (const rect of obstacles) pushOutOfRect(item, rect);
    }
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i];
        const b = items[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const overlapX = (a.w + b.w) / 2 + 8 - Math.abs(dx);
        const overlapY = (a.h + b.h) / 2 + 6 - Math.abs(dy);
        if (overlapX <= 0 || overlapY <= 0) continue;
        if (overlapX < overlapY) {
          const sign = dx === 0 ? 1 : Math.sign(dx);
          a.x -= (sign * overlapX) / 2;
          b.x += (sign * overlapX) / 2;
        } else {
          const sign = dy === 0 ? -1 : Math.sign(dy);
          a.y -= (sign * overlapY) / 2;
          b.y += (sign * overlapY) / 2;
        }
      }
    }
  }
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i];
      const b = items[j];
      if (!a.show || !b.show) continue;
      const overlapX = (a.w + b.w) / 2 + 2 - Math.abs(b.x - a.x);
      const overlapY = (a.h + b.h) / 2 + 2 - Math.abs(b.y - a.y);
      if (overlapX > 0 && overlapY > 0) b.show = false;
    }
  }
}

function pushOutOfRect(item, rect) {
  const left = item.x - item.w / 2;
  const top = item.y - item.h / 2;
  const overlapX = Math.min(left + item.w, rect.x + rect.w) - Math.max(left, rect.x);
  const overlapY = Math.min(top + item.h, rect.y + rect.h) - Math.max(top, rect.y);
  if (overlapX <= 0 || overlapY <= 0) return;
  if (overlapX < overlapY) item.x += item.x < rect.x + rect.w / 2 ? -overlapX : overlapX;
  else item.y += item.y < rect.y + rect.h / 2 ? -overlapY : overlapY;
}


function drawLeaders(items) {
  const rect = stage.getBoundingClientRect();
  for (const item of items) {
    const mark = leaderLines.get(item);
    const { halo, line, dashHalo, dash, ring, dot } = mark;
    if (!item.show) {
      halo.setAttribute('opacity', '0');
      line.setAttribute('opacity', '0');
      dashHalo.setAttribute('opacity', '0');
      dash.setAttribute('opacity', '0');
      ring.setAttribute('opacity', '0');
      dot.setAttribute('opacity', '0');
      continue;
    }
    const left = item.x - item.w / 2;
    const right = item.x + item.w / 2;
    const top = item.y - item.h / 2;
    const bottom = item.y + item.h / 2;
    const columnLead = mode === 'pre';
    const x = columnLead ? (item.ax >= item.x ? right : left) : clamp(item.ax, left, right);
    const y = columnLead ? item.y : clamp(item.ay, top, bottom);
    if (Math.abs(x - item.ax) < 0.5 && Math.abs(y - item.ay) < 0.5) {
      halo.setAttribute('opacity', '0');
      line.setAttribute('opacity', '0');
      dashHalo.setAttribute('opacity', '0');
      dash.setAttribute('opacity', '0');
      ring.setAttribute('opacity', '0');
      dot.setAttribute('opacity', '0');
      continue;
    }
    const anchor = { x: item.ax, y: item.ay };
    for (const node of [halo, line]) {
      node.setAttribute('x1', String(x));
      node.setAttribute('y1', String(y));
      node.setAttribute('x2', String(anchor.x));
      node.setAttribute('y2', String(anchor.y));
    }
    halo.setAttribute('opacity', '0.95');
    line.setAttribute('opacity', '0.9');
    dashHalo.setAttribute('opacity', '0');
    dash.setAttribute('opacity', '0');
    ring.setAttribute('cx', String(anchor.x));
    ring.setAttribute('cy', String(anchor.y));
    ring.setAttribute('opacity', '1');
    dot.setAttribute('cx', String(anchor.x));
    dot.setAttribute('cy', String(anchor.y));
    dot.setAttribute('opacity', '1');
    item.leader = [{ x, y }, anchor];
  }
  window.__leaderPaths = items.filter((item) => item.show).map((item) => ({
    part: item.partId,
    pts: item.leader,
    ax: item.ax,
    ay: item.ay,
  }));
}


function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function paintSamples(t) {
  for (const item of readouts) {
    const base = TELEMETRY_SAMPLE[item.partId];
    const wave = Math.sin(t * 0.7 + base.psi);
    setField(item.el, 'inner', `In ${Math.round(base.inner + wave * 1.2)}`);
    setField(item.el, 'middle', `Mid ${Math.round(base.middle + Math.sin(t * 0.55 + 1.2) * 1.1)}`);
    setField(item.el, 'outer', `Out ${Math.round(base.outer + Math.sin(t * 0.62 + 2.1) * 1.2)}`);
    setField(item.el, 'psi', `${(base.psi + Math.sin(t * 0.4 + 0.4) * 0.12).toFixed(1)} psi`);
    setField(item.el, 'brake', `Brake ${Math.round(base.brake + Math.sin(t * 0.5 + 0.8) * 3)} °F`);
  }
}

function setField(root, key, text) {
  const node = root.querySelector(`[data-field="${key}"]`);
  if (node && node.textContent !== text) node.textContent = text;
}
