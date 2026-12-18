// MapLibre RTL text plugin (Persian/Arabic map labels), bundled locally — no CDN.
// MapLibre's worker loads this as a classic script and waits (≤5 s) for registerRTLTextPlugin(). ICU shaping:
// @mapbox/mapbox-gl-rtl-text (BSD-2). Built as an IIFE worker chunk (vite.atlas.config.mjs → worker.format).
import { createRTL } from '@mapbox/mapbox-gl-rtl-text/rtl.js';
import wasmUrl from '@mapbox/mapbox-gl-rtl-text/mapbox-gl-rtl-text.wasm?url';

createRTL(fetch(wasmUrl)).then(rtl => self.registerRTLTextPlugin(rtl), e => console.warn('RTL text plugin', e));
