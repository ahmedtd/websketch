// Tests that need a browser.  Open /tests to run them.  To split them between
// several tabs, open /tests?shard=0/4, /tests?shard=1/4, and so on.

import {Autosave} from './autosave.js';
import {makeBrush} from './brushes.js';
import {Engine, segmentNearTile} from './engine.js';
import {exportJPEG, exportSize, renderRegion} from './export-jpeg.js';
import {openGPU} from './gpu.js';
import {tiltOf} from './input.js';
import {readHeader, readSketch, writeSketch} from './sketch-file.js';
import {Spray} from './spray.js';
import {StrokePath} from './stroke-path.js';
import {TILE_SIZE, tileKey, tileRange} from './tiles.js';
import {MAX_SCALE, MIN_SCALE, View} from './view.js';

const tests = [];
const test = (name, fn) => tests.push({name, fn});

function equal(got, want, what) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g !== w) {
    throw new Error(`${what}: got ${g}, want ${w}`);
  }
}

function check(condition, what) {
  if (!condition) {
    throw new Error(what);
  }
}

// Shared by the engine tests, each of which makes its own engine.
let device;
const FORMAT = 'bgra8unorm';

const PENCIL = makeBrush('pencil', {size: 4, color: '#212121', opacity: 1});
const ERASER = makeBrush('eraser', {size: 60});
const AIRBRUSH = makeBrush('airbrush', {size: 100, color: '#000000', opacity: 1});

function drawLine(engine, points, pressure = 0.5, brush = PENCIL) {
  engine.beginStroke(brush);
  for (const [x, y] of points) {
    engine.extendStroke(x, y, pressure);
  }
}

