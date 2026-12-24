// Filling an enclosed area with a color.
//
// The area is whatever looks the same as where the pen was put down, on all layers
// together.  Only the engine's target layer changes.  When that is the mask, an area
// enclosed by the mask's own marks comes first, whatever the layers show there.

import {TILE_SIZE, tileKey} from './tiles.js';

// How different a pixel can be from the first one and still belong to the area, in
// any of red, green and blue, from 0 to 255.
const TOLERANCE = 32;

// How far to go into the soft edges of the lines around the area, in pixels.
const EDGE = 3;

// How far to look for the middle of a line from its soft edge, in pixels.
const LINE_REACH = 2;

// Tiles to read from the GPU at once.
const BATCH = 16;

// Each detailed tile, meaning one that isn't all the same, takes about half a
// megabyte while filling.  Plain ones take hardly anything.
const MAX_DETAILED = 1000;
const MAX_PLACES = 200000;

const PIXELS = TILE_SIZE * TILE_SIZE;

// What a pixel is.
const AREA = 1;
const RIM = 2;

const SIDES = [[-1, 0], [1, 0], [0, -1], [0, 1]];

const all = (from, step) => Array.from({length: TILE_SIZE}, (_, i) => from + i * step);
// The pixels along the side of a tile that touches its neighbor on each of SIDES,
// counted in the neighbor.
const ACROSS = [all(TILE_SIZE - 1, TILE_SIZE), all(0, TILE_SIZE), all(PIXELS - TILE_SIZE, 1), all(0, 1)];

// fill colors the area around a position, and resolves to whether anything
// changed.  color is three numbers from 0 to 1.  It throws an Error whose message is
// for the user if it can't.  The sketch must not change meanwhile.
export async function fill(engine, x, y, color, opacity) {
  const visible = engine.layers.filter(layer => layer.visible);
  const {places, detailed} = engine.editingMask && await findArea(engine, [], x, y).catch(ignoreOpen) ||
      await findArea(engine, visible, x, y);
  addRim(places, detailed);
  const made = [];
  try {
    await paint(engine, places, x, y, color, opacity, made);
  } catch (err) {
    made.forEach(([, tile]) => tile && engine.releaseTile(tile));
    throw err;
  }
  return engine.replaceTiles(engine.target, made);
}

class OpenAreaError extends Error {}

function ignoreOpen(err) {
  if (!(err instanceof OpenAreaError)) {
    throw err;
  }
  return null;
}

const placeOf = (x, y) => ({x: Math.floor(x / TILE_SIZE), y: Math.floor(y / TILE_SIZE)});
const pixelOf = (x, y, place) =>
  (Math.floor(y) - place.y * TILE_SIZE) * TILE_SIZE + Math.floor(x) - place.x * TILE_SIZE;

// difference returns the largest difference between channels of two pixels, which
// are at positions i and j of arrays.
function difference(a, i, b, j, channels) {
  let most = 0;
  for (let c = 0; c < channels; c++) {
    most = Math.max(most, Math.abs(a[i + c] - b[j + c]));
  }
  return most;
}

// isPlain returns whether pixels are all the same.
function isPlain(pixels) {
  const words = new Uint32Array(pixels.buffer, pixels.byteOffset, PIXELS);
  return words.every(word => word === words[0]);
}

// extent returns the range of tiles that anything can be seen in.
function extent(layers) {
  const range = {x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity};
  for (const layer of layers) {
    for (const {x, y} of layer.tiles.values()) {
      range.x0 = Math.min(range.x0, x);
      range.y0 = Math.min(range.y0, y);
      range.x1 = Math.max(range.x1, x);
      range.y1 = Math.max(range.y1, y);
    }
  }
  return range;
}

// plainColor returns the opaque color of a place where every layer is empty or
// solid, or null for other places.
function plainColor(layers, key) {
  let color = [255, 255, 255];
  for (const {tiles, opacity} of layers) {
    const tile = tiles.get(key);
    if (tile && !tile.color) {
      return null;
    }
    if (tile) {
      const left = 1 - tile.color[3] / 255 * opacity;
      color = color.map((n, i) => tile.color[i] * opacity + n * left);
    }
  }
  return color;
}

