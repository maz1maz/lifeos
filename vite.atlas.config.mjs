import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import fs from 'node:fs';

// My Atlas public site (/atlas…). A separate, small bundle: anonymous visitors never download LifeOS code.
// Output: public/atlas-app/ (gitignored, rebuilt by `npm run build:today` and therefore by `npm run deploy`).
// The Worker serves public/atlas-app/index.html for every /atlas path (cloudflare/worker.js → atlasShell).
const FLAGS = resolve('node_modules/country-flag-icons/3x2');

// country-flag-icons (MIT) as static SVG files: emoji flags do not render on Windows
function flags() {
  return {
    name: 'atlas-flags',
    generateBundle() {
      for (const f of fs.readdirSync(FLAGS)) if (/^[A-Z]{2}\.svg$/.test(f)) this.emitFile({ type: 'asset', fileName: 'flags/' + f, source: fs.readFileSync(resolve(FLAGS, f)) });
    },
  };
}

// NASA Blue Marble tiles and globe textures (built once by scripts/atlas-earth-assets.py)
const EARTH = resolve('src/atlas/earth-assets');
function earth() {
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(resolve(d, e.name)) : [resolve(d, e.name)]);
  return {
    name: 'atlas-earth',
    generateBundle() {
      for (const f of walk(EARTH)) if (f.endsWith('.webp')) this.emitFile({ type: 'asset', fileName: 'earth/' + f.slice(EARTH.length + 1).replace(/\\/g, '/'), source: fs.readFileSync(f) });
    },
  };
}

const STUB = resolve('src/atlas/globe-stubs.js');

export default defineConfig({
  resolve: { alias: [{ find: /^three\/(webgpu|tsl)$/, replacement: STUB }, { find: /^h3-js$/, replacement: STUB }] },
  root: 'src/atlas',
  publicDir: false,
  base: '/atlas-app/',
  plugins: [react(), flags(), earth()],
  worker: { format: 'iife' }, // MapLibre loads src/atlas/rtl-plugin.js as a classic script
  build: {
    outDir: '../../public/atlas-app',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1400,
    rollupOptions: { input: { index: resolve('src/atlas/index.html') } },
  },
});
