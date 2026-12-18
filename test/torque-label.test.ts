import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  LUG_NUT_TORQUE_2003_APPROVED_ON,
  LUG_NUT_TORQUE_2003_DECISION,
  LUG_NUT_TORQUE_2003_SOURCE,
  LUG_NUT_TORQUE_APPROVED_BY,
  LUG_NUT_TORQUE_SOURCE,
} from '../src/provenance.ts';
import {
  PANEL_FOOTER,
  TORQUE_APPROVED_BY,
  TORQUE_APPROVED_ON,
  TORQUE_DECISION,
  TORQUE_SOURCE,
  TORQUE_V1_SOURCE,
} from '../ui-drafts/3d/js/view.js';

test('3D lug-nut source matches the seeded spec source byte for byte', () => {
  assert.equal(TORQUE_SOURCE, LUG_NUT_TORQUE_2003_SOURCE);
  assert.equal(TORQUE_DECISION, LUG_NUT_TORQUE_2003_DECISION);
  assert.equal(TORQUE_V1_SOURCE, LUG_NUT_TORQUE_SOURCE);
  assert.equal(TORQUE_APPROVED_BY, LUG_NUT_TORQUE_APPROVED_BY);
  assert.equal(TORQUE_APPROVED_ON, LUG_NUT_TORQUE_2003_APPROVED_ON);
  assert.equal(PANEL_FOOTER.some((line) => line === 'Proposed - not approved'), false);
  assert.ok(PANEL_FOOTER.some((line) => line.includes(LUG_NUT_TORQUE_APPROVED_BY) && line.includes(LUG_NUT_TORQUE_2003_APPROVED_ON)));
});

test('wheel anchors sit on the named hubs', async () => {
  const { register } = await import('node:module');
  await register(new URL('../ui-drafts/3d/scripts/three-hooks.mjs', import.meta.url));
  const THREE = await import('../ui-drafts/3d/vendor/three.module.js');
  const { GLTFLoader } = await import('../ui-drafts/3d/vendor/addons/loaders/GLTFLoader.js');
  const { normalizeRoot } = await import('../ui-drafts/3d/js/normalize.js');
  const bytes = readFileSync(new URL('../ui-drafts/3d/models/placeholder-350z.glb', import.meta.url));
  const gltf = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  normalizeRoot(THREE, gltf.scene, { forwardAxis: '+x', upAxis: 'y', targetLength: 4.3 });
  gltf.scene.updateMatrixWorld(true);
  const hubs: Record<string, [number, number, number]> = {
    lf: [1.333, 0.368, -0.776],
    rf: [1.333, 0.368, 0.776],
    lr: [-1.3, 0.368, -0.776],
    rr: [-1.3, 0.368, 0.776],
  };
  const names: Record<string, string> = { lf: 'Wheel_0_1', rf: 'Wheel_0_0', lr: 'Wheel_1_1', rr: 'Wheel_1_0' };
  const doc = JSON.parse(readFileSync(new URL('../ui-drafts/3d/anchors.json', import.meta.url), 'utf8')) as {
    anchors: { part: string; position: [number, number, number] }[];
  };
  for (const [part, expected] of Object.entries(hubs)) {
    let node: { getWorldPosition: (v: { x: number; y: number; z: number }) => void } | null = null;
    gltf.scene.traverse((obj: { name?: string; getWorldPosition?: (v: unknown) => void }) => {
      if (obj.name === names[part]) node = obj as never;
    });
    assert.ok(node, names[part]);
    const world = new THREE.Vector3();
    node.getWorldPosition(world);
    assert.ok(world.distanceTo(new THREE.Vector3(...expected)) <= 0.1);
    assert.ok(part.endsWith('f') ? world.x > 0 : world.x < 0);
    assert.ok(part.startsWith('l') ? world.z < 0 : world.z > 0);
    for (const anchor of doc.anchors.filter((item) => item.part === part)) {
      const distance = world.distanceTo(new THREE.Vector3(...anchor.position));
      assert.ok(distance <= 0.1, `${part} anchor is ${distance.toFixed(3)} m from ${names[part]}`);
    }
  }
});

test('each anchor sits within 0.15 m of its named part', async () => {
  const { register } = await import('node:module');
  await register(new URL('../ui-drafts/3d/scripts/three-hooks.mjs', import.meta.url));
  const THREE = await import('../ui-drafts/3d/vendor/three.module.js');
  const { GLTFLoader } = await import('../ui-drafts/3d/vendor/addons/loaders/GLTFLoader.js');
  const { normalizeRoot } = await import('../ui-drafts/3d/js/normalize.js');
  const { dressGhost } = await import('../ui-drafts/3d/js/ghost.js');
  const bytes = readFileSync(new URL('../ui-drafts/3d/models/placeholder-350z.glb', import.meta.url));
  const gltf = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  normalizeRoot(THREE, gltf.scene, { forwardAxis: '+x', upAxis: 'y', targetLength: 4.3 });
  const dressed = dressGhost(THREE, gltf.scene, null, {});
  gltf.scene.updateMatrixWorld(true);
  const parts = new Map<string, { name: string }>();
  gltf.scene.traverse((obj: { name?: string }) => {
    if (obj.name?.startsWith('part-')) parts.set(obj.name.slice(5), obj);
  });
  const worldOf = (obj: { getWorldPosition: (v: { set: (x: number, y: number, z: number) => void }) => void }) => {
    const world = new THREE.Vector3();
    obj.getWorldPosition(world);
    return world;
  };
  for (const [part, anchor] of Object.entries(dressed.tags)) {
    const mesh = parts.get(part);
    assert.ok(mesh, `part-${part}`);
    const center = new THREE.Box3().setFromObject(mesh).getCenter(new THREE.Vector3());
    const world = worldOf(anchor as never);
    const distance = world.distanceTo(center);
    assert.ok(distance <= 0.15, `${part} anchor is ${distance.toFixed(3)} m from part-${part}`);
  }
  const at = (part: string) => worldOf(dressed.tags[part] as never);
  assert.ok(at('lf').z < 0 && at('lr').z < 0, 'left corners are -Z');
  assert.ok(at('rf').z > 0 && at('rr').z > 0, 'right corners are +Z');
  assert.ok(at('lf').x > 0 && at('rf').x > 0, 'front corners are +X');
  assert.ok(at('lr').x < 0 && at('rr').x < 0, 'rear corners are -X');
  assert.ok(at('rr').distanceTo(at('lr')) > 0.5, 'RR is not the left-rear wheel');
  assert.ok(at('tow-rear').x < at('rr').x, 'tow rear is behind the right-rear wheel');
  assert.ok(at('tow-rear').z > 0, 'tow rear is on the right');
});

test('no scan mesh or real livery is tracked under models/local', () => {
  const listed = execFileSync('git', ['ls-files', 'ui-drafts/3d/models/local'], { encoding: 'utf8' });
  const allowed = new Set([
    'ui-drafts/3d/models/local/.gitkeep',
    'ui-drafts/3d/models/local/README.md',
  ]);
  const extra = listed.split('\n').filter((path) => path && !allowed.has(path));
  assert.deepEqual(extra, []);
});
