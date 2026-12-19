// a rough device tier (memory, cores, data saver) — sets render resolution and how much decoration we draw
export function earthQuality() {
  const nav = typeof navigator === 'undefined' ? {} : navigator;
  const mem = nav.deviceMemory || 4, cores = nav.hardwareConcurrency || 4, dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  if (nav.connection?.saveData || mem <= 2 || cores <= 2) return { name: 'low', pixelRatio: 1, texture: '2k', stars: 500, clouds: false, segments: 48 };
  if (coarse || mem <= 4 || cores <= 4) return { name: 'medium', pixelRatio: Math.min(dpr, 1.5), texture: '2k', stars: 1200, clouds: true, segments: 64 };
  return { name: 'high', pixelRatio: Math.min(dpr, 2), texture: '4k', stars: 2400, clouds: true, segments: 96 };
}
