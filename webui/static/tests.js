// Tests that need a browser.  Open /tests to run them.  To split them between
// several tabs, open /tests?shard=0/4, /tests?shard=1/4, and so on.

import {Autosave} from './autosave.js';
import {controlsOf, insertNode, moveControl, newNode, pathShape, setCusp} from './bezier-path.js';
import {makeBrush} from './brushes.js';
import {Engine, newLayer, segmentNearTile} from './engine.js';
import {exportJPEG, exportSize, renderRegion} from './export-jpeg.js';
import {fill} from './fill.js';
import {openGPU} from './gpu.js';
import {clipLine} from './guide-overlay.js';
import {Guides, linesFrom, shapeOf} from './guides.js';
import {attachInput, tiltOf} from './input.js';
import {References, cornersOf, importPicture, placeIn, scaledBy} from './references.js';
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

const PEN = makeBrush('pen', {size: 4, color: '#212121', opacity: 1});
const ERASER = makeBrush('eraser', {size: 60});
const AIRBRUSH = makeBrush('airbrush', {size: 100, color: '#000000', opacity: 1});

function drawLine(engine, points, pressure = 0.5, brush = PEN) {
  engine.beginStroke(brush);
  for (const [x, y] of points) {
    engine.extendStroke(x, y, pressure);
  }
}

// Where to put guides that are used for the first time.
const AREA = {x: 0, y: 0, width: 1000, height: 1000};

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
  const solid = 255 - Math.round(PEN.color[0] * 255);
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
  const ratio = PEN.radius(1) / PEN.radius(0);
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

test('fingers move the view, but a palm’s touches are undone', () => {
  const canvas = document.createElement('canvas');
  Object.assign(canvas, {width: 400, height: 400, setPointerCapture: () => {}});
  Object.assign(canvas.style, {position: 'fixed', left: 0, top: 0, width: '400px', height: '400px'});
  document.body.append(canvas);
  let at = 0;
  let strokes = 0;
  const nothing = () => {};
  const detach = attachInput(canvas, {
    hover: nothing, grab: () => false, extendStroke: nothing, endStroke: nothing, cancelStroke: nothing, zoomBy: nothing,
    beginStroke: () => { strokes++; },
    // Screens with fractional scales make for tiny rounding errors.
    panBy: dx => { at = Math.round((at + dx) * 1000) / 1000; },
    rememberView: () => {
      const before = at;
      return () => { at = before; };
    },
  });
  let now = 10000;
  const send = (type, pointerType, pointerId, x, after = 10) => {
    now += after;
    const ev = new PointerEvent('pointer' + type, {pointerType, pointerId, clientX: x, clientY: 100, cancelable: true});
    Object.defineProperty(ev, 'timeStamp', {value: now});
    canvas.dispatchEvent(ev);
  };
  const drag = id => [100, 105, 120, 140].forEach((x, i) => send(i === 0 ? 'down' : 'move', 'touch', id, x));

  drag(1);
  send('up', 'touch', 1, 140);
  equal(at, 20, 'after dragging one finger, past the slop');
  send('down', 'touch', 2, 100);
  send('move', 'touch', 2, 106);
  send('up', 'touch', 2, 106);
  equal(at, 20, 'after a small wobble');

  drag(3);
  equal(at, 40, 'while a palm slides');
  send('cancel', 'touch', 3, 140);
  equal(at, 20, 'after the device rejects the palm');

  drag(4);
  drag(5);
  send('move', 'pen', 9, 200);
  equal(at, 20, 'after the pen comes near');
  send('move', 'touch', 4, 300);
  send('down', 'pen', 9, 200);
  send('move', 'touch', 5, 300);
  send('up', 'pen', 9, 200);
  send('up', 'touch', 4, 300);
  drag(6);
  equal([at, strokes], [20, 1], 'after drawing with a palm down');
  send('up', 'touch', 6, 140);

  now += 1000;  // Until fingers count again after using the pen.
  drag(7);
  now += 1000;
  drag(8);
  now += 1000;
  const panned = at;
  check(panned !== 20, 'fingers no longer move the view');
  send('move', 'pen', 9, 200);
  equal(at, panned, 'when the pen comes near after a long gesture');
  detach();
  canvas.remove();
});