// screenshot returns the pixels engine draws for view, and a function that gives
// the darkness (0 to 255) of one of them.
async function screenshot(engine, view, width, height) {
  const texture = device.createTexture({
    size: [width, height], format: FORMAT,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  engine.draw(texture.createView(), width, height, view);
  const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
  const buffer = device.createBuffer({size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({texture}, {buffer, bytesPerRow}, [width, height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const bytes = new Uint8Array(buffer.getMappedRange().slice(0));
  buffer.destroy();
  texture.destroy();
  return {bytes, dark: (x, y) => 255 - bytes[y * bytesPerRow + x * 4]};
}

function maxDifference(a, b) {
  equal(a.length, b.length, 'length');
  return a.reduce((worst, value, i) => Math.max(worst, Math.abs(value - b[i])), 0);
}

test('tile ranges include tiles left of and above the origin', () => {
  equal(tileRange(-1, -257, 255, 256), {x0: -1, y0: -2, x1: 0, y1: 1}, 'range');
});

test('zooming keeps the point under the pointer still', () => {
  const view = new View();
  view.panBy(-123, 456);
  const before = view.toWorld(300, 200);
  view.zoomTo(3.7, 300, 200);
  const after = view.toWorld(300, 200);
  check(Math.hypot(after.x - before.x, after.y - before.y) < 1e-9, 'the point moved');
});

test('zoom stops at its limits', () => {
  const view = new View();
  view.zoomTo(1e9, 0, 0);
  equal(view.scale, MAX_SCALE, 'largest');
  view.zoomTo(0, 0, 0);
  equal(view.scale, MIN_SCALE, 'smallest');
});

test('a path is unbroken from the first sample to the last', () => {
  const path = new StrokePath();
  const segments = [];
  const samples = [[0, 0], [10, 0], [20, 30], [20, 30], [5, 40]];
  for (const [x, y] of samples) {
    segments.push(...path.add(x, y, 0.5));
  }
  segments.push(...path.finish());
  let at = {x: 0, y: 0};
  for (const {a, b} of segments) {
    // Dots, drawn when the pen presses without moving, aren't part of the line.
    if (a !== b) {
      equal([a.x, a.y], [at.x, at.y], 'start of segment');
      at = b;
    }
  }
  equal([at.x, at.y], [5, 40], 'end of path');
  equal(path.finish(), [], 'finishing twice');
});

test('a long diagonal only touches tiles along it', () => {
  const a = {x: 10, y: 10};
  const b = {x: 2550, y: 2550};
  check(segmentNearTile(a, b, 3, 5, 5), 'missed a tile on the line');
  check(!segmentNearTile(a, b, 3, 9, 0), 'included a tile far from the line');
  check(segmentNearTile(a, a, 11, -1, 0), 'missed a tile within reach of a dot');
});

test('drawing creates only the tiles it touches', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawLine(engine, [[100, 100], [300, 100]]);
  equal(engine.activeLayer.tiles.size, 0, 'tiles during the stroke');
  engine.endStroke();
  equal([...engine.activeLayer.tiles.keys()].sort(), ['0,0', '1,0'], 'tiles after the stroke');
});

test('a canceled stroke leaves nothing behind', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawLine(engine, [[100, 100], [200, 100]]);
  await screenshot(engine, new View(), 256, 256);
  engine.cancelStroke();
  equal(engine.activeLayer.tiles.size, 0, 'tiles');
  const {bytes} = await screenshot(engine, new View(), 256, 256);
  check(bytes.every(b => b === 255), 'the paper has marks on it');
});

test('a line has a solid core, a soft edge, and no seam between tiles', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawLine(engine, [[200, 100.5], [300, 100.5]]);
  engine.endStroke();
  const {dark} = await screenshot(engine, new View(), 400, 200);
  const solid = 255 - Math.round(PENCIL.color[0] * 255);
  for (let x = 210; x < 290; x++) {
    check(Math.abs(dark(x, 100) - solid) <= 1, `core at x=${x} is ${dark(x, 100)}, not ${solid}`);
    equal(dark(x, 98), dark(210, 98), `edge at x=${x}`);
  }
  check(dark(250, 98) > 0 && dark(250, 98) < solid, 'the edge is not soft');
  equal(dark(250, 95), 0, 'outside the line');
});

test('crossing itself does not darken the edge of a stroke', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawLine(engine, [[20, 50.5], [120, 50.5]]);
  engine.endStroke();
  const once = await screenshot(engine, new View(), 150, 100);
  const again = await Engine.create(device, FORMAT);
  drawLine(again, [[20, 50.5], [120, 50.5], [20, 50.5], [120, 50.5]]);
  again.endStroke();
  const thrice = await screenshot(again, new View(), 150, 100);
  equal(thrice.dark(70, 48), once.dark(70, 48), 'edge');
});

test('pressing harder widens the line slightly', () => {
  const ratio = PENCIL.radius(1) / PENCIL.radius(0);
  check(ratio > 1.2 && ratio < 2.5, `width changes by ${ratio}`);
});

test('drawing a billion pixels away looks the same', async () => {
  const engine = await Engine.create(device, FORMAT);
  const points = [[10.25, 20.5], [90.75, 60.25], [200.5, 220.125]];
  const far = 4194304;  // In tiles.
  drawLine(engine, points);
  engine.endStroke();
  drawLine(engine, points.map(([x, y]) => [x + far * TILE_SIZE, y - far * TILE_SIZE]));
  engine.endStroke();
  const {tiles} = engine.activeLayer;
  const [near, distant] = await engine.readTiles([tiles.get(tileKey(0, 0)), tiles.get(tileKey(far, -far))]);
  check(near.some(b => b !== 0), 'nothing was drawn');
  equal(maxDifference(near, distant), 0, 'largest difference');
});

for (const scale of [0.05, 0.3, 1, 1.7, 8]) {
  test(`the line does not change when the pen lifts, at ${scale * 100}%`, async () => {
    const engine = await Engine.create(device, FORMAT);
    const view = new View();
    view.zoomTo(scale, 0, 0);
    drawLine(engine, [[30, 30], [50, 40]]);
    // Cover the whole view, whatever the scale.
    const {x, y} = view.toWorld(300, 200);
    engine.extendStroke(x, y, 0.5);
    engine.addSegments(engine.stroke.path.finish());
    const live = await screenshot(engine, view, 300, 200);
    engine.endStroke();
    const merged = await screenshot(engine, view, 300, 200);
    check(live.bytes.some(b => b < 250), 'nothing was drawn');
    const difference = maxDifference(live.bytes, merged.bytes);
    check(difference <= 2, `pixels changed by up to ${difference}`);
  });
}

test('strokes reuse the memory of earlier ones', async () => {
  const engine = await Engine.create(device, FORMAT);
  engine.history.maxTiles = 4;
  for (let i = 0; i < 200; i++) {
    drawLine(engine, [[100, 100 + i], [300, 100 + i]]);
    engine.endStroke();
  }
  equal([engine.tilePool.pages.length, engine.maskPool.pages.length], [1, 1], 'pages');
});

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition, what) {
  for (let i = 0; i < 200; i++) {
    if (condition()) {
      return;
    }
    await pause(10);
  }
  throw new Error('timed out waiting until ' + what);
}

test('the airbrush is solid in the middle and fades to nothing at its edge', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawLine(engine, [[100.5, 100.5]], 1, AIRBRUSH);
  engine.endStroke();
  const {dark} = await screenshot(engine, new View(), 200, 200);
  check(dark(100, 100) >= 254, `center is ${dark(100, 100)}`);
  for (let x = 101; x < 155; x++) {
    check(dark(x, 100) <= dark(x - 1, 100), `gets darker outward at ${x}`);
  }
  check(dark(125, 100) > 100 && dark(125, 100) < 180, `halfway is ${dark(125, 100)}`);
  equal(dark(151, 100), 0, 'outside');
});

