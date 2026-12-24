// The .websketch file format.
//
//   8 bytes   length of the header, as a little-endian unsigned integer
//   header    JSON, in UTF-8
//   data      the tiles, one after another
//
// The header looks like this:
//
//   {
//     "format": "websketch",
//     "version": 2,
//     "tileSize": 256,
//     "pixelFormat": "rgba8-premultiplied",
//     "encoding": "gzip",
//     "view": {"x": 0, "y": 0, "scale": 1},
//     "guides": {
//       "active": "line",
//       "settings": {"line": {"points": [{"x": 0, "y": 0}, {"x": 9, "y": 9}], "snap": true, "up": 0}}
//     },
//     "activeLayer": 0,
//     "layers": [{
//       "name": "Layer 1", "visible": true, "opacity": 1,
//       "tiles": [{"x": -1, "y": 0, "offsets": [0, 1234]}, {"x": 0, "y": 0, "color": [255, 0, 0, 255]}]
//     }],
//     "mask": {"visible": true, "inverted": false, "tiles": []}
//   }
//
// Layers are listed from the bottom up.  Tile (x, y) covers the pixels from
// (x * 256, y * 256).  Its offsets are where its data begins and ends, counted
// from the end of the header.  Once decompressed, that is 256 rows of 256
// pixels.  Places with no tile are empty.  A tile with a color instead has that
// color, premultiplied, in every pixel.
//
// The mask has tiles like a layer's, of which only the alpha matters; see newMask
// in engine.js.  Version 1 is the same, but without colors or a mask.
//
// The guides are described in guides.js, and the points of curves in
// bezier-path.js.  Older files don't have them.

import {gunzip, gzip} from './compress.js';
import {newLayer, newMask} from './engine.js';
import {validGuides} from './guides.js';
import {TILE_SIZE, tileKey} from './tiles.js';
import {MAX_SCALE, MIN_SCALE} from './view.js';

const FIXED = {
  format: 'websketch',
  version: 2,
  tileSize: TILE_SIZE,
  pixelFormat: 'rgba8-premultiplied',
  encoding: 'gzip',
};

export const TILE_BYTES = TILE_SIZE * TILE_SIZE * 4;

// How many tiles to move between the GPU and memory at once.
export const TILES_PER_BATCH = 32;

const MAX_HEADER_BYTES = 256 * 1024 * 1024;
const MAX_LAYERS = 1000;

export function* batches(list, size) {
  for (let i = 0; i < list.length; i += size) {
    yield list.slice(i, i + size);
  }
}

// writeSketch resolves to a Blob holding the engine's sketch as it is now, even
// if drawing continues meanwhile.
export function writeSketch(engine, view, guides) {
  const layers = engine.layers.map(({name, visible, opacity, tiles}) =>
    ({name, visible, opacity, tiles: Array.from(tiles.values())}));
  const activeLayer = engine.layers.indexOf(engine.activeLayer);
  const {visible, inverted} = engine.mask;
  const maskTiles = Array.from(engine.mask.tiles.values());
  const {x, y, scale} = view;
  const savedGuides = structuredClone(guides.toJSON());

  return engine.holdTiles(async () => {
    const data = [];
    let end = 0;
    const writeTiles = async all => {
      const tiles = all.filter(tile => tile.color).map(tile => ({x: tile.x, y: tile.y, color: tile.color}));
      for (const batch of batches(all.filter(tile => !tile.color), TILES_PER_BATCH)) {
        const compressed = await Promise.all((await engine.readTiles(batch)).map(gzip));
        batch.forEach((tile, i) => {
          const begin = end;
          end += compressed[i].length;
          tiles.push({x: tile.x, y: tile.y, offsets: [begin, end]});
        });
        // Blobs can be moved out of memory by the browser.
        data.push(new Blob(compressed));
      }
      return tiles;
    };
    const headerLayers = [];
    for (const layer of layers) {
      headerLayers.push({...layer, tiles: await writeTiles(layer.tiles)});
    }
    const mask = {visible, inverted, tiles: await writeTiles(maskTiles)};

    const header = new TextEncoder().encode(
        JSON.stringify({...FIXED, view: {x, y, scale}, guides: savedGuides, activeLayer, layers: headerLayers, mask}));
    const length = new DataView(new ArrayBuffer(8));
    length.setBigUint64(0, BigInt(header.length), true);
    return new Blob([length.buffer, header, ...data], {type: 'application/x-websketch'});
  });
}