// findArea resolves to the places that the area touches on some layers, by tileKey, and a list of
// the detailed ones.  A place is {x, y, whole, contrast, state}.  whole is whether
// the area covers it completely.  Detailed ones have arrays: contrast is how
// different each pixel is from the first one, and state is AREA for those in the area.
async function findArea(engine, layers, startX, startY) {
  // The marks already on the mask also count when adding to it.
  const mask = engine.editingMask ? engine.mask : null;
  const {x0, y0, x1, y1} = extent(mask ? [...layers, mask] : layers);
  const places = new Map();
  const detailed = [];
  const start = placeOf(startX, startY);
  let first = null;  // The color of the first pixel.
  // Places to go to, with the pixels to try there.
  const waiting = new Map([[tileKey(start.x, start.y), {...start, from: [[pixelOf(startX, startY, start)]]}]]);

  const go = (x, y, pixels) => {
    const key = tileKey(x, y);
    const place = places.get(key);
    if (place && !place.state) {
      return;  // Plain places are dealt with at once.
    }
    if (!waiting.has(key)) {
      waiting.set(key, {x, y, from: []});
    }
    waiting.get(key).from.push(pixels);
  };

  while (waiting.size > 0) {
    const batch = [];
    for (const entry of waiting) {
      batch.push(entry);
      if (batch.length === BATCH) {
        break;
      }
    }
    batch.forEach(([key]) => waiting.delete(key));

    const unread = [];
    for (const [key, {x, y}] of batch) {
      if (places.has(key)) {
        continue;
      }
      // Whatever is enclosed is inside the extent, so this leads to nowhere.
      if (x < x0 || x > x1 || y < y0 || y > y1) {
        throw new OpenAreaError('This area isn’t closed, so filling it would never end. ' +
                                'Look for a gap in the lines around it.');
      }
      if (places.size >= MAX_PLACES) {
        throw new Error('This area is too big to fill.');
      }
      const color = mask && mask.tiles.has(key) ? null : plainColor(layers, key);
      places.set(key, {x, y, whole: false, contrast: null, state: null});
      if (color) {
        first = first || color;
        places.get(key).whole = difference(color, 0, first, 0, 3) <= TOLERANCE;
      } else {
        unread.push([key, {x, y}]);
      }
    }
    if (unread.length > 0) {
      const read = await engine.readPlaces(unread.map(([, at]) => at), layers, Boolean(mask));
      unread.forEach(([key], i) => {
        const pixels = read[i];
        const place = places.get(key);
        if (!first) {
          const at = 4 * waitingPixel(batch, key);
          first = Array.from(pixels.subarray(at, at + 3));
        }
        if (isPlain(pixels)) {
          place.whole = difference(pixels, 0, first, 0, 3) <= TOLERANCE;
          return;
        }
        if (detailed.length >= MAX_DETAILED) {
          throw new Error('This area is too detailed to fill.');
        }
        place.contrast = new Uint8Array(PIXELS);
        for (let p = 0; p < PIXELS; p++) {
          place.contrast[p] = Math.round(difference(pixels, 4 * p, first, 0, 3));
        }
        place.state = new Uint8Array(PIXELS);
        detailed.push(place);
      });
    }

    for (const [key, {x, y, from}] of batch) {
      const place = places.get(key);
      if (place.state) {
        spread(place, from).forEach((pixels, side) =>
          pixels.length > 0 && go(x + SIDES[side][0], y + SIDES[side][1], pixels));
      } else if (place.whole) {
        SIDES.forEach(([dx, dy], side) => go(x + dx, y + dy, ACROSS[side]));
      }
    }
  }
  return {places, detailed};
}

const waitingPixel = (batch, key) => batch.find(([each]) => each === key)[1].from[0][0];