test('an airbrush stroke is as opaque as its pressure asks, at any size', async () => {
  for (const size of [10, 100, 600]) {
    const engine = await Engine.create(device, FORMAT);
    const brush = makeBrush('airbrush', {size, color: '#000000', opacity: 1});
    drawLine(engine, [[0, 300.5], [600, 300.5], [1200, 300.5]], 0.45, brush);
    const {dark} = await screenshot(engine, new View(), 601, 601);
    check(Math.abs(dark(600, 300) / 255 - 0.5) < 0.05, `size ${size} gives ${dark(600, 300) / 255}`);
  }
});

test('holding the airbrush still adds nothing, but pressing harder does', () => {
  const at = p => ({x: 0, y: 0, p, tiltX: 0, tiltY: 0});
  const dot = p => {
    const point = at(p);
    return {a: point, b: point};
  };
  const spray = new Spray(AIRBRUSH);
  equal(spray.add([dot(0.3)]).length, 1, 'first press');
  equal(spray.add([dot(0.3), dot(0.2)]).length, 0, 'holding');
  equal(spray.add([dot(0.6)]).length, 1, 'pressing harder');
});

test('dabs are evenly spaced however the path is divided', () => {
  const at = x => ({x, y: 0, p: 0.5, tiltX: 0, tiltY: 0});
  const spray = new Spray(AIRBRUSH);
  const xs = [0, 1, 2, 9, 30, 30.5, 100].flatMap((x, i, all) =>
    i === 0 ? [] : spray.add([{a: at(all[i - 1]), b: at(x)}])).map(dab => dab.x);
  equal(xs.length, 16, 'dabs');
  xs.forEach((x, i) => check(Math.abs(x - (i + 1) * 6.25) < 1e-9, `dab ${i} is at ${x}`));
});

test('leaning the pen stretches the airbrush along it', async () => {
  const engine = await Engine.create(device, FORMAT);
  engine.beginStroke(AIRBRUSH);
  // Leaning right, 30 degrees above the paper, doubles the length.
  engine.extendStroke(128.5, 128.5, 1, Math.cos(Math.PI / 6), 0);
  engine.endStroke();
  const {dark} = await screenshot(engine, new View(), 256, 256);
  check(dark(128 + 80, 128) > 0, 'not stretched sideways');
  equal(dark(128, 128 + 55), 0, 'stretched up and down');
  check(Math.abs(dark(128 + 50, 128) - dark(128, 128 + 25)) <= 3, 'not an even stretch');
});

test('both ways that browsers report tilt agree', () => {
  const near = ([ax, ay], [bx, by]) => check(Math.hypot(ax - bx, ay - by) < 1e-6, `${ax},${ay} is not ${bx},${by}`);
  near(tiltOf({tiltX: 60, tiltY: 0}), tiltOf({altitudeAngle: Math.PI / 6, azimuthAngle: 0}));
  near(tiltOf({tiltX: 0, tiltY: -45}), tiltOf({altitudeAngle: Math.PI / 4, azimuthAngle: 3 * Math.PI / 2}));
  near(tiltOf({}), [0, 0]);
});