test('the eraser removes marks, with a soft edge, from one layer only', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawLine(engine, [[128.5, 20], [128.5, 236]], 1, makeBrush('pen', {size: 40, color: '#000000', opacity: 1}));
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
    () => { drawLine(engine, [[200, 10], [10, 200]], 0.8, makeBrush('pen', {size: 30, color: '#ff0000', opacity: 0.5})); engine.endStroke(); },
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
    drawLine(engine, [[100, 100 + i], [300, 100 + i]], 1, i % 7 === 3 ? ERASER : PEN);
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

test('changes to a layer undo, with a whole drag of the slider at once', async () => {
  const engine = await Engine.create(device, FORMAT);
  const layer = engine.activeLayer;
  const now = () => [layer.name, layer.visible, layer.opacity];
  engine.updateLayer(layer, {name: 'Ink'});
  for (const opacity of [0.9, 0.7, 0.4]) {
    engine.updateLayer(layer, {opacity});
  }
  engine.finishUpdate();
  engine.updateLayer(layer, {opacity: 0.2});
  engine.updateLayer(layer, {visible: false});
  const states = [now()];
  while (engine.undo()) {
    states.push(now());
  }
  equal(states, [['Ink', false, 0.2], ['Ink', true, 0.2], ['Ink', true, 0.4], ['Ink', true, 1], ['Layer 1', true, 1]],
        'states while undoing');
  while (engine.redo()) {}
  equal(now(), ['Ink', false, 0.2], 'after redoing everything');

  // A change made after undoing is a new one.
  engine.undo();
  engine.updateLayer(layer, {opacity: 0.6});
  engine.undo();
  equal(now(), ['Ink', true, 0.2], 'after undoing a change that followed an undo');
});

test('a perspective stroke follows the line closest to how the pen moved', () => {
  const guides = new Guides();
  guides.use('perspective2', AREA);
  guides.movePoint(0, 0, 0);
  guides.movePoint(1, 1000, 0);
  equal(guides.follow(10), null, 'following without snap');
  guides.current.snap = true;

  const stroke = (...points) => {
    const follower = guides.follow(10);
    return [...points.flatMap(([x, y]) => follower.add(x, y, 0.5, 0, 0)), ...follower.finish()];
  };
  // The start is on both diagonals: one leads to each vanishing point.
  const distanceTo = (sx, [x, y]) => Math.abs(sx * (x - 500) - (y - 500)) / Math.SQRT2;
  const left = stroke([500, 500], [497, 498], [480, 470], [300, 330]);
  equal(left.length, 4, 'samples');
  left.forEach(p => check(distanceTo(1, p) < 1e-9, `(${p}) is off the line to the left`));
  check(Math.hypot(left[3][0] - 315, left[3][1] - 315) < 1e-9, 'not the nearest point on the line');
  // A wobble at the start points the wrong way, but the whole stroke doesn't.
  const wobbly = guides.follow(10);
  equal(wobbly.add(500, 500, 0.5, 0, 0), [], 'before choosing');
  wobbly.add(488, 511, 0.5, 0, 0).forEach(p => check(distanceTo(-1, p) < 1e-9, `(${p}) is off the first line`));
  const again = wobbly.add(470, 470, 0.5, 0, 0);
  check(wobbly.restart, 'did not start again');
  equal(again.length, 3, 'samples after starting again');
  again.forEach(p => check(distanceTo(1, p) < 1e-9, `(${p}) is off the second line`));
  equal(wobbly.add(490, 480, 0.5, 0, 0).length, 1, 'samples after going back');
  check(!wobbly.restart, 'started again on the way back');
  // Away from a vanishing point is still along its line.
  stroke([500, 500], [470, 540]).forEach(p => check(distanceTo(-1, p) < 1e-9, `(${p}) is off the line to the right`));

  equal(stroke([500, 500], [502, 400])[1], [500, 400, 0.5, 0, 0], 'end of an upward stroke');
  equal(stroke([5, 6], [6, 6]), [[5, 6, 0.5, 0, 0], [5, 6, 0.5, 0, 0]], 'a dot');
  // One vanishing point is under the pen, so only the other can be followed.
  equal(stroke([0, 0], [50, 40])[1].slice(0, 2), [50, 0], 'end of a stroke from a vanishing point');
});

test('one- and two-point perspectives have an up direction, which settles upright', () => {
  const guides = new Guides();
  const axes = () => linesFrom(guides.active, guides.current, {x: 7, y: 7}).filter(line => line.axis)
      .map(({axis, dx, dy}) => [axis, Math.round(dx * 1000), Math.round(dy * 1000) + 0]);
  guides.use('perspective1', AREA);
  guides.movePoint(0, 100, 100);
  equal(axes(), [['up', 0, -1000], ['across', 1000, 0]], 'axes at first');
  guides.pointUpAt(150, 50);
  equal(axes(), [['up', 707, -707], ['across', 707, 707]], 'axes when leaning');
  guides.pointUpAt(105, 0);
  equal(guides.current.up, 0, 'up, when nearly upright');
  guides.pointUpAt(100, 100);
  equal(guides.current.up, 0, 'up, after pointing nowhere');

  guides.use('perspective2', AREA);
  guides.movePoint(0, 0, 0);
  guides.movePoint(1, 200, 100);
  equal(guides.arrow(10), {from: {x: 100, y: 50}, to: {x: 100, y: 40}}, 'arrow');
  guides.pointUpAt(0, 50);
  equal(axes(), [['up', -1000, 0]], 'axes when sideways');
  guides.center(AREA);
  equal(guides.current.up, 0, 'up, after centering');
  guides.use('perspective3', AREA);
  equal([axes(), guides.arrow(10)], [[], null], 'three-point');

  guides.load({active: 'line', settings: {line: {points: [], snap: true, axes: false}}});
  equal(guides.current, {points: [], snap: true, up: 0}, 'a guide saved without an up direction');
});

// nodes returns path nodes at some positions.
const nodes = (...positions) => positions.map(([x, y]) => newNode(x, y));

// strokeAlong returns the segments drawn by following guides through positions.
function strokeAlong(guides, positions) {
  const follower = guides.follow(10);
  const path = new StrokePath();
  const segments = positions.flatMap(([x, y]) =>
    follower.add(x, y, 0.5, 0, 0).flatMap(sample => path.add(...sample)));
  return segments.concat(path.finish());
}

test('strokes stay on lines, circles and curves', () => {
  const shapes = {
    line: [{x: 100, y: 100}, {x: 900, y: 500}],
    circle: [{x: 500, y: 300}, {x: 900, y: 300}],
    bezier: nodes([100, 500], [300, 50], [500, -100], [700, 50], [900, 500]),
  };
  for (const [kind, points] of Object.entries(shapes)) {
    const guides = new Guides();
    guides.use(kind, AREA);
    guides.current.points = points;
    const shape = shapeOf(kind, points);
    // A few samples, far apart and some way off.
    const segments = strokeAlong(guides, [[90, 480], [260, 60], [500, -80], [760, 70], [930, 520]]);
    let length = 0;
    for (const {a, b} of segments) {
      length += Math.hypot(b.x - a.x, b.y - a.y);
      const middle = {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2};
      const on = shape.at(shape.nearest(middle, null));
      check(Math.hypot(on.x - middle.x, on.y - middle.y) < 0.2, `strayed from the ${kind} at ${middle.x}, ${middle.y}`);
    }
    check(length > 500, `the stroke on the ${kind} is only ${length} long`);
  }
});

test('a stroke around a circle goes all the way, and never cuts across', () => {
  const shape = shapeOf('circle', [{x: 0, y: 0}, {x: 100, y: 0}]);
  let t = null;
  for (let i = 0; i <= 80; i++) {
    t = shape.nearest({x: 90 * Math.cos(i / 10), y: 90 * Math.sin(i / 10)}, t);
  }
  check(Math.abs(t - 8) < 1e-9, `went ${t} radians, not 8`);
});

test('a stroke does not jump between the parts of a curve that crosses itself', () => {
  // A loop, whose two arms cross at x = 500.
  const guides = new Guides();
  // As saved before curves could have more than one segment.
  guides.load({active: 'bezier', settings: {bezier: {snap: true, points: [
    {x: 100, y: 500}, {x: 1300, y: -300}, {x: -300, y: -300}, {x: 900, y: 500}]}}});
  const shape = shapeOf('bezier', guides.current.points);
  equal(shape.at(0.5), {x: 500, y: -100}, 'middle of the old curve');
  let t = shape.nearest(shape.at(0.05), null);
  for (let i = 5; i <= 95; i++) {
    const next = shape.nearest(shape.at(i / 100), t);
    check(Math.abs(next - i / 100) < 0.001, `jumped from ${t} to ${next}`);
    t = next;
  }
});

test('moving a guide’s point takes along the ones that belong to it', () => {
  const guides = new Guides();
  guides.use('circle', AREA);
  guides.movePoint(0, 0, 0);
  equal(guides.current.points, [{x: 0, y: 0}, {x: 100, y: 0}], 'circle');
  guides.use('bezier', AREA);
  guides.use('circle', AREA);
  equal(guides.current.points[0], {x: 0, y: 0}, 'the circle, after using another guide');
});

test('a path goes smoothly through its nodes, except at corners', () => {
  const path = nodes([0, 0], [100, 0], [100, 200], [300, 200]);
  // The angle that the path turns through at a node.
  const turn = (list, i) => {
    const control = controlsOf(list)[i];
    const angle = (p, q) => Math.atan2(q.y - p.y, q.x - p.x);
    const by = angle(list[i], control.out) - angle(control.in, list[i]);
    return Math.abs(Math.atan2(Math.sin(by), Math.cos(by)));
  };
  const shape = pathShape(path);
  path.forEach(({x, y}, i) => equal(shape.at(i), {x, y}, `node ${i}`));
  check(turn(path, 1) < 1e-9 && turn(path, 2) < 1e-9, 'it isn’t smooth');
  check(Math.abs(turn(setCusp(setCusp(path, 1, true), 2, true), 1) - Math.PI / 2) < 1e-9, 'it isn’t a right angle');
  equal(setCusp(setCusp(path, 1, true), 1, false), path, 'path after making a corner smooth again');
  check(turn(nodes([0, 0], [100, 0], [0, 0]), 1) < 1e-9, 'doubling back isn’t smooth');
  check(Object.values(pathShape(nodes([5, 5], [5, 5], [5, 5])).at(1.5)).every(n => n === 5), 'nodes in the same place');

  // Adjusting one control point turns the other, except at a corner.
  const adjusted = moveControl(moveControl(path, 1, 'in', 60, 0), 1, 'out', 100, 90);
  check(turn(adjusted, 1) < 1e-9, 'it isn’t smooth after adjusting it');
  equal(Math.round(Math.hypot(adjusted[1].in.x, adjusted[1].in.y)), 40, 'length of the other side');
  const corner = moveControl(moveControl(setCusp(path, 1, true), 1, 'in', 60, 0), 1, 'out', 100, 90);
  equal(corner[1].in, {x: -40, y: 0}, 'other side of a corner');

  // Adding a node to a curve adjusted by hand doesn't change it.
  const byHand = moveControl(moveControl(nodes([0, 0], [300, 0]), 0, 'out', 50, 200), 1, 'in', 200, -150);
  const before = pathShape(byHand);
  const after = pathShape(insertNode(byHand, 0.25));
  for (const t of [0.1, 0.25, 0.6, 0.9]) {
    const [p, q] = [before.at(t), after.at(t < 0.25 ? t / 0.25 : 1 + (t - 0.25) / 0.75)];
    check(Math.hypot(p.x - q.x, p.y - q.y) < 1e-9, `the curve changed at ${t}`);
  }
});

test('strokes turn sharply at a corner, even if the pen cuts across it', () => {
  const guides = new Guides();
  guides.use('bezier', AREA);
  guides.current.points = setCusp(nodes([0, 0], [400, 0], [400, 400]), 1, true);
  for (const inside of [0, 5, 60]) {
    const pen = [];
    for (let i = 0; i <= 20; i++) {
      pen.push([(400 - inside) * i / 20, inside]);
    }
    for (let i = 1; i <= 20; i++) {
      pen.push([400 - inside, inside + (400 - inside) * i / 20]);
    }
    const segments = strokeAlong(guides, pen);
    const closest = Math.min(...segments.map(({b}) => Math.hypot(b.x - 400, b.y)));
    check(closest < 0.2, `${inside} pixels inside, the stroke only got within ${closest} of the corner`);
    const {b} = segments.at(-1);
    check(Math.hypot(b.x - 400, b.y - 400) < 0.1, `${inside} pixels inside, the stroke ended at ${b.x}, ${b.y}`);
    segments.forEach(({b: {x, y}}) => check(Math.min(Math.abs(y), Math.abs(x - 400)) < 0.2, `strayed at ${x}, ${y}`));
  }
});

test('points can be added to either end of a path, or in the middle', () => {
  const guides = new Guides();
  guides.use('bezier', AREA);
  guides.current.points = nodes([100, 0], [300, 0]);
  const xs = () => guides.current.points.map(p => Math.round(p.x));
  equal([guides.onPath(200, 15, 10), guides.onPath(420, 0, 10)], [null, null], 'positions off the path');
  guides.insertNode(guides.onPath(200, 5, 10));
  equal([xs(), guides.selected], [[100, 200, 300], 1], 'on the path');
  guides.toggleCorner(1);
  equal(guides.current.points.map(p => p.cusp), [false, true, false], 'corners');
  equal([0, 1, 2].map(i => guides.isEnd(i)), [true, false, true], 'ends');
  guides.extend(2);
  guides.movePoint(guides.selected, 500, 0);
  guides.extend(0);
  guides.movePoint(guides.selected, 0, 80);
  equal([xs(), guides.selected], [[0, 100, 200, 300, 500], 0], 'beyond the ends');
  const before = guides.shape();
  while (guides.canRemove()) {
    guides.removeNode();
  }
  equal(xs(), [300, 500], 'after removing as many as possible');
  guides.restore(before);
  equal(guides.shape(), before, 'after restoring it');
  guides.center({x: 0, y: 0, width: 600, height: 600});
  equal(xs(), [50, 150, 250, 350, 550], 'after centering it');
  guides.startOver(AREA);
  equal([xs(), guides.selected], [[350, 500, 650], -1], 'after starting over');
});

test('guide lines are cut off at the edges of the screen', () => {
  equal(clipLine({x: -1e9, y: 50}, 1, 0, 0, Infinity, 200, 100), 'M0 50L200 50', 'from far away');
  equal(clipLine({x: 50, y: 50}, 0, 1, 0, 20, 200, 100), 'M50 50L50 70', 'inside');
  equal(clipLine({x: 50, y: 150}, 1, 0, -Infinity, Infinity, 200, 100), '', 'outside');
});

test('boxes keep their opposite corner still, and turn about their middle', () => {
  const shapes = new Guides();
  shapes.use('rectangle', AREA);
  const near = (p, x, y, what) => check(Math.hypot(p.x - x, p.y - y) < 1e-6, `${what}: ${p.x}, ${p.y}`);
  shapes.movePoint(0, 100, 100);
  shapes.movePoint(2, 300, 200);
  shapes.current.points.forEach((p, i) => near(p, ...[[100, 100], [300, 100], [300, 200], [100, 200]][i], 'corner ' + i));
  shapes.movePoint(3, 50, 260);
  near(shapes.current.points[1], 300, 100, 'opposite corner');
  near(shapes.current.points[0], 50, 100, 'corner above');
  shapes.toggleEqual();
  shapes.movePoint(2, 400, 180);
  const [a, b, c, d] = shapes.current.points;
  check(Math.abs(Math.hypot(b.x - a.x, b.y - a.y) - Math.hypot(d.x - a.x, d.y - a.y)) < 1e-6, 'not square');
  shapes.pointUpAt((a.x + c.x) / 2 + 100, (a.y + c.y) / 2);
  near(shapes.current.points[0], b.x, b.y, 'a quarter turn');
  // Pulled past the opposite corner while turned, it is still a box.
  shapes.movePoint(0, 0, 0);
  const [e, f, g, h] = shapes.current.points;
  near({x: e.x + g.x, y: e.y + g.y}, f.x + h.x, f.y + h.y, 'middle');
  check(Math.abs((f.x - e.x) * (h.x - e.x) + (f.y - e.y) * (h.y - e.y)) < 1e-6, 'corners are not square');
});

test('a closed path is smooth where it joins, and can get a point there', () => {
  const nodes = [newNode(0, 0), newNode(100, 0), newNode(100, 100), newNode(0, 100)];
  const [first] = controlsOf(nodes, true);
  check(Math.abs(first.in.x * first.out.y - first.in.y * first.out.x) < 1e-6, 'not smooth');
  const shape = pathShape(nodes, true);
  equal([shape.count, shape.at(4)], [4, {x: 0, y: 0}], 'end');
  const more = insertNode(nodes, 3.5, true);
  equal([more.length, more[4].x < 0, Math.round(more[4].y)], [5, true, 50], 'added point');
  const pair = pathShape(nodes.slice(0, 2), true);
  check(Math.abs(pair.at(0.5).y - pair.at(1.5).y) > 10, 'two points should make a loop');
});

test('shapes are drawn with exact corners, and no mark where they close', async () => {
  const engine = await Engine.create(device, FORMAT);
  const shapes = new Guides();
  shapes.use('rectangle', AREA);
  shapes.movePoint(0, 50.5, 50.5);
  shapes.movePoint(2, 150.5, 150.5);
  engine.beginStroke(PEN);
  engine.strokeAlong(shapes.outline(), 0.5);
  check(engine.endStroke(), 'nothing was drawn');
  let {dark} = await screenshot(engine, new View(), 200, 200);
  for (const [x, y] of [[50, 50], [150, 50], [150, 150], [50, 150], [100, 50], [50, 100]]) {
    check(dark(x, y) > 200, `nothing at ${x}, ${y}`);
  }
  equal([dark(100, 100), dark(45, 45)], [0, 0], 'elsewhere');

  engine.undo();
  shapes.use('ellipse', AREA);
  shapes.movePoint(0, 40.5, 40.5);
  shapes.movePoint(2, 160.5, 160.5);
  engine.beginStroke(makeBrush('airbrush', {size: 30, color: '#000000', opacity: 1}));
  engine.strokeAlong(shapes.outline(), 0.45);
  engine.endStroke();
  ({dark} = await screenshot(engine, new View(), 200, 200));
  const around = [[160, 100], [40, 100], [100, 40], [100, 160]].map(([x, y]) => dark(x, y));
  check(Math.max(...around) - Math.min(...around) < 12, `uneven: ${around}`);
});

const RED = [1, 0, 0];

// drawBox outlines a box with a pen.
function drawBox(engine, x0, y0, x1, y1, brush = PEN) {
  engine.beginStroke(brush);
  engine.strokeAlong([[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]].map(([x, y]) => ({x, y})), 0.5);
  engine.endStroke();
}

// pixels returns a function that gives [r, g, b] of a pixel engine shows.
async function pixels(engine, width, height, view = new View()) {
  const {bytes} = await screenshot(engine, view, width, height);
  const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
  return (x, y) => [2, 1, 0].map(i => bytes[y * bytesPerRow + x * 4 + i]);
}

test('filling a big area uses solid tiles inside it, and undoes at once', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawBox(engine, -100, -100, 1900, 1900);
  const slots = () => engine.tilePool.pages.length * 64 - engine.tilePool.free.length;
  const before = slots();
  const outline = engine.activeLayer.tiles.size;
  check(await fill(engine, 500, 500, RED, 1), 'nothing changed');
  const {tiles} = engine.activeLayer;
  equal([tiles.size, Array.from(tiles.values()).filter(tile => tile.color).length], [81, 81 - outline], 'tiles');
  equal(slots() - before, outline + 1, 'memory used');
  const at = await pixels(engine, 600, 600, Object.assign(new View(), {x: -150, y: -150}));
  equal([at(300, 300), at(20, 20), at(560, 60)], [[255, 0, 0], [255, 255, 255], [255, 0, 0]], 'colors');

  // Drawing on a solid tile changes only that one.
  drawLine(engine, [[600, 600], [640, 600]]);
  engine.endStroke();
  equal(Array.from(tiles.values()).filter(tile => tile.color).length, 81 - outline - 1, 'solid tiles left');
  engine.undo();
  engine.undo();
  equal(tiles.size, outline, 'tiles after undoing');
  engine.replaceSketch(engine.layers.slice(0, 0).concat(newLayer('A')), null);
  equal([slots(), engine.solids.size], [1, 0], 'everything is freed');
});

