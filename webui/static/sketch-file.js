// The .websketch file format.
//
//   8 bytes   length of the header, as a little-endian unsigned integer
//   header    JSON, in UTF-8
//   data      the tiles and reference images, one after another
//
// The header looks like this:
//
//   {
//     "format": "websketch",
//     "version": 4,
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
//     "mask": {"visible": true, "inverted": false, "tiles": []},
//     "timeline": {"frames": [0, 4], "active": 1, "onion": {"previous": true, "next": false}},
//     "images": [{"x": 0, "y": 0, "width": 40, "height": 30, "opacity": 1, "type": "image/webp", "offsets": [1234, 2345]}]
//   }
//
// Layers are listed from the bottom up.  Tile (x, y) covers the pixels from
// (x * 256, y * 256).  Its offsets are where its data begins and ends, counted
// from the end of the header.  Once decompressed, that is 256 rows of 256
// pixels.  Places with no tile are empty.  A tile with a color instead has that
// color, premultiplied, in every pixel.
//
// The mask has tiles like a layer's, of which only the alpha matters; see newMask
// in engine.js.
//
// The timeline lists the places of its frames, in order.  Animated layers have
// "drawings" instead of "tiles", which is a list of tiles for each frame.
//
// The images are what to draw from; see references.js.  The data of each is a
// picture file of that type.
//
// Version 3 is the same, but without images.  Version 2 has no timeline either, and
// version 1 no colors or mask.
//
// The guides are described in guides.js, and the points of curves in
// bezier-path.js.  Older files don't have them.

import {gunzip, gzip} from './compress.js';
import {newFrame, newLayer, newMask, newTimeline, validPlace} from './engine.js';
import {validGuides} from './guides.js';
import {IMAGE_TYPES, openPicture} from './references.js';
import {TILE_SIZE, tileKey} from './tiles.js';
import {MAX_SCALE, MIN_SCALE} from './view.js';

const FIXED = {
  format: 'websketch',
  version: 4,
  tileSize: TILE_SIZE,
  pixelFormat: 'rgba8-premultiplied',
  encoding: 'gzip',
};

export const TILE_BYTES = TILE_SIZE * TILE_SIZE * 4;

// How many tiles to move between the GPU and memory at once.
export const TILES_PER_BATCH = 32;

const MAX_HEADER_BYTES = 256 * 1024 * 1024;
const MAX_LAYERS = 1000;
const MAX_IMAGES = 1000;

export function* batches(list, size) {
  for (let i = 0; i < list.length; i += size) {
    yield list.slice(i, i + size);
  }
}

// describeLayers returns the engine's layers as in the header, with describe(tiles)
// for each Map of tiles.
export function describeLayers(engine, describe) {
  return engine.layers.map(({name, visible, opacity, tiles, drawings}) =>
    drawings ? {name, visible, opacity, drawings: engine.frames.map(({id}) => describe(drawings.get(id)))} :
      {name, visible, opacity, tiles: describe(tiles)});
}

export function describeTimeline(engine) {
  return {frames: engine.frames.map(({at}) => at), active: engine.frameIndex(), onion: {...engine.onion}};
}

export function describeImage({x, y, width, height, opacity, blob}) {
  return {x, y, width, height, opacity, type: blob.type};
}

