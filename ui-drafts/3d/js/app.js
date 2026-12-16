import {explorer} from './explorer.js';
import * as THREE from 'three';
import { OrbitControls } from '../vendor/addons/controls/OrbitControls.js';
import { RoomEnvironment } from '../vendor/addons/environments/RoomEnvironment.js';
import { createContactShadow } from './car.js';
import { cameraPresets, presetById } from './camera-presets.js';
import { applyLook } from './ghost.js';
import { CHECKLIST, HEALTH, HEALTH_CYCLE, applyHealth, exampleChecks, groupStatus } from './health-car.js';
import { loadRaceCar, pickZone } from './model.js';
import { TELEMETRY_SAMPLE } from './example-status.js';
import { DOT, LEGEND, PANEL_FOOTER, PARTS, openItemsLine, partById } from './view.js';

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

let catalog=null, flight=null;
function fly(box,corner,system){
 const {camera,controls}=sceneBits;
 cameraTurn=null;viewName='iso';paintCams();
 const center=controls.target.clone(),pos=camera.position.clone(),view={...camera.view};
 const dir=system==='Arms'?new THREE.Vector3(1,1.3,.32):system==='Links'?new THREE.Vector3(.85,.31,-.65):system==='Alternator'?new THREE.Vector3(1,.44,.85):system==='Accessory'?new THREE.Vector3(1,.13,.22):system==='Bolt'?new THREE.Vector3(-.38,.86,.45):system==='Joint'?new THREE.Vector3(-1,.28,.42):corner?new THREE.Vector3(.55,.25,corner.startsWith('L')?-1:1):system==='Exhaust'?new THREE.Vector3(-.48,-.83,1):system==='Brakes'?new THREE.Vector3(.55,.88,1):presetDirection();
 frameCar(dir);
 flight={start:performance.now(),pos,center,view,to:camera.position.clone(),end:controls.target.clone(),targetView:{...camera.view}};
 camera.position.copy(pos);controls.target.copy(center);camera.lookAt(center);
 kick();
}
function stepFlight(){
 if(!flight)return false;
 const {camera,controls}=sceneBits,f=flight;
 const t=reduceMotion?1:Math.min(1,(performance.now()-f.start)/600),a=t*t*(3-2*t);
 const start=new THREE.Spherical().setFromVector3(f.pos.clone().sub(f.center));
 const end=new THREE.Spherical().setFromVector3(f.to.clone().sub(f.end));
 const delta=end.theta-start.theta;
 controls.target.lerpVectors(f.center,f.end,a);
 camera.position.setFromSphericalCoords(THREE.MathUtils.lerp(start.radius,end.radius,a),THREE.MathUtils.lerp(start.phi,end.phi,a),start.theta+a*Math.atan2(Math.sin(delta),Math.cos(delta))).add(controls.target);
 for(const key of ['offsetX','offsetY'])camera.view[key]=THREE.MathUtils.lerp(f.view[key]||0,f.targetView[key]||0,a);
 camera.updateProjectionMatrix();camera.lookAt(controls.target);
 catalog.animate(a);
 if(t===1)flight=null;
 return true;
}
function carSphere() {
  if(catalog?.box)return catalog.box.getBoundingSphere(new THREE.Sphere());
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
  const box = catalog?.box || (sceneBits.fullBounds ??= new THREE.Box3().setFromObject(sceneBits.model.group));
  if(sceneBits.fitPoints && sceneBits.boundCache===box)return sceneBits.fitPoints;
  sceneBits.boundCache=box;
  const pts = [];
  for (const x of [box.min.x, box.max.x]) {
    for (const y of [box.min.y, box.max.y]) {
      for (const z of [box.min.z, box.max.z]) pts.push(new THREE.Vector3(x, y, z));
    }
  }
  sceneBits.fitPoints=pts;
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
  const controlsBox = document.getElementById('cams').getBoundingClientRect();
  if (controlsBox.height) bottom = Math.min(bottom, controlsBox.top - stageBox.top - 6);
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
  camera.near=catalog?.box?.getSize(new THREE.Vector3()).length() < .09 ? .0003 : .01;
  camera.fov = visible.vw < 800 ? 30 : 26;
  let dist = sphereFitDistance(camera.fov, visible, sphere.radius);
  controls.target.copy(sphere.center);
  camera.up.set(0, 1, 0);
  const visW = Math.max(40, visible.right - visible.left);
  const visH = Math.max(40, visible.bottom - visible.top);
  const phoneFit = visible.vw < 800;
  const widthGoal = phoneFit ? visible.vw * 0.88 : visW * 0.88;
  const heightGoal = visH * 0.9;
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

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let mode = 'overview';
let openId = null;
let returnFocus = null;
let viewName = 'iso';
let autoOn = false;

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
    { part: 'brake-fluid', name: 'Brake fluid' },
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
  { id: 'wheels', label: 'Wheels & tires', parts: PARTS.filter(p => p.corner).map(p => ({part:p.id, name:p.title})) },
  { id: 'equipment', label: 'Safety & recovery', parts: PARTS.filter(p => ['kill','fire','tow-front','tow-rear'].includes(p.id)).map(p => ({part:p.id, name:p.title})) },
];
let openSystem = null;
let lookMode = 'clear';
let selectedId = null;
let hoverId = null;
let blockHoverUntil = 0;
const readouts = PARTS.filter((part) => part.corner).map((part) => makeReadout(part));
const tabOverview = document.getElementById('tab-overview');
tabOverview.addEventListener('click', () => setMode('overview'));
tabPre.addEventListener('click', () => setMode('pre'));
tabTel.addEventListener('click', () => setMode('tel'));
backBtn.addEventListener('click', () => closePart());
panel.addEventListener('keydown', onPanelKey);
buildCameraButtons();
document.getElementById('cams').addEventListener('click', onCameraClick);
document.getElementById('about-close').addEventListener('click', () => document.getElementById('about').close());
document.body.dataset.mode = mode;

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

