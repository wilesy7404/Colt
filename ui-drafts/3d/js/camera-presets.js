// Preset cameras only. Drag, pinch, and wheel zoom stay off.
export const cameraPresets = {
  allowOrbit: false,
  glideMs: 750,
  views: [
    { id: 'side', label: 'Side', azimuth: 90, elevation: 8 },
    { id: 'front', label: 'Front', azimuth: 0, elevation: 10 },
    { id: 'rear', label: 'Rear', azimuth: 180, elevation: 12 },
    { id: 'under', label: 'Underneath', azimuth: 70, elevation: -62 },
    { id: 'top', label: 'Top', azimuth: 18, elevation: 82 },
    { id: 'iso', label: 'Iso', azimuth: 36, elevation: 30 },
  ],
};

export function presetById(id) {
  return cameraPresets.views.find((view) => view.id === id) || cameraPresets.views.find((view) => view.id === 'iso');
}