// writeSketch resolves to a Blob holding the engine's sketch as it is now, even
// if drawing continues meanwhile.
export function writeSketch(engine, view, guides, images = []) {
  const layers = describeLayers(engine, tiles => Array.from(tiles.values()));
  const timeline = describeTimeline(engine);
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
      if (layer.drawings) {
        const drawings = [];
        for (const drawing of layer.drawings) {
          drawings.push(await writeTiles(drawing));
        }
        headerLayers.push({...layer, drawings});
      } else {
        headerLayers.push({...layer, tiles: await writeTiles(layer.tiles)});
      }
    }
    const mask = {visible, inverted, tiles: await writeTiles(maskTiles)};
    const headerImages = images.map(image => {
      const begin = end;
      end += image.blob.size;
      data.push(image.blob);
      return {...describeImage(image), offsets: [begin, end]};
    });

    const header = new TextEncoder().encode(
        JSON.stringify({...FIXED, view: {x, y, scale}, guides: savedGuides, activeLayer, layers: headerLayers, mask,
                        timeline, images: headerImages}));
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
  if (![1, 2, 3, FIXED.version].includes(header.version)) {
    throw new Error(`This file uses version ${header.version} of the format, which this version of Websketch can’t read`);
  }
  for (const field of ['tileSize', 'pixelFormat', 'encoding']) {
    require(header[field] === FIXED[field], `unknown ${field}`);
  }

  const {view, guides, layers, activeLayer, mask, timeline, images} = header;
  require(view && Number.isFinite(view.x) && Number.isFinite(view.y) &&
          view.scale >= MIN_SCALE && view.scale <= MAX_SCALE, 'bad view');
  require(guides === undefined || validGuides(guides), 'bad guides');
  require(Array.isArray(layers) && layers.length >= 1 && layers.length <= MAX_LAYERS, 'bad list of layers');
  require(Number.isInteger(activeLayer) && activeLayer >= 0 && activeLayer < layers.length, 'bad active layer');

  const dataStart = 8 + headerLength;
  const dataLength = blob.size - dataStart;
  const checkOffsets = (offsets, what) => {
    const [begin, end] = Array.isArray(offsets) ? offsets : [];
    require(Number.isInteger(begin) && Number.isInteger(end) && begin >= 0 && begin < end && end <= dataLength,
            `${what}’s data is missing`);
  };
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
      checkOffsets(tile.offsets, 'a tile');
    }
  };
  if (timeline !== undefined) {
    const {frames, active, onion} = timeline || {};
    require(Array.isArray(frames) && frames.length > 0 && frames.every(validPlace) &&
            frames.every((at, i) => i === 0 || at > frames[i - 1]) &&
            Number.isInteger(active) && active >= 0 && active < frames.length &&
            onion && typeof onion.previous === 'boolean' && typeof onion.next === 'boolean', 'bad timeline');
  }
  for (const layer of layers) {
    require(layer && typeof layer.name === 'string' && typeof layer.visible === 'boolean' &&
            layer.opacity >= 0 && layer.opacity <= 1, 'bad layer');
    if (layer.drawings !== undefined) {
      require(timeline && Array.isArray(layer.drawings) && layer.drawings.length === timeline.frames.length,
              'bad drawings');
      layer.drawings.forEach(checkTiles);
    } else {
      checkTiles(layer.tiles);
    }
  }
  if (mask !== undefined) {
    require(mask && typeof mask.visible === 'boolean' && typeof mask.inverted === 'boolean', 'bad mask');
    checkTiles(mask.tiles);
  }
  if (images !== undefined) {
    require(Array.isArray(images) && images.length <= MAX_IMAGES, 'bad list of images');
    for (const image of images) {
      require(image && Number.isFinite(image.x) && Number.isFinite(image.y) &&
              Number.isFinite(image.width) && Number.isFinite(image.height) && image.width > 0 && image.height > 0 &&
              image.opacity >= 0 && image.opacity <= 1 && IMAGE_TYPES.includes(image.type), 'bad image');
      checkOffsets(image.offsets, 'an image');
    }
  }
  return {header, dataStart};
}

// readSketch replaces the engine's sketch with the one in blob, and resolves to
// its {view, guides, images}, where guides may be undefined.  If it throws, the
// sketch is unchanged.
export async function readSketch(engine, blob) {
  const {header, dataStart} = await readHeader(blob);
  const images = await loadSketch(engine, header, ({offsets: [begin, end]}) =>
    blob.slice(dataStart + begin, dataStart + end));
  return {view: header.view, guides: header.guides, images};
}

// loadSketch replaces the engine's sketch with one described as in a file's
// header, and resolves to its images.  getData resolves to a Blob of a tile's
// compressed pixels, or of an image.
export async function loadSketch(engine, {layers, activeLayer, mask, timeline, images = []}, getData) {
  const loadedImages = [];
  for (const image of images) {
    // Copied, since the file may be replaced while the image is still in use.
    const blob = new Blob([await (await getData(image)).arrayBuffer()], {type: image.type});
    const element = await openPicture(blob).catch(() => {
      throw new Error('A reference image is damaged');
    });
    const {id = crypto.randomUUID(), x, y, width, height, opacity} = image;
    loadedImages.push({id, blob, element, x, y, width, height, opacity});
  }
  const loaded = layers.map(({name, visible, opacity}) => Object.assign(newLayer(name), {visible, opacity}));
  const loadedMask = newMask();
  if (mask) {
    Object.assign(loadedMask, {visible: mask.visible, inverted: mask.inverted});
  }
  const loadedTimeline = newTimeline();
  if (timeline) {
    const frames = timeline.frames.map(newFrame);
    Object.assign(loadedTimeline, {frames, activeFrame: frames[timeline.active].id, onion: {...timeline.onion}});
  }
  // Each Map to fill, with the tiles to put there.
  const work = [[loadedMask.tiles, mask ? mask.tiles : []]];
  loaded.forEach((layer, i) => {
    const {tiles, drawings} = layers[i];
    if (drawings) {
      layer.drawings = new Map(loadedTimeline.frames.map(({id}) => [id, new Map()]));
      Array.from(layer.drawings.values()).forEach((drawing, j) => work.push([drawing, drawings[j]]));
    } else {
      work.push([layer.tiles, tiles]);
    }
  });
  try {
    for (const [drawing, tiles] of work) {
      for (const batch of batches(tiles, TILES_PER_BATCH)) {
        const sources = await Promise.all(batch.map(async tile => ({
          x: tile.x,
          y: tile.y,
          id: tile.id,
          color: tile.color,
          pixels: tile.color ? null : await gunzip(await getData(tile), TILE_BYTES),
        })));
        for (const tile of engine.createTiles(sources)) {
          drawing.set(tileKey(tile.x, tile.y), tile);
        }
      }
    }
  } catch (err) {
    engine.discardLayers([...loaded, loadedMask]);
    throw err;
  }
  engine.replaceSketch(loaded, loaded[activeLayer], loadedMask, loadedTimeline);
  return loadedImages;
}
