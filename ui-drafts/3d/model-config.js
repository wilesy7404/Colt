// models/local/car.glb is gitignored. The page tries it first, then the
// processed placeholder, then the in-code coupe. Paint and anchors are chosen
// by name so a later model can add its own entry without code changes.
//
// Corner convention for the committed placeholder, checked from a front view:
// +X is the nose and +Y is up. Facing the nose, +Z is on the viewer's left,
// which is the car's right. The car's left is -Z.
// Wheel_0_1 is the left front, Wheel_0_0 the right front,
// Wheel_1_1 the left rear, Wheel_1_0 the right rear.

const materialDefaults = [
  { role: 'tire', test: 'tire|rubber' },
  { role: 'rim', test: 'rim|alloy' },
  { role: 'brake', test: 'brake|caliper|rotor|disc' },
  { role: 'glass', test: 'glass|window|windscreen|windshield' },
  { role: 'light', test: 'lamp|light|lens|reflector' },
  { role: 'plate', test: 'license|plate' },
  { role: 'paint', test: 'body|paint|carpaint' },
  { role: 'chrome', test: 'chrome|metal' },
  { role: 'plastic', test: 'plastic|matte|interior|mirror' },
];

const placeholderAnchors = [
  { part: 'lf', tag: true, names: ['^Wheel_0_1$'] },
  { part: 'lf', names: ['^Brake_Caliper_0_1$'] },
  { part: 'rf', tag: true, names: ['^Wheel_0_0$'] },
  { part: 'rf', names: ['^Brake_Caliper_0_0$'] },
  { part: 'lr', tag: true, names: ['^Wheel_1_1$'] },
  { part: 'lr', names: ['^Brake_Caliper_1_1$'] },
  { part: 'rr', tag: true, names: ['^Wheel_1_0$'] },
  { part: 'rr', names: ['^Brake_Caliper_1_0$'] },
];

export const modelConfig = {
  modelPath: 'models/local/car.glb',
  fallbackPath: 'models/placeholder-350z.glb',
  // The page always draws this shell. `shells.black` is unused by the UI.
  shell: 'silver',
  shells: {
    silver: { color: 0x8e949b, opacity: 0.3 },
    black: { color: 0x101010, opacity: 0.74 },
  },
  targetLength: 4.3,
  forwardAxis: '+x',
  upAxis: 'y',
  triangleBudget: 150000,
  materialMap: materialDefaults,
  anchorNames: placeholderAnchors,
  models: {
    'placeholder-350z.glb': {
      forwardAxis: '+x',
      upAxis: 'y',
      materialMap: materialDefaults,
      anchorNames: placeholderAnchors,
    },
    // The owner's later Sketchfab car is only ever models/local/car.glb.
    // Add its part-name patterns here when that file arrives. Until then the
    // defaults above are used, and a missing file falls through to the placeholder.
    'car.glb': {
      forwardAxis: '+x',
      upAxis: 'y',
      materialMap: materialDefaults,
      anchorNames: placeholderAnchors,
    },
  },
};

export function profileFor(fileName) {
  const named = (modelConfig.models && modelConfig.models[fileName]) || {};
  return {
    forwardAxis: named.forwardAxis || modelConfig.forwardAxis,
    upAxis: named.upAxis || modelConfig.upAxis,
    materialMap: named.materialMap || modelConfig.materialMap,
    anchorNames: named.anchorNames || modelConfig.anchorNames,
  };
}