test('filling an area that isn’t closed is refused, and changes nothing', async () => {
  const engine = await Engine.create(device, FORMAT);
  const refused = async (x, y) => {
    let message = '';
    await fill(engine, x, y, RED, 1).catch(err => {
      message = err.message;
    });
    check(/isn’t closed/.test(message), `message is “${message}”`);
  };
  await refused(5, 5);
  drawLine(engine, [[100, 100], [700, 100], [700, 700], [100, 700]]);
  engine.endStroke();
  const {size} = engine.activeLayer.tiles;
  await refused(300, 300);
  equal([engine.activeLayer.tiles.size, engine.history.done.length], [size, 1], 'tiles and history');
});

test('a fill leaves no gap at soft edges, and can be filled again', async () => {
  const BLUE = [0, 0, 1];
  for (const separate of [false, true]) {
    const engine = await Engine.create(device, FORMAT);
    drawBox(engine, 200.3, 50.4, 300.6, 150.7, makeBrush('pen', {size: 6, color: '#000000', opacity: 1}));
    if (separate) {
      // Color on a layer below the lines.
      const [ink] = engine.layers;
      engine.addLayer('Color');
      engine.moveLayer(-1);
      check(engine.layers[1] === ink, 'wrong order');
    }
    for (const [color, on, off] of [[RED, 0, 2], [BLUE, 2, 0]]) {
      await fill(engine, 250, 100, color, 1);
      const at = await pixels(engine, 400, 200);
      equal(at(250, 100).map(n => n === 255), color.map(n => n === 1), 'middle');
      equal(at(190, 100), [255, 255, 255], 'outside');
      // Going into the line, the color only gets darker.
      for (let x = 230; x > 200; x--) {
        const here = at(x, 100);
        check(here[1] < 40 && here[off] < 40, `pixel ${x} is ${here}, separate layers: ${separate}`);
        check(here[on] <= at(x + 1, 100)[on] + 2, `pixel ${x} is lighter`);
      }
    }
  }
});