test('the eraser removes marks, with a soft edge, from one layer only', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawLine(engine, [[128.5, 20], [128.5, 236]], 1, makeBrush('pencil', {size: 40, color: '#000000', opacity: 1}));
  engine.endStroke();
  drawLine(engine, [[20, 128.5], [236, 128.5]], 1, ERASER);
  engine.addSegments(engine.stroke.path.finish());
  const live = await screenshot(engine, new View(), 256, 256);
  engine.endStroke();
  const {bytes, dark} = await screenshot(engine, new View(), 256, 256);
  check(maxDifference(live.bytes, bytes) <= 2, 'the preview was different');
  equal(dark(128, 128), 0, 'middle');
  equal(dark(128, 60), 255, 'untouched part');
  const edge = [];
  for (let y = 128; y > 80; y--) {
    edge.push(dark(128, y));
  }
  check(edge.filter(d => d > 5 && d < 250).length >= 6, 'the edge is hard');

  engine.addLayer('Above');
  drawLine(engine, [[128.5, 20], [128.5, 236]], 1, ERASER);
  check(!engine.endStroke(), 'erasing an empty layer counted as a change');
  equal((await screenshot(engine, new View(), 256, 256)).dark(128, 60), 255, 'the layer below');
});

test('completely erased tiles are freed, and undo brings them back', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawLine(engine, [[100, 100], [300, 100]]);
  engine.endStroke();
  const before = await screenshot(engine, new View(), 400, 200);
  const free = engine.tilePool.free.length;
  drawLine(engine, [[60, 100], [240, 100]], 1, ERASER);
  engine.endStroke();
  await until(() => engine.activeLayer.tiles.size === 1, 'the empty tile is gone');
  equal([...engine.activeLayer.tiles.keys()], ['1,0'], 'remaining tiles');
  // Only the new version of the other tile takes up more room.
  equal(engine.tilePool.free.length, free - 1, 'free slots');
  check(engine.undo(), 'nothing to undo');
  const after = await screenshot(engine, new View(), 400, 200);
  equal(maxDifference(before.bytes, after.bytes), 0, 'difference after undo');
  check(engine.redo(), 'nothing to redo');
  equal([...engine.activeLayer.tiles.keys()], ['1,0'], 'tiles after redo');
});

test('undo and redo go back and forth through strokes and layers', async () => {
  const engine = await Engine.create(device, FORMAT);
  const look = async () => (await screenshot(engine, new View(), 256, 256)).bytes;
  const looks = [await look()];
  const steps = [
    () => { drawLine(engine, [[10, 10], [200, 10]]); engine.endStroke(); },
    () => { drawLine(engine, [[10, 10], [200, 200]], 0.5, AIRBRUSH); engine.endStroke(); },
    () => engine.addLayer('Second'),
    () => { drawLine(engine, [[200, 10], [10, 200]], 0.8, makeBrush('pencil', {size: 30, color: '#ff0000', opacity: 0.5})); engine.endStroke(); },
    () => engine.moveLayer(-1),
    () => engine.deleteLayer(),
  ];
  for (const step of steps) {
    step();
    looks.push(await look());
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    check(engine.undo(), 'nothing to undo');
    equal(maxDifference(await look(), looks[i]), 0, `undoing step ${i}`);
  }
  check(!engine.undo(), 'undid too much');
  for (let i = 1; i <= steps.length; i++) {
    check(engine.redo(), 'nothing to redo');
    equal(maxDifference(await look(), looks[i]), 0, `redoing step ${i}`);
  }
});

test('tiles are all accounted for after undoing, redrawing and starting over', async () => {
  const engine = await Engine.create(device, FORMAT);
  engine.history.maxTiles = 5;
  const slots = () => engine.tilePool.pages.length * 64 - engine.tilePool.free.length;
  for (let i = 0; i < 60; i++) {
    drawLine(engine, [[100, 100 + i], [300, 100 + i]], 1, i % 7 === 3 ? ERASER : PENCIL);
    engine.endStroke();
    if (i % 5 === 0) { engine.undo(); }
    if (i % 10 === 0) { engine.addLayer('More'); }
    if (i % 20 === 15) { engine.deleteLayer(); }
    if (i % 9 === 0) { engine.undo(); engine.undo(); engine.redo(); }
    if (i % 4 === 0) { await pause(5); }
  }
  await pause(100);
  const layer = engine.layers[0];
  const held = new Set([...engine.history.done, ...engine.history.undone].flatMap(entry =>
    entry.kind === 'tiles' ? entry.changes.flatMap(c => [c.before, c.after]) :
    [...entry.before.layers, ...entry.after.layers].flatMap(l => [...l.tiles.values()])).filter(Boolean));
  for (const l of engine.layers) {
    l.tiles.forEach(tile => held.add(tile));
  }
  check([...held].every(tile => !tile.released), 'a tile in use was released');
  equal(new Set([...held].map(tile => tile.slot.page.index + ',' + tile.slot.layer)).size, held.size, 'distinct slots');
  equal(slots(), held.size + 1, 'slots in use, with the blank one');
  engine.replaceSketch([{...layer, tiles: new Map()}], layer);
  equal(slots(), 1, 'slots in use after starting over');
});