function makeReadout(part) {
  const btn = document.createElement('section');
  btn.className = 'readout';
  btn.dataset.part = part.id;
  const top = document.createElement('span');
  top.className = 'readout-top';
  const name = document.createElement('b');
  name.textContent = {LF:'Left front', RF:'Right front', LR:'Left rear', RR:'Right rear'}[part.corner];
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
  document.getElementById('telemetry').append(btn);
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
  if (!sceneBits || mode !== 'pre') return;
  applyHealth(THREE, sceneBits.model.group, healthMap());
}

function updateSummary() {
  const counts = {ok:0, watch:0, fail:0, nodata:0};
  for (const group of CHECKLIST) for (const item of group.items) counts[checkState[item.id] || 'nodata']++;
  document.getElementById('summary').textContent =
    `${counts.ok} OK · ${counts.watch} watch · ${counts.fail} need action · ${counts.nodata} unchecked`;
}

function renderSystems() {
  if(catalog)return;
  const host = document.getElementById('systems');
  host.replaceChildren();
  for (const cat of CATEGORIES) {
    const btn = document.createElement('button');
    btn.className = 'check-row';
    btn.textContent = cat.label;
    btn.setAttribute('aria-expanded', String(openSystem === cat.id));
    btn.addEventListener('click', () => selectCategory(cat.id));
    host.append(btn);
    if (openSystem !== cat.id) continue;
    for (const entry of cat.parts) {
      const part = document.createElement('button');
      part.className = 'check-row component';
      part.textContent = entry.name;
      part.addEventListener('click', () => openPart(entry.part));
      host.append(part);
    }
  }
}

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
    spec.hidden = !group.spec || group.spec === 'No spec entered';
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
        updateSummary();
        paintInspection();
        kick();
      });
      section.append(btn);
    }
    host.append(section);
  }
}
renderChecklist();
updateSummary();
if(mode!=='overview')renderSystems();
paintSamples(0);

setInterval(() => {
  if (mode === 'tel' && !document.hidden) paintSamples(performance.now() / 1000);
}, 500);

