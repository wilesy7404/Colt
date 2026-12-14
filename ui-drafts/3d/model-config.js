// First path is the real scan, which is gitignored. If it is missing, the
// page loads the placeholder GLB. Polycam glTF is Y-up; -Z is the glTF forward.
export const modelConfig = {
  modelPath: 'models/local/car.glb',
  fallbackPath: 'models/placeholder-350z.glb',
  targetLength: 4.3,
  forwardAxis: '-z',
  upAxis: 'y',
  triangleBudget: 150000,
};
