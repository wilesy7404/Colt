import { register } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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

const root = fileURLToPath(new URL('..', import.meta.url));
const THREE = await import('../vendor/three.module.js');
const { GLTFExporter } = await import('../vendor/addons/exporters/GLTFExporter.js');
const { createCar } = await import('../js/car.js');
const { alignmentQuaternion } = await import('../js/normalize.js');

const anchors = JSON.parse(readFileSync(new URL('../anchors.json', import.meta.url), 'utf8'));
const { group } = createCar(THREE);
for (const def of anchors.anchors) {
  const node = new THREE.Object3D();
  node.name = def.name;
  node.position.fromArray(def.position);
  group.add(node);
}

let triangles = 0;
group.traverse((obj) => {
  if (!obj.isMesh || !obj.geometry) return;
  const geo = obj.geometry;
  triangles += geo.index ? geo.index.count / 3 : geo.attributes.position.count / 3;
});

const align = alignmentQuaternion(THREE, '-z', 'y').invert();
group.quaternion.copy(align);
group.updateMatrixWorld(true);
const nose = new THREE.Vector3(2.15, 0.5, 0).applyQuaternion(group.quaternion);
if (nose.z > -1) throw new Error(`Placeholder nose should face -Z before export, got ${nose.z}`);

const exporter = new GLTFExporter();
const glb = await new Promise((resolve, reject) => {
  exporter.parse(group, resolve, reject, { binary: true });
});
const out = new URL('../models/placeholder-350z.glb', import.meta.url);
writeFileSync(out, Buffer.from(glb));
const json = glbJson(Buffer.from(glb));
const names = (json.nodes || []).map((node) => node.name).filter((name) => name && name.startsWith('anchor_'));
if (names.length < anchors.anchors.length) {
  throw new Error(`Exported ${names.length} anchors, expected ${anchors.anchors.length}`);
}
console.log(`wrote ${out.pathname}`);
console.log(`triangles ${triangles}`);
console.log(`anchors ${names.join(', ')}`);

function glbJson(buffer) {
  const magic = buffer.readUInt32LE(0);
  if (magic !== 0x46546c67) throw new Error('Not a GLB');
  const length = buffer.readUInt32LE(12);
  const type = buffer.readUInt32LE(16);
  if (type !== 0x4e4f534a) throw new Error('First GLB chunk is not JSON');
  return JSON.parse(buffer.subarray(20, 20 + length).toString('utf8'));
}
