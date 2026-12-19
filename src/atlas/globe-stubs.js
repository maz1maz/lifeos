// three-globe ships WebGPU heatmaps (three/webgpu, three/tsl) and H3 hex-bin layers (h3-js). The atlas uses neither,
// so the build aliases them here (vite.atlas.config.mjs) — about 1.5 MB less JavaScript for the globe.
// Every export throws if a layer that needs it is ever switched on, instead of failing silently.
const off = name => function () { throw new Error(`My Atlas: ${name} is not bundled (see src/atlas/globe-stubs.js)`); };
export const WebGPURenderer = off('WebGPURenderer');
export const StorageInstancedBufferAttribute = off('StorageInstancedBufferAttribute');
export const latLngToCell = off('h3-js'), cellToLatLng = off('h3-js'), cellToBoundary = off('h3-js'), polygonToCells = off('h3-js');
export default {};