async function sampleSketch() {
  const engine = await Engine.create(device, FORMAT);
  drawLine(engine, [[-300, 50], [500, 80]], 0.8, AIRBRUSH);
  engine.endStroke();
  engine.addLayer('Ink ✎');
  Object.assign(engine.activeLayer, {opacity: 0.5});
  drawLine(engine, [[0, 0], [90000, 10]]);
  engine.endStroke();
  engine.addLayer('Hidden');
  engine.activeLayer.visible = false;
  engine.activeLayer = engine.layers[1];
  return engine;
}

async function sameSketch(a, b) {
  const describe = engine => engine.layers.map(({name, visible, opacity, tiles}) =>
    ({name, visible, opacity, tiles: [...tiles.keys()].sort()}));
  equal(describe(b), describe(a), 'layers');
  equal(b.layers.indexOf(b.activeLayer), a.layers.indexOf(a.activeLayer), 'active layer');
  for (let i = 0; i < a.layers.length; i++) {
    const keys = [...a.layers[i].tiles.keys()].filter((_, n) => n % 25 === 0);
    const [pa, pb] = await Promise.all([a, b].map(engine => engine.readTiles(keys.map(k => engine.layers[i].tiles.get(k)))));
    pa.forEach((pixels, n) => equal(maxDifference(pixels, pb[n]), 0, `pixels of tile ${keys[n]}`));
  }
}

test('a saved file opens as the same sketch, and drawing during the save is left out', async () => {
  const engine = await sampleSketch();
  const same = await sampleSketch();
  const view = new View();
  view.zoomTo(2, 100, 50);
  const saving = writeSketch(engine, view);
  engine.history.maxTiles = 0;
  for (let i = 0; i < 5; i++) {
    drawLine(engine, [[0, i], [90000, i]]);
    engine.endStroke();
  }
  const file = await saving;
  const opened = await Engine.create(device, FORMAT);
  equal(await readSketch(opened, file), {x: view.x, y: view.y, scale: 2}, 'view');
  await sameSketch(same, opened);
  equal(engine.heldTiles.length, 0, 'tiles still held');
});

test('damaged files are refused, and leave the sketch alone', async () => {
  const good = new Uint8Array(await (await writeSketch(await sampleSketch(), new View())).arrayBuffer());
  const {header, dataStart} = await readHeader(new Blob([good]));
  const withHeader = change => {
    const copy = JSON.parse(JSON.stringify(header));
    change(copy);
    const text = new TextEncoder().encode(JSON.stringify(copy));
    const length = new DataView(new ArrayBuffer(8));
    length.setBigUint64(0, BigInt(text.length), true);
    return new Blob([length.buffer, text, good.subarray(dataStart)]);
  };
  const firstTile = h => h.layers[0].tiles[0];
  const damaged = good.slice();
  damaged.fill(0x55, dataStart, dataStart + 40);
  const files = {
    'empty': new Blob([]),
    'cut short': new Blob([good.subarray(0, good.length - 100)]),
    'cut in the header': new Blob([good.subarray(0, 100)]),
    'huge header length': new Blob([new Uint8Array(8).fill(255), good.subarray(8)]),
    'damaged tile': new Blob([damaged]),
    'not a sketch': new Blob(['x'.repeat(5000)]),
    'newer version': withHeader(h => { h.version = 2; }),
    'other tile size': withHeader(h => { h.tileSize = 128; }),
    'no layers': withHeader(h => { h.layers = []; }),
    'bad active layer': withHeader(h => { h.activeLayer = 9; }),
    'bad scale': withHeader(h => { h.view.scale = 0; }),
    'negative offset': withHeader(h => { firstTile(h).offsets[0] = -5; }),
    'offset past the end': withHeader(h => { firstTile(h).offsets[1] = 1e12; }),
    'fractional position': withHeader(h => { firstTile(h).x = 0.5; }),
    'repeated tile': withHeader(h => { h.layers[0].tiles.push(firstTile(h)); }),
    'null layer': withHeader(h => { h.layers[0] = null; }),
  };
  const engine = await sampleSketch();
  const layers = engine.layers;
  const free = engine.tilePool.free.length;
  for (const [name, file] of Object.entries(files)) {
    const error = await readSketch(engine, file).then(() => null, err => err);
    check(error, `${name}: was accepted`);
    check(engine.layers === layers, `${name}: changed the sketch`);
  }
  equal(engine.tilePool.free.length % 64, free % 64, 'free slots');
  await readSketch(engine, new Blob([good]));
});

