// Exporting part of the sketch as a JPEG.

import {View} from './view.js';

// Limits on the size of the picture, in pixels.  JPEG itself allows sides up to
// 65535, but browsers' canvases don't.
const MAX_SIDE = 16384;
const MAX_PIXELS = 100e6;

const CHUNK = 2048;

// exportSize returns the size in pixels of the picture of a world rectangle,
// and an error message if it can't be exported.
export function exportSize(rect, scale) {
  const width = Math.max(1, Math.round(rect.width * scale));
  const height = Math.max(1, Math.round(rect.height * scale));
  let error = '';
  if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
    error = `That’s too big. Pictures can be up to ${MAX_SIDE} pixels on a side, and ${MAX_PIXELS / 1e6} megapixels.`;
  }
  return {width, height, error};
}

// renderRegion resolves to an OffscreenCanvas showing a world rectangle.  It is
// drawn in chunks, since GPU textures can't be as large as the picture.
export async function renderRegion(engine, rect, scale) {
  const {width, height, error} = exportSize(rect, scale);
  if (error) {
    throw new Error(error);
  }
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  // Whole pixels, so that the chunks line up.
  const left = Math.round(rect.x * scale);
  const top = Math.round(rect.y * scale);
  for (let y = 0; y < height; y += CHUNK) {
    for (let x = 0; x < width; x += CHUNK) {
      const view = new View();
      view.scale = scale;
      view.x = (left + x) / scale;
      view.y = (top + y) / scale;
      const pixels = await engine.readView(CHUNK, CHUNK, view);
      context.putImageData(new ImageData(pixels, CHUNK, CHUNK), x, y);
    }
  }
  return canvas;
}

export async function exportJPEG(engine, rect, scale, quality) {
  const canvas = await renderRegion(engine, rect, scale);
  return canvas.convertToBlob({type: 'image/jpeg', quality});
}
