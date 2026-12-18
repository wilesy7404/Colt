// Reads the licensed 350Z GLB from a path argument and writes a processed copy.
// Does not recolor the body. Paint is applied at runtime from model-config.js.
//
//   node ui-drafts/3d/scripts/process-placeholder.mjs /path/to/350z.glb [out.glb]
//
// Uses the vendored Three.js loader and exporter (MIT). The original file is never written into the repo.

import { register } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';

await register(new URL('./three-hooks.mjs', import.meta.url));

if (typeof FileReader === 'undefined') {
  globalThis.FileReader = class FileReader {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then((buffer) => {
        this.result = buffer;
        setTimeout(() => {
          if (this.onloadend) this.onloadend();
        }, 0);
      });
    }
  };
}

const input = process.argv[2];
const output = process.argv[3] || new URL('../models/placeholder-350z.glb', import.meta.url).pathname;
if (!input) {
  console.error('Usage: node process-placeholder.mjs <source.glb> [out.glb]');
  process.exit(1);
}

const THREE = await import('../vendor/three.module.js');
const { GLTFLoader } = await import('../vendor/addons/loaders/GLTFLoader.js');
const { GLTFExporter } = await import('../vendor/addons/exporters/GLTFExporter.js');

const bytes = readFileSync(input);
const gltf = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
const root = gltf.scene;
root.updateMatrixWorld(true);

const removed = [];

function materialNames(mesh) {
  return [].concat(mesh.material).filter(Boolean).map((material) => material.name || '').join(' ');
}

function dropMesh(mesh, reason) {
  if (!mesh.parent) return;
  mesh.parent.remove(mesh);
  removed.push(`${mesh.name || '(mesh)'} [${materialNames(mesh)}] — ${reason}`);
}

function isBadgeVertex(v) {
  const nose = v.x > 2.04 && v.x < 2.2 && v.y > 0.58 && v.y < 0.72 && Math.abs(v.z) < 0.08;
  const fender = v.x > 0.68 && v.x < 0.85 && v.y > 0.58 && v.y < 0.72 && Math.abs(Math.abs(v.z) - 0.91) < 0.08;
  return nose || fender;
}

function stripBadgeTriangles(mesh) {
  const geometry = mesh.geometry;
  const position = geometry.getAttribute('position');
  if (!position) return 0;
  const index = geometry.getIndex();
  const src = index ? index.array : null;
  const count = src ? src.length : position.count;
  const next = [];
  const vertex = new THREE.Vector3();
  let dropped = 0;
  const at = (i) => vertex.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);
  for (let i = 0; i < count; i += 3) {
    const a = src ? src[i] : i;
    const b = src ? src[i + 1] : i + 1;
    const c = src ? src[i + 2] : i + 2;
    if (isBadgeVertex(at(a)) && isBadgeVertex(at(b).clone()) && isBadgeVertex(at(c).clone())) {
      dropped += 1;
      continue;
    }
    next.push(a, b, c);
  }
  if (dropped > 0) geometry.setIndex(next);
  return dropped;
}

const doomed = [];
root.traverse((obj) => {
  if (!obj.isMesh) return;
  const names = `${obj.name} ${materialNames(obj)}`;
  if (/badge|logo|emblem|nissan/i.test(names)) doomed.push([obj, 'name matches a badge or logo']);
  if (obj.name === 'Door_Rear_0_4') doomed.push([obj, 'rear hatch emblem and 350Z lettering']);
  if (/License_Plate_(Black|Blue)/.test(materialNames(obj))) {
    doomed.push([obj, 'plate lettering or colored band (VEVALABS)']);
  }
});
for (const [mesh, reason] of doomed) dropMesh(mesh, reason);

let badgeTris = 0;
root.traverse((obj) => {
  if (obj.isMesh && obj.name.startsWith('Body_2')) badgeTris += stripBadgeTriangles(obj);
});
if (badgeTris > 0) removed.push(`Body_2 chrome triangles — nose roundel and two fender badges (${badgeTris} triangles)`);

let triangles = 0;
root.traverse((obj) => {
  if (!obj.isMesh || !obj.geometry) return;
  const geometry = obj.geometry;
  triangles += geometry.index ? geometry.index.count / 3 : geometry.attributes.position.count / 3;
});

const exporter = new GLTFExporter();
const glb = await new Promise((resolve, reject) => {
  exporter.parse(root, resolve, reject, { binary: true });
});
writeFileSync(output, Buffer.from(glb));
console.log(`wrote ${output}`);
console.log(`triangles ${Math.round(triangles)}`);
console.log('removed:');
for (const line of removed) console.log(`- ${line}`);