test('a partly opaque fill mixes with what is there', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawBox(engine, 20, 20, 120, 120);
  await fill(engine, 60, 60, RED, 0.5);
  const [r, g] = (await pixels(engine, 200, 200))(60, 60);
  check(r === 255 && Math.abs(g - 128) <= 1, `${r}, ${g}`);
});

test('the mask protects what it covers, while drawing and after, and can be inverted', async () => {
  for (const inverted of [false, true]) {
    const engine = await Engine.create(device, FORMAT);
    const wide = makeBrush('pen', {size: 40, color: '#000000', opacity: 1});
    engine.editingMask = true;
    drawLine(engine, [[100, 60], [100, 180]], 0.5, wide);
    engine.endStroke();
    engine.editingMask = false;
    equal([engine.mask.tiles.size, engine.activeLayer.tiles.size], [1, 0], 'tiles');
    engine.updateLayer(engine.mask, {inverted});
    drawLine(engine, [[40, 100], [480, 100]], 0.5, wide);
    engine.addSegments(engine.stroke.path.finish());
    const live = await screenshot(engine, new View(), 550, 200);
    engine.endStroke();
    const {dark, bytes} = await screenshot(engine, new View(), 550, 200);
    check(maxDifference(live.bytes, bytes) <= 2, 'changed when the pen lifted');
    const [covered, open] = inverted ? [255, 0] : [0, 255];
    equal([dark(100, 100), dark(50, 100), dark(400, 100)], [covered, open, open], 'darkness');
    equal(engine.activeLayer.tiles.size, inverted ? 1 : 2, 'layer tiles');

    // It also protects from erasing and filling.
    drawLine(engine, [[40, 100], [480, 100]], 1, makeBrush('eraser', {size: 100}));
    engine.endStroke();
    const erased = await screenshot(engine, new View(), 550, 200);
    equal([erased.dark(100, 100), erased.dark(400, 100)], [0, 0], 'after erasing');
  }
});