function setMode(next) {
  if (mode === next) return;
  flight=null;catalog?.reset();
  mode = next;
  document.body.dataset.mode = next;
  document.getElementById(next==='tel'?'telemetry':next==='pre'?'checklist':'overview').scrollTop=0;
  const telemetry = next === 'tel';
  tabPre.setAttribute('aria-selected', String(next === 'pre'));
  tabTel.setAttribute('aria-selected', String(telemetry));
  modeNote.textContent = telemetry ? 'SAMPLE DATA - NOT LIVE' : next==='pre'?'DRAFT CHECKLIST':'350Z   /   TRACKSIDE';
  tabOverview.setAttribute('aria-selected', String(next === 'overview'));
  if (openId) closePart();
  selectedId = hoverId = openSystem = null;
  renderSystems();
  glide = null;
  cameraTurn = null;
  viewName = 'iso';
  paintCams();
  if (!sceneBits) return;
  sceneBits.model.group.traverse(obj => {
    if (obj.userData.beforeHealth) {
      Object.assign(obj, obj.userData.beforeHealth);
      delete obj.userData.beforeHealth;
    }
  });
  refreshFocus();
  frameCar(presetDirection());
  kick();
}

let cameraTurn = null;
function presetDirection() {
  if (viewName === 'iso' && stage.clientWidth < 800) return directionFrom(62, 20);
  const view = presetById(viewName);
  return directionFrom(view.azimuth, view.elevation);
}

// Interpolate angles along the shorter arc, fitting the projected car at every step.
function stepTurn() {
  if (!cameraTurn) return false;
  const t = Math.min(1, (performance.now() - cameraTurn.start) / GLIDE_MS);
  const eased = easeInOutCubic(t);
  const {from, to} = cameraTurn;
  const delta = to.theta - from.theta;
  const theta = from.theta + Math.atan2(Math.sin(delta), Math.cos(delta)) * eased;
  frameCar(new THREE.Vector3().setFromSphericalCoords(1, from.phi + (to.phi - from.phi) * eased, theta));
  if (t === 1) cameraTurn = null;
  return true;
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
  if(flight){catalog.animate(1);flight=null}
  viewName = btn.dataset.view;
  autoOn = false;
  glide = null;
  const { camera, controls } = sceneBits;
  cameraTurn = {
    start: performance.now(),
    from: new THREE.Spherical().setFromVector3(camera.position.clone().sub(controls.target)),
    to: new THREE.Spherical().setFromVector3(presetDirection()),
  };
  if (reduceMotion) { cameraTurn = null; frameCar(presetDirection()); }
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
  openId = id;
  showPanel(part);
  document.body.classList.add('is-open');
  if (sceneBits) sceneBits.model.setFocus(id);
  kick();
}

function closePart() {
  const wasOpen = openId || panel.getAttribute('aria-hidden') === 'false';
  if (!wasOpen) return;
  const backTo = returnFocus;
  openId = null;
  hidePanel();
  document.body.classList.remove('is-open');
  if (sceneBits) sceneBits.model.setFocus(null);
  refreshFocus();
  kick();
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
  document.getElementById('overview').inert = true;
  panel.querySelector('.panel-scroll').scrollTop = 0;
  backBtn.focus();
}