// readHeader resolves to {header, dataStart}, having checked every field.
export async function readHeader(blob) {
  const require = (condition, what) => {
    if (!condition) {
      throw new Error('This isn’t a valid Websketch file: ' + what);
    }
  };
  require(blob.size >= 8, 'it is too short');
  const headerLength = Number(new DataView(await blob.slice(0, 8).arrayBuffer()).getBigUint64(0, true));
  require(headerLength <= Math.min(MAX_HEADER_BYTES, blob.size - 8), 'its header has an impossible length');
  let header;
  try {
    header = JSON.parse(await blob.slice(8, 8 + headerLength).text());
  } catch (err) {
    require(false, 'its header isn’t JSON');
  }
  require(header && header.format === FIXED.format, 'its header doesn’t say it is one');
  if (header.version !== 1 && header.version !== FIXED.version) {
    throw new Error(`This file uses version ${header.version} of the format, which this version of Websketch can’t read`);
  }
  for (const field of ['tileSize', 'pixelFormat', 'encoding']) {
    require(header[field] === FIXED[field], `unknown ${field}`);
  }

  const {view, guides, layers, activeLayer, mask} = header;
  require(view && Number.isFinite(view.x) && Number.isFinite(view.y) &&
          view.scale >= MIN_SCALE && view.scale <= MAX_SCALE, 'bad view');
  require(guides === undefined || validGuides(guides), 'bad guides');
  require(Array.isArray(layers) && layers.length >= 1 && layers.length <= MAX_LAYERS, 'bad list of layers');
  require(Number.isInteger(activeLayer) && activeLayer >= 0 && activeLayer < layers.length, 'bad active layer');

  const dataStart = 8 + headerLength;
  const dataLength = blob.size - dataStart;
  const checkTiles = tiles => {
    require(Array.isArray(tiles), 'bad list of tiles');
    const seen = new Set();
    for (const tile of tiles) {
      // Beyond this, pixel positions would no longer be exact.
      const inRange = n => Number.isInteger(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER / TILE_SIZE / 2;
      require(tile && inRange(tile.x) && inRange(tile.y), 'bad tile position');
      require(!seen.has(tileKey(tile.x, tile.y)), 'two tiles in the same place');
      seen.add(tileKey(tile.x, tile.y));
      if (tile.color !== undefined) {
        require(Array.isArray(tile.color) && tile.color.length === 4 &&
                tile.color.every(n => Number.isInteger(n) && n >= 0 && n <= tile.color[3]) && tile.color[3] <= 255,
                'bad tile color');
        continue;
      }
      const [begin, end] = Array.isArray(tile.offsets) ? tile.offsets : [];
      require(Number.isInteger(begin) && Number.isInteger(end) && begin >= 0 && begin < end && end <= dataLength,
              'a tile’s data is missing');
    }
  };
  for (const layer of layers) {
    require(layer && typeof layer.name === 'string' && typeof layer.visible === 'boolean' &&
            layer.opacity >= 0 && layer.opacity <= 1, 'bad layer');
    checkTiles(layer.tiles);
  }
  if (mask !== undefined) {
    require(mask && typeof mask.visible === 'boolean' && typeof mask.inverted === 'boolean', 'bad mask');
    checkTiles(mask.tiles);
  }
  return {header, dataStart};
}

// readSketch replaces the engine's sketch with the one in blob, and resolves to
// its {view, guides}, where guides may be undefined.  If it throws, the sketch is unchanged.
export async function readSketch(engine, blob) {
  const {header, dataStart} = await readHeader(blob);
  await loadSketch(engine, header, ({offsets: [begin, end]}) =>
    blob.slice(dataStart + begin, dataStart + end));
  return {view: header.view, guides: header.guides};
}

// loadSketch replaces the engine's sketch with one described as in a file's
// header.  getData resolves to a Blob of a tile's compressed pixels.
export async function loadSketch(engine, {layers, activeLayer, mask}, getData) {
  const loaded = layers.map(({name, visible, opacity}) => Object.assign(newLayer(name), {visible, opacity}));
  const loadedMask = newMask();
  if (mask) {
    Object.assign(loadedMask, {visible: mask.visible, inverted: mask.inverted});
  }
  try {
    for (const [layer, tiles] of [...loaded.map((each, i) => [each, layers[i].tiles]), [loadedMask, mask ? mask.tiles : []]]) {
      for (const batch of batches(tiles, TILES_PER_BATCH)) {
        const sources = await Promise.all(batch.map(async tile => ({
          x: tile.x,
          y: tile.y,
          id: tile.id,
          color: tile.color,
          pixels: tile.color ? null : await gunzip(await getData(tile), TILE_BYTES),
        })));
        for (const tile of engine.createTiles(sources)) {
          layer.tiles.set(tileKey(tile.x, tile.y), tile);
        }
      }
    }
  } catch (err) {
    engine.discardLayers([...loaded, loadedMask]);
    throw err;
  }
  engine.replaceSketch(loaded, loaded[activeLayer], loadedMask);
}
