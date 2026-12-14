import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { LUG_NUT_TORQUE_APPROVED_BY, LUG_NUT_TORQUE_APPROVED_ON, LUG_NUT_TORQUE_SOURCE } from '../src/provenance.ts';
import { PANEL_FOOTER, TORQUE_APPROVED_BY, TORQUE_APPROVED_ON, TORQUE_SOURCE } from '../ui-drafts/3d/js/view.js';

test('3D lug-nut source matches the seeded spec source byte for byte', () => {
  assert.equal(TORQUE_SOURCE, LUG_NUT_TORQUE_SOURCE);
  assert.equal(TORQUE_APPROVED_BY, LUG_NUT_TORQUE_APPROVED_BY);
  assert.equal(TORQUE_APPROVED_ON, LUG_NUT_TORQUE_APPROVED_ON);
  assert.equal(PANEL_FOOTER.some((line) => line === 'Proposed - not approved'), false);
  assert.ok(PANEL_FOOTER.some((line) => line.includes(LUG_NUT_TORQUE_APPROVED_BY) && line.includes(LUG_NUT_TORQUE_APPROVED_ON)));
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

test('no scan mesh or real livery is tracked under models/local', () => {
  const listed = execFileSync('git', ['ls-files', 'ui-drafts/3d/models/local'], { encoding: 'utf8' });
  const allowed = new Set([
    'ui-drafts/3d/models/local/.gitkeep',
    'ui-drafts/3d/models/local/README.md',
  ]);
  const extra = listed.split('\n').filter((path) => path && !allowed.has(path));
  assert.deepEqual(extra, []);
});