function hidePanel() {
  panel.classList.remove('open');
  panel.setAttribute('aria-hidden', 'true');
  stage.inert = false;
  document.getElementById('overview').inert = false;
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
  controls.enableZoom = false;
  controls.enableDamping = false;
  controls.dampingFactor = 0.08;
  controls.enablePan = false;
  controls.enableRotate = cameraPresets.allowOrbit;
  controls.minPolarAngle = 0.02;
  controls.maxPolarAngle = Math.PI - 0.08;
  controls.touches.ONE = THREE.TOUCH.ROTATE;
  controls.touches.TWO = THREE.TOUCH.DOLLY;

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
  if(document.documentElement.dataset.mechanical){
    catalog=explorer(model.group,fly);
    window.__parts=catalog.all.map(({id,system,family,corner,label})=>({id,system,family,corner,label}));
    modelNote.hidden=true;
    window.addEventListener('keydown',e=>{if(mode==='overview'&&e.key==='Escape'&&catalog.box&&!document.querySelector('dialog[open]'))catalog.back()});
  }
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
  frameCar(presetDirection());
  controls.update();
  paintCams();

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let down = null;
  let hoverPoint = null;
  function categoryAt(clientX, clientY,click=false) {
    const box = canvas.getBoundingClientRect();
    pointer.x = ((clientX - box.left) / box.width) * 2 - 1;
    pointer.y = -((clientY - box.top) / box.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const targets=catalog && click?catalog.targets:null;
    const hits = targets?raycaster.intersectObjects(targets,false):raycaster.intersectObject(model.group,true);
    if(catalog && click){
      if(catalog.hit(hits))return null;
      // Probe only on misses. Exact geometry always wins over nearby targets.
      const center=pointer.clone();
      for(const r of [5,11])for(let i=0;i<8;i++){
        const a=i*Math.PI/4;
        pointer.set(center.x+2*r*Math.cos(a)/box.width,center.y+2*r*Math.sin(a)/box.height);
        raycaster.setFromCamera(pointer,camera);
        if(catalog.hit(raycaster.intersectObjects(targets,false)))return null;
      }
      return null;
    }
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
    if (mode !== 'overview') return;
    const category = categoryAt(event.clientX, event.clientY,true);
    if(catalog)return;
    if (sceneBits.editAnchors) return;
    if (category) selectCategory(category);
    else clearSelection();
  });
  canvas.addEventListener('pointermove', (event) => {
    if (catalog || !mouseHover(event)) return;
    if (mode !== 'overview' || event.buttons) return;
    hoverPoint = { x: event.clientX, y: event.clientY };
    kick();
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

  let frames = 0;


  function resize() {
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(Math.max(1, stage.clientWidth), Math.max(1, stage.clientHeight), false);
    if (!cameraTurn) frameCar(presetDirection());
    kick();
  }
  resize();
  refreshFocus();
  new ResizeObserver(resize).observe(stage);
  window.addEventListener('orientationchange', () => resize());
  if (window.visualViewport) window.visualViewport.addEventListener('resize', () => resize());

  function frame() {
    if (window.__pause) {
      loopOn = false;
      return;
    }


    const gliding = stepFlight() || stepTurn();
    const ratio=gliding?Math.min(1,window.devicePixelRatio||1):Math.min(2,Math.max(catalog?.box?1.5:1,window.devicePixelRatio||1));
    if(renderer.getPixelRatio()!==ratio)renderer.setPixelRatio(ratio);
    if (!gliding) syncCarFrame();
    else sceneBits.free = visibleRect();
    controls.autoRotate = autoOn && !openId && !gliding && cameraPresets.allowOrbit;
    controls.autoRotateSpeed = 0.45;
    controls.enabled = mode !== 'pre' && cameraPresets.allowOrbit && !openId;
    const moved = gliding ? false : controls.update();
    const under = camera.position.y < 0.02;
    floor.visible = !under && !catalog?.box;
    shadow.material.opacity = under || catalog?.box ? 0 : 1;
    const busy = moved || gliding || autoOn || frames < 4 || (window.__pump || 0) > 0;
    if (window.__pump > 0) window.__pump -= 1;
    if (hoverPoint && mode === 'overview' && performance.now() >= blockHoverUntil) {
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
    frames += 1;
    if (frames === 1) canvas.classList.add('is-shown');
    if (frames === 3) window.__ready = true;
    window.__eyeY = camera.position.y;
    placeModelNote();
    if (busy) requestAnimationFrame(frame);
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

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
}

function enterSystem(id) {
  openSystem = id;
  renderSystems();
  kick();
}

function leaveSystem() {
  enterSystem(null);
}

function mouseHover(event) {
  if (performance.now() < blockHoverUntil) return false;
  if (event && event.pointerType && event.pointerType !== 'mouse') return false;
  return window.matchMedia('(hover: hover) and (pointer: fine)').matches || (event && event.pointerType === 'mouse');
}

function refreshFocus() {
  if (mode === 'pre') {
    paintInspection();
    return;
  }
  kick();
  if(catalog)return;
  if (sceneBits) applyLook(THREE, sceneBits.model.group, lookMode, { selected: selectedId, hovered: hoverId });
}

function selectCategory(id) {
  if (!CATEGORIES.some(cat => cat.id === id)) return;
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

function placeModelNote() {
  const note = document.getElementById('model-note');
  if (!note || note.hidden) return;
  const stageBox = stage.getBoundingClientRect();
  const crumbBox = crumb.getBoundingClientRect();
  note.style.left = '12px';
  note.style.top = `${crumbBox.bottom - stageBox.top + 10}px`;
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
