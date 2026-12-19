// Cinematic Earth for the 3D globe (globe.gl / three): NASA Blue Marble day texture, relief bump, shiny oceans,
// a directional sun, a slow cloud layer and a quiet star field. Textures are self-hosted in /atlas-app/earth/
// (built by scripts/atlas-earth-assets.py). Everything here is disposed with the globe.
import { MeshPhongMaterial, Mesh, SphereGeometry, TextureLoader, SRGBColorSpace, Color, AmbientLight, DirectionalLight, HemisphereLight,
  BufferGeometry, Float32BufferAttribute, Points, PointsMaterial, AdditiveBlending } from 'three';
import { earthQuality } from './quality.js';

const ROOT = '/atlas-app/earth/';

export function createCinematicEarth(globe, { reducedMotion = false } = {}) {
  const q = earthQuality();
  const renderer = globe.renderer();
  renderer.setPixelRatio(q.pixelRatio);
  const loader = new TextureLoader(), textures = [];
  const load = (name, color) => {
    const tx = loader.load(ROOT + name, undefined, undefined, () => {});
    if (color) tx.colorSpace = SRGBColorSpace;
    tx.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    textures.push(tx); return tx;
  };

  // the Earth itself: day colour, relief and glossy water only
  const material = new MeshPhongMaterial({ color: new Color('#ffffff'), map: load(`day-${q.texture}.webp`, true), bumpMap: load('bump-2k.webp'), bumpScale: 4,
    specularMap: load('water-2k.webp'), specular: new Color('#3d5f80'), shininess: 16 });
  globe.globeMaterial(material).showAtmosphere(true).atmosphereColor('#65baff').atmosphereAltitude(0.13);

  // a warm sun from the upper right, a cool sky fill and a little ambient so the night side is not black
  const sun = new DirectionalLight('#fff1dc', 2.4); sun.position.set(350, 180, 240);
  globe.lights([new AmbientLight('#afcaff', 0.55), new HemisphereLight('#a8d4ff', '#07121f', 0.4), sun]);

  const scene = globe.scene(), radius = globe.getGlobeRadius(), disposers = [];

  // clouds: the greyscale map drives transparency over a white sphere just above the ground
  let clouds = null;
  if (q.clouds) {
    const geo = new SphereGeometry(radius * 1.006, q.segments, q.segments);
    const mat = new MeshPhongMaterial({ color: '#ffffff', alphaMap: load('clouds-2k.webp'), transparent: true, opacity: 0.55, depthWrite: false, shininess: 0 });
    clouds = new Mesh(geo, mat); clouds.renderOrder = 1; scene.add(clouds);
    disposers.push(() => { scene.remove(clouds); geo.dispose(); mat.dispose(); });
  }

  // stars: a few thousand faint points on a far sphere (seeded, so every visit looks the same)
  {
    let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const pos = [], col = [], tones = ['#ffffff', '#d9eaff', '#a8cbff', '#fff0d2'].map(h => new Color(h));
    for (let n = 0; n < q.stars; n++) {
      const th = rnd() * Math.PI * 2, z = rnd() * 2 - 1, r = Math.sqrt(1 - z * z), R = 1400 + rnd() * 400;
      pos.push(R * r * Math.cos(th), R * z, R * r * Math.sin(th));
      const c = tones[Math.floor(rnd() * tones.length)].clone().multiplyScalar(0.18 + rnd() ** 3 * 0.8);
      col.push(c.r, c.g, c.b);
    }
    const geo = new BufferGeometry();
    geo.setAttribute('position', new Float32BufferAttribute(pos, 3)); geo.setAttribute('color', new Float32BufferAttribute(col, 3));
    const mat = new PointsMaterial({ size: 1.2, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.75, depthWrite: false, blending: AdditiveBlending });
    const stars = new Points(geo, mat); scene.add(stars);
    disposers.push(() => { scene.remove(stars); geo.dispose(); mat.dispose(); });
  }

  // clouds drift on their own clock, and only while the globe is animating
  let raf = 0, prev = 0;
  const frame = now => { const dt = prev ? Math.min(64, now - prev) : 0; prev = now; if (clouds) clouds.rotation.y += dt * 0.0000085; raf = requestAnimationFrame(frame); };
  const resume = () => { if (raf || reducedMotion || !clouds) return; prev = 0; raf = requestAnimationFrame(frame); };
  const pause = () => { cancelAnimationFrame(raf); raf = 0; };
  resume();

  return {
    pause, resume,
    dispose() { pause(); disposers.forEach(d => d()); material.dispose(); textures.forEach(tx => tx.dispose()); },
  };
}