// spread adds everything that can be reached inside a detailed place to the area.
// It returns the pixels to try next in the neighbor on each of SIDES.
function spread({contrast, state}, from) {
  const next = [[], [], [], []];
  const stack = [];
  const visit = p => {
    if (state[p] === 0 && contrast[p] <= TOLERANCE) {
      state[p] = AREA;
      stack.push(p);
    }
  };
  for (const pixels of from) {
    pixels.forEach(visit);
  }
  while (stack.length > 0) {
    const p = stack.pop();
    const x = p % TILE_SIZE;
    x > 0 ? visit(p - 1) : next[0].push(p + TILE_SIZE - 1);
    x < TILE_SIZE - 1 ? visit(p + 1) : next[1].push(p - TILE_SIZE + 1);
    p >= TILE_SIZE ? visit(p - TILE_SIZE) : next[2].push(p + PIXELS - TILE_SIZE);
    p < PIXELS - TILE_SIZE ? visit(p + TILE_SIZE) : next[3].push(p - PIXELS + TILE_SIZE);
  }
  return next;
}

// addRim marks pixels just outside the area as RIM, going up the soft edges of
// lines but not across their middles.
function addRim(places, detailed) {
  // around calls fn with the detailed place and pixel on each side of a pixel.
  const around = (place, p, fn) => {
    const x = p % TILE_SIZE;
    const y = (p - x) / TILE_SIZE;
    for (const [dx, dy] of SIDES) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx >= 0 && nx < TILE_SIZE && ny >= 0 && ny < TILE_SIZE) {
        fn(place, ny * TILE_SIZE + nx);
      } else {
        const other = places.get(tileKey(place.x + dx, place.y + dy));
        if (other) {
          fn(other, (ny + TILE_SIZE) % TILE_SIZE * TILE_SIZE + (nx + TILE_SIZE) % TILE_SIZE);
        }
      }
    }
  };

  let edge = [];
  for (const place of detailed) {
    for (let p = 0; p < PIXELS; p++) {
      if (place.state[p] !== 0) {
        continue;
      }
      let touches = false;
      around(place, p, (other, q) => {
        touches = touches || (other.state ? other.state[q] === AREA : other.whole);
      });
      if (touches) {
        edge.push([place, p]);
      }
    }
  }
  for (let i = 1; edge.length > 0; i++) {
    edge.forEach(([place, p]) => {
      place.state[p] = RIM;
    });
    if (i === EDGE) {
      return;
    }
    const next = [];
    for (const [place, p] of edge) {
      around(place, p, (other, q) => {
        if (other.state && other.state[q] === 0 && other.contrast[q] > place.contrast[p]) {
          next.push([other, q]);
        }
      });
    }
    edge = next;
  }
}