test('autosave restores the sketch, and only writes what changed', async () => {
  const name = 'websketch-test-' + crypto.randomUUID();
  const statuses = [];
  const engine = await sampleSketch();
  const autosave = new Autosave(engine, new View(), (status, message) => statuses.push(message || status), name);
  check(!await autosave.start(), 'restored a sketch from nowhere');
  await autosave.save();

  let read = 0;
  const {readTiles} = engine;
  engine.readTiles = tiles => {
    read += tiles.length;
    return readTiles.call(engine, tiles);
  };
  drawLine(engine, [[10, 10], [100, 100]]);
  engine.endStroke();
  await autosave.save();
  equal(read, 1, 'tiles written the second time');
  equal(statuses, ['saved', 'saved', 'saved'], 'statuses');

  const stored = await new Promise(resolve => {
    autosave.database.transaction('tiles').objectStore('tiles').count().onsuccess = ev => resolve(ev.target.result);
  });
  equal(stored, engine.layers.reduce((sum, layer) => sum + layer.tiles.size, 0), 'stored tiles');

  // The first one still holds the lock on the name, as another tab would.
  const other = new Autosave(await Engine.create(device, FORMAT), new View(), () => {}, name);
  check(!await other.start() && !other.enabled, 'two tabs are saving to the same place');
  other.database = autosave.database;
  check(await other.restore(), 'nothing was restored');
  await sameSketch(engine, other.engine);
  autosave.database.close();
  indexedDB.deleteDatabase(name);
});

test('an exported picture matches the screen, across chunks', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawLine(engine, [[-50, -50], [2500, 300]], 0.9, AIRBRUSH);
  engine.endStroke();
  const rect = {x: 1900, y: 100, width: 300, height: 200};
  for (const scale of [0.5, 1]) {
    const wide = await renderRegion(engine, {x: 1900 - 2000, y: 100, width: 2300, height: 200}, scale);
    const alone = await renderRegion(engine, rect, scale);
    const pixels = (canvas, x) => canvas.getContext('2d').getImageData(x, 0, 300 * scale, 200 * scale).data;
    check(pixels(alone, 0).some(b => b < 200), 'the picture is blank');
    equal(maxDifference(pixels(wide, 2000 * scale), pixels(alone, 0)), 0, `difference at ${scale}`);
  }
  const jpeg = await exportJPEG(engine, rect, 2, 0.9);
  equal(jpeg.type, 'image/jpeg', 'type');
  const image = await createImageBitmap(jpeg);
  equal([image.width, image.height], [600, 400], 'size');
});

test('pictures that are too big are refused', () => {
  check(exportSize({width: 20000, height: 10}, 1).error, 'too wide');
  check(exportSize({width: 12000, height: 12000}, 1).error, 'too many pixels');
  equal(exportSize({width: 4000, height: 3000}, 2).error, '', 'a large picture');
});

async function run() {
  const list = document.getElementById('results');
  let failures = 0;
  const report = (ok, text) => {
    const item = document.createElement('li');
    item.className = ok ? 'ok' : 'fail';
    const verdict = document.createElement('b');
    verdict.textContent = ok ? 'Pass' : 'Fail';
    const detail = document.createElement('span');
    detail.textContent = text;
    item.append(verdict, detail);
    list.append(item);
    failures += ok ? 0 : 1;
  };

  try {
    ({device} = await openGPU());
  } catch (err) {
    report(false, err.message);
  }
  const [shard, shards] = (new URLSearchParams(location.search).get('shard') || '0/1').split('/').map(Number);
  for (const {name, fn} of device ? tests.filter((_, i) => i % shards === shard) : []) {
    device.pushErrorScope('validation');
    let failure = null;
    try {
      await fn();
    } catch (err) {
      failure = err;
    }
    failure = await device.popErrorScope() || failure;
    report(!failure, failure ? `${name}: ${failure.message}` : name);
  }
  document.title = failures === 0 ? 'Passed' : `${failures} failed`;
}

run();