test('fills stop at the mask, and can fill the mask itself', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawBox(engine, 20, 20, 1000, 1000);
  drawLine(engine, [[20, 500], [1000, 500]]);  // The mask ignores this.
  engine.endStroke();
  engine.editingMask = true;
  check(await fill(engine, 600, 300, RED, 1), 'the drawing did not enclose anything');
  equal([engine.mask.tiles.has('1,1'), engine.mask.tiles.has('1,3')], [true, false], 'enclosed by the drawing');
  engine.undo();
  drawBox(engine, 300, 300, 900, 900);
  check(await fill(engine, 600, 600, RED, 1), 'the mask did not change');
  check(Array.from(engine.mask.tiles.values()).some(tile => tile.color), 'no solid tiles');
  engine.editingMask = false;
  await fill(engine, 100, 100, RED, 1);
  let at = await pixels(engine, 1100, 1100);
  equal([at(600, 400), at(600, 600), at(100, 100), at(980, 400)],
        [[255, 255, 255], [255, 255, 255], [255, 0, 0], [255, 0, 0]], 'colors');
  engine.undo();
  engine.updateLayer(engine.mask, {inverted: true});
  await fill(engine, 100, 100, RED, 1);
  at = await pixels(engine, 1100, 1100);
  equal([at(600, 400), at(100, 100)], [[255, 0, 0], [255, 255, 255]], 'inverted');
  engine.updateLayer(engine.mask, {inverted: false});
  check(engine.clearMask(), 'nothing to clear');
  equal([engine.mask.tiles.size, engine.protection()], [0, 0], 'cleared');
  engine.undo();
  check(engine.mask.tiles.size > 0, 'clearing did not undo');
});