// paint makes the new tiles, and adds them to made as [key, tile].
async function paint(engine, places, startX, startY, color, opacity, made) {
  const {target, mask} = engine;
  const protection = engine.protection();
  const ink = [...color, 1].map(n => 255 * n);

  const touched = Array.from(places).filter(([, {whole, state}]) => whole || (state && state.some(s => s !== 0)));
  // The pixels of the target's detailed tiles.  Others are missing.
  const pixelsOf = await readDetailed(engine, touched.map(([key]) => target.tiles.get(key)));
  const isProtected = protection > 0 ?
      await readDetailed(engine, touched.map(([key]) => mask.tiles.get(key))) : new Map();

  const EMPTY = [0, 0, 0, 0];
  const start = placeOf(startX, startY);
  const startKey = tileKey(start.x, start.y);
  const startTile = target.tiles.get(startKey);
  const startPixel = 4 * pixelOf(startX, startY, start);
  // What the layer's color was where the pen was put down, and what it becomes.
  const old = !startTile ? EMPTY : startTile.color ||
      Array.from(pixelsOf.get(startTile).subarray(startPixel, startPixel + 4));
  const over = (was, i) => was * (1 - opacity) + ink[i] * opacity;
  const fresh = old.map(over);

  // solidAt returns the only color that a layer has in a place, or null.
  const solidAt = (layer, key) => {
    const tile = layer.tiles.get(key);
    return tile ? tile.color : EMPTY;
  };
  // openness is how much of a stroke gets through the mask.
  const openness = alpha => protection === 0 ? 1 : protection === 1 ? 1 - alpha / 255 : alpha / 255;

  for (let i = 0; i < touched.length; i++) {
    const [key, place] = touched[i];
    const {x, y, whole, state} = place;
    const before = solidAt(target, key);
    const maskColor = solidAt(mask, key);
    if (protection > 0 && maskColor && openness(maskColor[3]) === 0) {
      continue;
    }

    if (whole && before && (maskColor || protection === 0)) {
      const open = maskColor && protection > 0 ? openness(maskColor[3]) : 1;
      const after = before.map((was, c) => Math.round(was + (over(was, c) - was) * open));
      if (after.join() !== before.join()) {
        made.push([key, after[3] === 0 ? null : engine.solidTile(x, y, after)]);
      }
      continue;
    }

    const source = pixelsOf.get(target.tiles.get(key));
    const maskPixels = isProtected.get(mask.tiles.get(key));
    const pixels = new Uint8Array(PIXELS * 4);
    if (source) {
      pixels.set(source);
    } else if (before[3] > 0) {
      for (let p = 0; p < PIXELS; p++) {
        pixels.set(before, 4 * p);
      }
    }
    const was = pixels.slice();
    let changed = false;
    // lineContrast returns how different the middle of a line near a pixel is from
    // the old color.
    const lineContrast = p => {
      const px = p % TILE_SIZE;
      const py = (p - px) / TILE_SIZE;
      let most = 0;
      for (let ny = py - LINE_REACH; ny <= py + LINE_REACH; ny++) {
        for (let nx = px - LINE_REACH; nx <= px + LINE_REACH; nx++) {
          let near = was;
          if (nx < 0 || ny < 0 || nx >= TILE_SIZE || ny >= TILE_SIZE) {
            const next = tileKey(x + Math.floor(nx / TILE_SIZE), y + Math.floor(ny / TILE_SIZE));
            near = pixelsOf.get(target.tiles.get(next));
          }
          if (near) {
            const q = (ny + TILE_SIZE) % TILE_SIZE * TILE_SIZE + (nx + TILE_SIZE) % TILE_SIZE;
            most = Math.max(most, difference(near, 4 * q, old, 0, 4));
          }
        }
      }
      return most;
    };

    for (let p = 0; p < PIXELS; p++) {
      if (!whole && state[p] === 0) {
        continue;
      }
      const at = 4 * p;
      const open = protection === 0 ? 1 : openness(maskPixels ? maskPixels[at + 3] : maskColor[3]);
      const contrast = difference(was, at, old, 0, 4);
      // At the soft edge of a line on this layer, only the part of the pixel that
      // isn't line takes the new color.
      const line = contrast > 0 ? lineContrast(p) : 0;
      const share = line > TOLERANCE ? contrast / line : 0;
      const alpha = share > 0 ? was[at + 3] + (fresh[3] - old[3]) * (1 - share) : over(was[at + 3], 3);
      const newAlpha = Math.min(255, Math.max(0, was[at + 3] + (alpha - was[at + 3]) * open));
      for (let c = 0; c < 4; c++) {
        const n = was[at + c];
        const after = share > 0 ? n + (fresh[c] - old[c]) * (1 - share) : over(n, c);
        pixels[at + c] = Math.round(Math.min(newAlpha, Math.max(0, n + (after - n) * open)));
        changed = changed || pixels[at + c] !== n;
      }
    }
    if (changed) {
      const solid = isPlain(pixels) ? Array.from(pixels.subarray(0, 4)) : null;
      made.push([key, solid && solid[3] === 0 ? null : engine.createTiles([{x, y, pixels, color: solid}])[0]]);
      if (made.length % BATCH === 0) {
        await new Promise(resolve => setTimeout(resolve));  // Let the page respond.
      }
    }
  }
}

// readDetailed resolves to the pixels of those tiles that aren't solid.
async function readDetailed(engine, tiles) {
  const list = tiles.filter(tile => tile && !tile.color);
  const pixels = new Map();
  for (let i = 0; i < list.length; i += BATCH) {
    const batch = list.slice(i, i + BATCH);
    (await engine.readTiles(batch)).forEach((each, j) => pixels.set(batch[j], each));
  }
  return pixels;
}
