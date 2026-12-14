import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { LUG_NUT_TORQUE_SOURCE } from '../src/provenance.ts';
import { TORQUE_SOURCE } from '../ui-drafts/3d/js/view.js';

test('3D lug-nut source matches the seeded spec source byte for byte', () => {
  assert.equal(TORQUE_SOURCE, LUG_NUT_TORQUE_SOURCE);
});

test('no scan mesh is tracked under models/local', () => {
  const listed = execFileSync('git', ['ls-files', 'ui-drafts/3d/models/local'], { encoding: 'utf8' });
  const banned = listed.split('\n').filter((path) => /\.(glb|gltf|obj|ply|usdz)$/i.test(path));
  assert.deepEqual(banned, []);
});