test('the tint shows exactly what is protected', async () => {
  const engine = await Engine.create(device, FORMAT);
  engine.editingMask = true;
  drawLine(engine, [[300, 100], [301, 100]], 0.5, makeBrush('pen', {size: 40, color: '#000000', opacity: 1}));
  for (const inverted of [false, true]) {
    for (const scale of [1, 0.25]) {
      const texture = device.createTexture({size: [600, 300], format: 'rgba8unorm',
                                            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC});
      engine.draw(texture.createView(), 600, 300, Object.assign(new View(), {scale, x: -10, y: -10}),
                  {present: engine.pipelines.presentRGBA, tint: 1, inverted});
      const buffer = device.createBuffer({size: 2560 * 300, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({texture}, {buffer, bytesPerRow: 2560}, [600, 300]);
      device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(buffer.getMappedRange());
      const tinted = (x, y) => bytes[Math.round((y + 10) * scale) * 2560 + Math.round((x + 10) * scale) * 4 + 1] < 100;
      for (const [x, y, covered] of [[300, 100, true], [240, 100, false], [500, 100, false], [30, 270, false]]) {
        equal(tinted(x, y), covered !== inverted, `at ${x}, ${y}, inverted ${inverted}, scale ${scale}`);
      }
    }
  }
});

// drawAt draws a short line in the tile n places from the origin.
function drawAt(engine, n) {
  drawLine(engine, [[n * TILE_SIZE + 100, 100], [n * TILE_SIZE + 150, 100]]);
  engine.endStroke();
}

const placesOf = tiles => Array.from(tiles.keys()).sort();

test('animated layers have a drawing for each frame, and share the frames', async () => {
  const engine = await Engine.create(device, FORMAT);
  const [sketch] = engine.layers;
  drawAt(engine, 0);
  engine.setAnimated(sketch, true);
  engine.addFrame(5);
  equal([sketch.tiles.size, engine.frames.map(({at}) => at)], [0, [0, 5]], 'a new frame');
  drawAt(engine, 1);
  engine.addLayer('Paint');
  const paint = engine.activeLayer;
  engine.setAnimated(paint, true);
  drawAt(engine, 2);
  const [first, second] = engine.frames;
  engine.selectFrame(first.id);
  equal([placesOf(sketch.tiles), placesOf(paint.tiles)], [['0,0'], []], 'first frame');
  engine.selectFrame(second.id);
  equal([placesOf(sketch.tiles), placesOf(paint.tiles)], [['1,0'], ['2,0']], 'second frame');

  // A frame's drawings move with it, on every layer.
  check(engine.moveFrame(first.id, 9), 'not moved');
  equal([engine.frames.map(({at}) => at), engine.frameIndex()], [[5, 9], 0], 'moved past the other');
  check(!engine.moveFrame(first.id, 5) && !engine.addFrame(5) && !engine.addFrame(-1), 'took an occupied place');
  engine.selectFrame(first.id);
  equal(placesOf(sketch.tiles), ['0,0'], 'moved drawing');
  engine.undo();

  // Inserting makes room only if it has to.
  engine.selectFrame(first.id);
  engine.insertFrame();
  equal(engine.frames.map(({at}) => at), [0, 1, 5], 'inserted');
  engine.selectFrame(first.id);
  engine.insertFrame();
  equal([engine.frames.map(({at}) => at), engine.frameIndex()], [[0, 1, 2, 6], 1], 'inserted again');
});

test('undo goes back to the frame that changed, and brings back deleted ones', async () => {
  const engine = await Engine.create(device, FORMAT);
  const [layer] = engine.layers;
  engine.setAnimated(layer, true);
  drawAt(engine, 0);
  const first = engine.activeFrame;
  engine.addFrame(3);
  const second = engine.activeFrame;
  drawAt(engine, 1);
  engine.selectFrame(first);
  engine.undo();
  equal([engine.activeFrame === second, layer.tiles.size], [true, 0], 'undid the other frame');
  engine.redo();
  engine.deleteFrame();
  equal([engine.frames.length, placesOf(layer.tiles)], [1, ['0,0']], 'deleted');
  check(!engine.deleteFrame(), 'deleted the last frame');
  engine.undo();
  equal([engine.frames.length, engine.activeFrame === second, placesOf(layer.tiles)], [2, true, ['1,0']], 'brought back');
  engine.setAnimated(layer, false);
  equal([layer.drawings, placesOf(layer.tiles)], [null, ['1,0']], 'keeps what is showing');
  engine.undo();
  engine.selectFrame(first);
  equal(placesOf(layer.tiles), ['0,0'], 'other drawings are back');
});

test('frames’ memory is all accounted for, whatever is undone', async () => {
  const engine = await Engine.create(device, FORMAT);
  const {history, tilePool} = engine;
  const used = () => tilePool.pages.length * 64 - tilePool.free.length - 1;
  // Each tile that can still be reached, once.
  const reachable = () => {
    const tiles = new Set();
    const addAll = layers => layers.forEach(({tiles: only, drawings}) =>
      (drawings ? Array.from(drawings.values()) : [only]).forEach(each => each.forEach(tile => tiles.add(tile))));
    addAll(engine.layers);
    for (const entry of [...history.done, ...history.undone]) {
      if (entry.kind === 'tiles') {
        entry.changes.forEach(({before, after}) => [before, after].forEach(tile => tile && tiles.add(tile)));
      } else if (entry.kind === 'layers') {
        addAll([...entry.before.contents, ...entry.after.contents]);
      }
    }
    return tiles;
  };
  let seed = 7;
  const random = n => {
    seed = seed * 48271 % 2147483647;
    return seed % n;
  };
  history.maxTiles = 6;
  for (let i = 0; i < 400; i++) {
    [
      () => drawAt(engine, random(3)),
      () => drawAt(engine, random(3)),
      () => engine.addFrame(random(12)),
      () => engine.deleteFrame(),
      () => engine.moveFrame(engine.activeFrame, random(12)),
      () => engine.selectFrame(engine.frames[random(engine.frames.length)].id),
      () => engine.setAnimated(engine.activeLayer, random(4) > 0),
      () => engine.layers.length < 4 && engine.addLayer('More'),
      () => engine.deleteLayer(),
      () => engine.undo(),
      () => engine.undo(),
      () => engine.redo(),
    ][random(12)]();
    const tiles = reachable();
    check(!Array.from(tiles).some(tile => tile.released), `step ${i} freed a tile in use`);
    equal(used(), tiles.size, `tiles in use at step ${i}`);
    for (const {tiles: now, drawings} of engine.layers) {
      check(!drawings || (drawings.size === engine.frames.length && now === drawings.get(engine.activeFrame)),
            `wrong drawing at step ${i}`);
    }
  }
  engine.replaceSketch([newLayer('A')], null);
  equal(used(), 0, 'after starting over');
});

test('onion skins show the frames before and after, faintly', async () => {
  const engine = await Engine.create(device, FORMAT);
  engine.setAnimated(engine.activeLayer, true);
  for (const n of [0, 1, 2]) {
    engine.addFrame(n);
    engine.selectFrame(engine.frames[n].id);
    drawAt(engine, n);
  }
  engine.selectFrame(engine.frames[1].id);
  for (const [previous, next] of [[false, false], [true, false], [false, true], [true, true]]) {
    engine.onion = {previous, next};
    const texture = device.createTexture({size: [800, 200], format: FORMAT,
                                          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC});
    engine.draw(texture.createView(), 800, 200, new View(), {layers: engine.withOnion(0.3)});
    const buffer = device.createBuffer({size: 3328 * 200, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({texture}, {buffer, bytesPerRow: 3328}, [800, 200]);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(buffer.getMappedRange());
    const dark = [0, 1, 2].map(n => 255 - bytes[100 * 3328 + (n * TILE_SIZE + 125) * 4]);
    const faint = 0.3 * dark[1];
    check(dark[1] > 200 && Math.abs(dark[0] - (previous ? faint : 0)) <= 2 && Math.abs(dark[2] - (next ? faint : 0)) <= 2,
          `darkness ${dark}, previous ${previous}, next ${next}`);
  }
  // They aren't part of the picture.
  const {dark} = await screenshot(engine, new View(), 800, 200);
  equal([dark(125, 100), dark(2 * TILE_SIZE + 125, 100)], [0, 0], 'without onion skins');
});

test('animation is saved, in files and by autosave', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawAt(engine, 0);
  engine.addLayer('Moving');
  engine.setAnimated(engine.activeLayer, true);
  drawAt(engine, 1);
  engine.addFrame(4);
  drawAt(engine, 2);
  drawAt(engine, 3);
  engine.addFrame(9);
  engine.selectFrame(engine.frames[1].id);
  engine.onion = {previous: true, next: false};
  const describe = ({layers, frames, onion, frameIndex}, each) => ({
    layers: layers.map(({tiles, drawings}) => [placesOf(tiles), drawings && Array.from(drawings.values(), placesOf)]),
    frames: frames.map(({at}) => at), onion, active: each.frameIndex(),
  });
  const want = describe(engine, engine);
  equal([want.frames, want.layers[1][1], want.active], [[0, 4, 9], [['1,0'], ['2,0', '3,0'], []], 1], 'before saving');

  const file = await writeSketch(engine, new View(), new Guides());
  const opened = await Engine.create(device, FORMAT);
  await readSketch(opened, file);
  equal(describe(opened, opened), want, 'opened');

  const name = 'test-' + crypto.randomUUID();
  const saver = new Autosave(engine, new View(), new Guides(), new References(), () => {}, name);
  await saver.start();
  await saver.save();
  const restored = await Engine.create(device, FORMAT);
  const loader = new Autosave(restored, new View(), new Guides(), new References(), () => {}, name);
  loader.database = saver.database;
  await loader.restore();
  equal(describe(restored, restored), want, 'restored');
  saver.database.close();
  indexedDB.deleteDatabase(name);
});

test('files from before there were masks still open', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawLine(engine, [[50, 50], [400, 90]]);
  engine.endStroke();
  const file = await writeSketch(engine, new View(), new Guides());
  const {header, dataStart} = await readHeader(file);
  delete header.mask;
  delete header.timeline;
  const old = new TextEncoder().encode(JSON.stringify({...header, version: 1}));
  const length = new DataView(new ArrayBuffer(8));
  length.setBigUint64(0, BigInt(old.length), true);
  const opened = await Engine.create(device, FORMAT);
  await readSketch(opened, new Blob([length.buffer, old, file.slice(dataStart)]));
  equal([opened.activeLayer.tiles.size, opened.mask.tiles.size, opened.protection()], [2, 0, 0], 'opened');
});

test('solid tiles and the mask are saved, in files and by autosave', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawBox(engine, 20, 20, 1000, 1000);
  await fill(engine, 600, 600, RED, 1);
  engine.editingMask = true;
  drawLine(engine, [[50, 50], [90, 90]]);
  engine.endStroke();
  engine.updateLayer(engine.mask, {inverted: true});
  const describe = ({layers: [layer], mask}) => ({
    solid: Array.from(layer.tiles.values()).filter(tile => tile.color).map(tile => [tile.x, tile.y, ...tile.color]).sort(),
    tiles: layer.tiles.size, mask: [mask.visible, mask.inverted, mask.tiles.size],
  });
  const want = describe(engine);
  equal([want.solid.length, want.mask], [4, [true, true, 1]], 'before saving');

  const file = await writeSketch(engine, new View(), new Guides());
  const opened = await Engine.create(device, FORMAT);
  await readSketch(opened, file);
  equal(describe(opened), want, 'opened');
  check(maxDifference((await screenshot(engine, new View(), 600, 600)).bytes,
                      (await screenshot(opened, new View(), 600, 600)).bytes) === 0, 'it looks different');

  const name = 'test-' + crypto.randomUUID();
  const saver = new Autosave(engine, new View(), new Guides(), new References(), () => {}, name);
  await saver.start();
  await saver.save();
  const stored = saver.savedTiles.size;
  equal(stored, want.tiles - 4 + 1, 'stored tiles');
  const restored = await Engine.create(device, FORMAT);
  const loader = new Autosave(restored, new View(), new Guides(), new References(), () => {}, name);
  loader.database = saver.database;
  await loader.restore();
  equal(describe(restored), want, 'restored');
  saver.database.close();
  indexedDB.deleteDatabase(name);
});

test('a saved file opens as the same sketch, and drawing during the save is left out', async () => {
  const engine = await sampleSketch();
  const same = await sampleSketch();
  const view = new View();
  view.zoomTo(2, 100, 50);
  const guides = new Guides();
  guides.use('bezier', AREA);
  guides.use('line', AREA);
  const wanted = JSON.stringify(guides);
  const saving = writeSketch(engine, view, guides);
  guides.movePoint(0, -5, -5);
  engine.history.maxTiles = 0;
  for (let i = 0; i < 5; i++) {
    drawLine(engine, [[0, i], [90000, i]]);
    engine.endStroke();
  }
  const file = await saving;
  const opened = await Engine.create(device, FORMAT);
  const read = await readSketch(opened, file);
  equal(read.view, {x: view.x, y: view.y, scale: 2}, 'view');
  const loaded = new Guides();
  loaded.load(read.guides);
  equal(JSON.stringify(loaded), wanted, 'guides');
  loaded.load(undefined);
  equal(loaded, new Guides(), 'guides from an older file');
  await sameSketch(same, opened);
  equal(engine.heldTiles.length, 0, 'tiles still held');
});

// testPicture resolves to a reference image that is red on its left half and blue
// on the right.
async function testPicture(width, height) {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ff0000';
  context.fillRect(0, 0, width / 2, height);
  context.fillStyle = '#0000ff';
  context.fillRect(width / 2, 0, width / 2, height);
  return importPicture(new File([await canvas.convertToBlob()], 'test.png'));
}

test('pictures are opened, shrunk if they are huge, and refused if they aren’t pictures', async () => {
  const {element: small} = await testPicture(60, 30);
  equal([small.naturalWidth, small.naturalHeight], [60, 30], 'small');
  const {element: huge} = await testPicture(8192, 100);
  equal([huge.naturalWidth, huge.naturalHeight], [4096, 50], 'huge');
  const error = await importPicture(new File(['not a picture'], 'x.png')).then(() => null, err => err);
  check(error && error.message.includes('x.png'), 'text was accepted');
});

test('reference images are placed in view, picked from the top, and scaled from a corner', () => {
  const area = {x: 100, y: 200, width: 1000, height: 500};
  equal(placeIn(area, 1, {naturalWidth: 100, naturalHeight: 50}), {x: 550, y: 425, width: 100, height: 50}, 'small');
  equal(placeIn(area, 1, {naturalWidth: 4000, naturalHeight: 1000}), {x: 350, y: 387.5, width: 500, height: 125}, 'big');
  equal(placeIn(area, 4, {naturalWidth: 100, naturalHeight: 40}), {x: 587.5, y: 445, width: 25, height: 10}, 'zoomed in');

  const references = new References();
  references.load([{id: 'a', x: 0, y: 0, width: 100, height: 100}, {id: 'b', x: 50, y: 50, width: 100, height: 100}]);
  equal([[10, 10], [75, 75], [120, 120], [120, 10]].map(([x, y]) => (references.at({x, y}) || {}).id),
        ['a', 'b', 'b', undefined], 'picked');

  const image = {x: 10, y: 20, width: 200, height: 100};
  for (let corner = 0; corner < 4; corner++) {
    const from = cornersOf(image)[corner];
    const fixed = cornersOf(image)[(corner + 2) % 4];
    for (const factor of [0.5, 3]) {
      const scaled = scaledBy(image, corner, (from.x - fixed.x) * (factor - 1), (from.y - fixed.y) * (factor - 1), 1);
      equal([scaled.width, scaled.height, cornersOf(scaled)[(corner + 2) % 4]], [200 * factor, 100 * factor, fixed],
            `corner ${corner} by ${factor}`);
    }
    // Dragged past the opposite corner.
    const least = scaledBy(image, corner, (fixed.x - from.x) * 2, (fixed.y - from.y) * 2, 1);
    equal([least.width, least.height, cornersOf(least)[(corner + 2) % 4]], [32, 16, fixed], `corner ${corner} too far`);
  }
});

test('without paper, only what is drawn is opaque', async () => {
  const engine = await Engine.create(device, FORMAT);
  drawLine(engine, [[20, 50], [80, 50]], 1, makeBrush('pen', {size: 30, color: '#000000', opacity: 1}));
  engine.endStroke();
  const alphas = async options => {
    const texture = device.createTexture({size: [100, 100], format: FORMAT,
                                          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC});
    engine.draw(texture.createView(), 100, 100, new View(), options);
    const buffer = device.createBuffer({size: 512 * 100, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({texture}, {buffer, bytesPerRow: 512}, [100, 100]);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(buffer.getMappedRange());
    return [bytes[512 * 50 + 50 * 4 + 3], bytes[512 * 5 + 50 * 4 + 3]];
  };
  equal(await alphas({}), [255, 255], 'with paper');
  equal(await alphas({paper: false}), [255, 0], 'without paper');
});

test('reference images are saved, in files and by autosave', async () => {
  const engine = await sampleSketch();
  const references = new References();
  references.load([{...await testPicture(60, 30), x: -5.5, y: 7, width: 120, height: 60, opacity: 0.5},
                   {...await testPicture(20, 40), x: 1, y: 2, width: 20, height: 40, opacity: 1}]);
  const describe = list => Promise.all(list.map(async ({x, y, width, height, opacity, blob, element}) =>
    [x, y, width, height, opacity, element.naturalWidth, element.naturalHeight, blob.type,
     Array.from(new Uint8Array(await blob.arrayBuffer())).join()]));
  const want = await describe(references.list);

  const file = await writeSketch(engine, new View(), new Guides(), references.list);
  const opened = await Engine.create(device, FORMAT);
  equal(await describe((await readSketch(opened, file)).images), want, 'opened');
  await sameSketch(engine, opened);

  // Damage only the last image, which ends the file.
  const bytes = new Uint8Array(await file.arrayBuffer());
  bytes.fill(0, bytes.length - references.list[1].blob.size);
  const other = await Engine.create(device, FORMAT);
  const layers = other.layers;
  const error = await readSketch(other, new Blob([bytes])).then(() => null, err => err);
  check(error && other.layers === layers, 'a damaged image was accepted, or changed the sketch');

  const name = 'test-' + crypto.randomUUID();
  const saver = new Autosave(engine, new View(), new Guides(), references, () => {}, name);
  await saver.start();
  await saver.save();
  const restore = async () => {
    const restored = new References();
    const loader = new Autosave(await Engine.create(device, FORMAT), new View(), new Guides(), restored, () => {}, name);
    loader.database = saver.database;
    await loader.restore();
    return restored;
  };
  equal(await describe((await restore()).list), want, 'restored');
  // Removing an image cleans it up, and undoing that saves it again.
  const {list} = references;
  const stored = saver.savedTiles.size;
  references.list = list.slice(1);
  await saver.save();
  equal(saver.savedTiles.size, stored - 1, 'stored after removing one');
  equal(await describe((await restore()).list), want.slice(1), 'restored after removing one');
  references.list = list;
  await saver.save();
  equal(await describe((await restore()).list), want, 'restored after undoing');
  saver.database.close();
  indexedDB.deleteDatabase(name);
});

test('the pencil is thin and faint, or wider and darker with pressure, unlike the pen', async () => {
  // How dark the middle of a level line is, and how wide it is at half of that.
  const measure = async (strokes, tool = 'pencil', opacity = 1) => {
    const engine = await Engine.create(device, FORMAT);
    for (const [points, pressure] of strokes) {
      drawLine(engine, points, pressure, makeBrush(tool, {size: 20, color: '#000000', opacity}));
      engine.endStroke();
    }
    const {dark: darkness} = await screenshot(engine, new View(), 200, 100);
    const middle = darkness(100, 50);
    let width = 0;
    for (let y = 0; y < 100; y++) {
      width += darkness(100, y) > middle / 2 ? 1 : 0;
    }
    return {middle, width};
  };
  const line = [[20, 50], [180, 50]];
  const [light, medium, hard] = await Promise.all([0.15, 0.5, 1].map(p => measure([[line, p]])));
  check(light.middle > 15 && light.middle < 60, `a light touch gives ${light.middle}`);
  check(medium.middle > 100 && medium.middle < 160, `a medium one gives ${medium.middle}`);
  equal(hard.middle, 255, 'a hard one');
  check(light.width < medium.width && medium.width < hard.width && hard.width < light.width * 2,
        `widths are ${light.width}, ${medium.width}, ${hard.width}`);
  equal((await measure([[line, 0.15]], 'pen')).middle, 255, 'a light touch of the pen');

  const back = await measure([[[...line, ...line.toReversed()], 0.5]]);
  check(Math.abs(back.middle - medium.middle) <= 1, 'one stroke darkened where it overlaps');
  const twice = await measure([[line, 0.5], [line, 0.5]]);
  check(twice.middle > medium.middle + 30, 'a second stroke didn’t darken the first');
  const half = await measure([[line, 0.5]], 'pencil', 0.5);
  check(Math.abs(half.middle - medium.middle / 2) <= 2, 'opacity doesn’t scale it');
});

test('the pencil fades evenly as the pressure changes', async () => {
  const engine = await Engine.create(device, FORMAT);
  engine.beginStroke(makeBrush('pencil', {size: 20, color: '#000000', opacity: 1}));
  for (let i = 0; i <= 20; i++) {
    engine.extendStroke(20 + i * 20, 50, i / 20);
  }
  engine.endStroke();
  const {dark: darkness} = await screenshot(engine, new View(), 440, 100);
  for (let x = 30; x < 410; x++) {
    const step = darkness(x, 50) - darkness(x - 1, 50);
    check(step >= 0 && step <= 3, `it jumps by ${step} at ${x}`);
  }
  check(darkness(30, 50) < 30 && darkness(410, 50) > 230, 'it doesn’t go from light to dark');
});

test('damaged files are refused, and leave the sketch alone', async () => {
  const guides = new Guides();
  guides.use('bezier', AREA);
  guides.use('line', AREA);
  const good = new Uint8Array(await (await writeSketch(await sampleSketch(), new View(), guides)).arrayBuffer());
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
    'too few drawings': withHeader(h => { h.layers[0].drawings = []; }),
    'frames out of order': withHeader(h => { h.timeline.frames = [3, 1]; }),
    'image without data': withHeader(h => {
      h.images = [{x: 0, y: 0, width: 1, height: 1, opacity: 1, type: 'image/png', offsets: [0, 1e9]}];
    }),
    'image with no size': withHeader(h => {
      h.images = [{x: 0, y: 0, width: 0, height: 1, opacity: 1, type: 'image/png', offsets: [0, 10]}];
    }),
    'unknown kind of image': withHeader(h => {
      h.images = [{x: 0, y: 0, width: 1, height: 1, opacity: 1, type: 'image/svg+xml', offsets: [0, 10]}];
    }),
    'missing frame': withHeader(h => { h.timeline.active = 5; }),
    'newer version': withHeader(h => { h.version = 5; }),
    'other tile size': withHeader(h => { h.tileSize = 128; }),
    'no layers': withHeader(h => { h.layers = []; }),
    'bad active layer': withHeader(h => { h.activeLayer = 9; }),
    'bad scale': withHeader(h => { h.view.scale = 0; }),
    'unknown guide': withHeader(h => { h.guides.active = 'toString'; }),
    'guide with a missing point': withHeader(h => { h.guides.settings.line.points.pop(); }),
    'guide point that isn’t a number': withHeader(h => { h.guides.settings.line.points[0].x = null; }),
    'up direction that isn’t a number': withHeader(h => { h.guides.settings.line.up = 'up'; }),
    'corner that isn’t true or false': withHeader(h => { h.guides.settings.bezier.points[1].cusp = 1; }),
    'control point that isn’t one': withHeader(h => { h.guides.settings.bezier.points[1].in = {x: 1}; }),
    'active guide without settings': withHeader(h => { h.guides.settings = {}; }),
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
  await readSketch(engine, withHeader(h => { delete h.guides; }));
});

test('autosave restores the sketch, and only writes what changed', async () => {
  const name = 'websketch-test-' + crypto.randomUUID();
  const statuses = [];
  const engine = await sampleSketch();
  const guides = new Guides();
  guides.use('circle', AREA);
  const autosave = new Autosave(engine, new View(), guides, new References(),
                                (status, message) => statuses.push(message || status), name);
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

  // Changes are written at once when the page may be about to go away, even those
  // made while already saving.
  drawLine(engine, [[10, 10], [100, 200]]);
  engine.endStroke();
  autosave.changed();
  const flushing = autosave.flush();
  engine.addLayer('Late');
  autosave.changed();
  autosave.flush();
  await flushing;
  equal([statuses.at(-1), autosave.timer], ['saved', 0], 'status after flushing');

  // The first one still holds the lock on the name, as another tab would.
  const other = new Autosave(await Engine.create(device, FORMAT), new View(), new Guides(), new References(), () => {},
                             name);
  check(!await other.start() && !other.enabled, 'two tabs are saving to the same place');
  other.database = autosave.database;
  check(await other.restore(), 'nothing was restored');
  equal(other.guides, guides, 'guides');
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
