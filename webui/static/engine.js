// The painting engine: owns the sketch's pixels, and draws them.
//
// A stroke in progress is kept apart from the sketch, as a mask of how strongly
// it covers each pixel.  It is shown on top of the active layer while drawing,
// and merged into the layer's tiles when it ends.

import {loadShader} from './gpu.js';
import {History, drawingsOf} from './history.js';
import {Spray} from './spray.js';
import {StrokePath} from './stroke-path.js';
import {LEVELS, TILE_SIZE, TilePool, tileKey, tileRange} from './tiles.js';

const PAPER = {r: 1, g: 1, b: 1, a: 1};

// How many tiles to keep for undoing.  Each takes about a third of a megabyte.
const MAX_UNDO_TILES = 800;

// The most occlusion queries WebGPU allows in one set.
const MAX_QUERIES = 4096;

// How each shape of brush is drawn into the stroke mask.  A mark is what a shape
// is made of: line segments, or dabs.
const SHAPES = {
  line: {
    floats: 9,
    bounds: ({a, b, ra, rb, softness}) => ({a, b, reach: Math.max(ra, rb) + softness}),
    write: ({a, b, ra, rb, sa, sb, softness}, left, top, out) =>
      out.push(a.x - left, a.y - top, ra, sa, b.x - left, b.y - top, rb, sb, softness),
  },
  spray: {
    floats: 6,
    bounds: dab => ({a: dab, b: dab, reach: Math.hypot(dab.axisX, dab.axisY)}),
    write: (dab, left, top, out) =>
      out.push(dab.x - left, dab.y - top, dab.axisX, dab.axisY, dab.minor, dab.alpha),
  },
};

// How much the strength of a line changes in one mark.
const MAX_STRENGTH_STEP = 0.01;

const FLOATS_PER_PLACED_TILE = 6;
const FLOATS_PER_TINT = 8;

// The sheet is drawn at the nearest level, so it can be this much larger than
// the screen.
const MAX_SHEET_RATIO = Math.SQRT2;

// VertexBuffer is a GPU buffer that is refilled from scratch, at most once per
// submission.
class VertexBuffer {
  constructor(device) {
    this.device = device;
    this.buffer = null;
  }

  fill(numbers) {
    const data = new Float32Array(numbers);
    if (!this.buffer || this.buffer.size < data.byteLength) {
      if (this.buffer) {
        this.buffer.destroy();
      }
      this.buffer = this.device.createBuffer({
        size: Math.max(4096, data.byteLength * 2),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
    }
    this.device.queue.writeBuffer(this.buffer, 0, data);
    return this.buffer;
  }
}

// lineMarks returns the marks for a segment of a line.  Its round ends would show
// where the strength changes, so each mark only changes it a little.
function lineMarks(brush, {a, b}) {
  const ends = [a, b].map(({x, y, p}) => ({x, y, r: brush.radius(p), s: brush.strength(p)}));
  const count = Math.max(1, Math.ceil(Math.abs(ends[1].s - ends[0].s) / MAX_STRENGTH_STEP));
  const at = i => {
    const point = {};
    for (const field of ['x', 'y', 'r', 's']) {
      point[field] = i === count ? ends[1][field] : ends[0][field] + (ends[1][field] - ends[0][field]) * i / count;
    }
    return point;
  };
  const marks = [];
  for (let i = 0; i < count; i++) {
    const from = at(i);
    const to = at(i + 1);
    marks.push({a: from, b: to, ra: from.r, rb: to.r, sa: from.s, sb: to.s, softness: brush.softness});
  }
  return marks;
}

export class Engine {
  // create returns an engine whose draw method targets textures of targetFormat.
  static async create(device, targetFormat) {
    const [segments, dabs, tiles] = await Promise.all([
      loadShader(device, 'shaders/segments.wgsl'),
      loadShader(device, 'shaders/dabs.wgsl'),
      loadShader(device, 'shaders/tiles.wgsl'),
    ]);
    const instances = (floats, formats) => {
      const attributes = [];
      let offset = 0;
      formats.forEach((count, shaderLocation) => {
        attributes.push({shaderLocation, offset, format: count === 1 ? 'float32' : 'float32x' + count});
        offset += count * 4;
      });
      return [{arrayStride: floats * 4, stepMode: 'instance', attributes}];
    };
    const fullscreen = (entryPoint, format) => device.createRenderPipelineAsync({
      label: entryPoint,
      layout: 'auto',
      vertex: {module: tiles, entryPoint: 'fullscreen'},
      fragment: {module: tiles, entryPoint, targets: [{format}]},
    });
    const strongest = {srcFactor: 'one', dstFactor: 'one', operation: 'max'};
    const over = {srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add'};

    const buildUp = {srcFactor: 'one', dstFactor: 'one-minus-src', operation: 'add'};
    const marks = (label, module, floats, formats, blend) => device.createRenderPipelineAsync({
      label,
      layout: 'auto',
      vertex: {module, entryPoint: 'vertex', buffers: instances(floats, formats)},
      fragment: {module, entryPoint: 'fragment',
                 targets: [{format: 'r16float', blend: {color: blend, alpha: blend}}]},
      primitive: {topology: 'triangle-strip'},
    });

    const names = ['line', 'spray', 'merge', 'shrinkTile', 'shrinkMask', 'composite', 'tint', 'present', 'presentRGBA'];
    const built = await Promise.all([
      marks('line', segments, SHAPES.line.floats, [4, 4, 1], strongest),
      marks('spray', dabs, SHAPES.spray.floats, [2, 2, 2], buildUp),
      fullscreen('merge', 'rgba8unorm'),
      fullscreen('shrink', 'rgba8unorm'),
      fullscreen('shrink', 'r16float'),
      device.createRenderPipelineAsync({
        label: 'composite',
        layout: 'auto',
        vertex: {module: tiles, entryPoint: 'place_tile', buffers: instances(FLOATS_PER_PLACED_TILE, [2, 3, 1])},
        fragment: {module: tiles, entryPoint: 'composite',
                   targets: [{format: 'rgba8unorm', blend: {color: over, alpha: over}}]},
        primitive: {topology: 'triangle-strip'},
      }),
      device.createRenderPipelineAsync({
        label: 'tint',
        layout: 'auto',
        vertex: {module: tiles, entryPoint: 'place_tint', buffers: instances(FLOATS_PER_TINT, [2, 2, 2, 2])},
        fragment: {module: tiles, entryPoint: 'tint',
                   targets: [{format: 'rgba8unorm', blend: {color: over, alpha: over}}]},
        primitive: {topology: 'triangle-strip'},
      }),
      fullscreen('present', targetFormat),
      fullscreen('present', 'rgba8unorm'),
    ]);
    return new Engine(device, Object.fromEntries(names.map((name, i) => [name, built[i]])));
  }

  constructor(device, pipelines) {
    this.device = device;
    this.pipelines = pipelines;
    this.tilePool = new TilePool(device, 'rgba8unorm');
    this.maskPool = new TilePool(device, 'r16float');

    // From the bottom up.  This list is replaced, not modified, when layers are
    // added, removed or moved.
    this.layers = [newLayer('Layer 1')];
    this.activeLayer = this.layers[0];
    // The timeline, which every animated layer shares: {id, at} in order, where at
    // is a whole number.  Each frame shows until the next one.  There is always at
    // least one.  Like layers, this list is replaced, not modified.
    Object.assign(this, newTimeline());  // frames, activeFrame and onion.
    this.mask = newMask();
    this.editingMask = false;  // Whether strokes change the mask, not a layer.
    this.solids = new Map();   // {slot, uses} shared by the solid tiles of a color.
    this.stroke = null;
    this.history = new History(tile => this.releaseTile(tile), MAX_UNDO_TILES);
    this.openChange = null;  // The history entry that updateLayer can add to.

    // While holds is above zero, released tiles wait in heldTiles, so that their
    // pixels can still be read.
    this.holds = 0;
    this.heldTiles = [];

    const uniform = size => device.createBuffer({size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    this.strokeUniform = uniform(32);
    this.sheetUniform = uniform(16);
    this.screenUniform = uniform(16);
    this.markBuffer = new VertexBuffer(device);
    this.placedTileBuffer = new VertexBuffer(device);
    this.tintBuffer = new VertexBuffer(device);
    this.sampler = device.createSampler({magFilter: 'linear', minFilter: 'linear'});
    this.sheet = null;
    this.bindGroups = new Map();
  }

  // target is the layer that strokes change, which may be the mask.
  get target() {
    return this.editingMask ? this.mask : this.activeLayer;
  }

  // protection returns what the mask does to strokes: 0 for nothing, 1 to protect
  // what it covers, or 2 to protect everything else.
  protection() {
    const {visible, inverted, tiles} = this.mask;
    return this.editingMask || !visible ? 0 : inverted ? 2 : tiles.size > 0 ? 1 : 0;
  }

  // Strokes.  Positions are in world coordinates.

  beginStroke(brush) {
    this.cancelStroke();
    this.stroke = {
      brush,
      path: new StrokePath(),
      spray: brush.shape === 'spray' ? new Spray(brush) : null,
      pending: [],       // Marks not yet drawn into the mask.
      masks: new Map(),  // {x, y, slot, shrunkTo}, by tileKey.
    };
  }

  writeStrokeUniform() {
    const {brush} = this.stroke;
    this.device.queue.writeBuffer(this.strokeUniform, 0, new Float32Array(
        [...brush.color, brush.opacity, brush.erase ? 1 : 0, this.protection(), 0, 0]));
  }

  // extendStroke continues the stroke.  See StrokePath for the meaning of tilt.
  extendStroke(x, y, pressure, tiltX = 0, tiltY = 0) {
    this.addSegments(this.stroke.path.add(x, y, pressure, tiltX, tiltY));
  }

  // strokeAlong adds straight lines through points, with exact corners.
  strokeAlong(points, pressure) {
    const ends = points.map(({x, y}) => ({x, y, p: pressure, tiltX: 0, tiltY: 0}));
    this.addSegments(ends.slice(1).map((b, i) => ({a: ends[i], b})));
  }

  addSegments(segments) {
    const {brush, spray, pending} = this.stroke;
    const marks = spray ? spray.add(segments) : segments.flatMap(segment => lineMarks(brush, segment));
    for (const mark of marks) {
      pending.push(mark);
    }
  }

  endStroke() {
    const {stroke, target} = this;
    this.addSegments(stroke.path.finish());

    const encoder = this.device.createCommandEncoder();
    this.writeStrokeUniform();
    this.drawPendingMarks(encoder);
    // Erasing where there is nothing does nothing, nor does drawing where
    // everything is protected.
    const masks = Array.from(stroke.masks).filter(([key]) =>
      (!stroke.brush.erase || target.tiles.has(key)) && (this.protection() !== 2 || this.mask.tiles.has(key)));
    const changes = [];
    const queries = stroke.brush.erase && masks.length > 0 ?
        this.device.createQuerySet({type: 'occlusion', count: Math.min(MAX_QUERIES, masks.length)}) : null;
    for (const [key, mask] of masks) {
      const old = target.tiles.get(key) || null;
      const protection = this.mask.tiles.get(key);
      const slot = this.tilePool.alloc();
      this.fullscreenPass(encoder, this.pipelines.merge, this.tilePool.view(slot, 0), [
        {binding: 0, resource: {buffer: this.strokeUniform}},
        {binding: 1, resource: this.tilePool.view(old ? old.slot : this.tilePool.blank, 0)},
        {binding: 2, resource: this.maskPool.view(mask.slot, 0)},
        {binding: 9, resource: this.tilePool.view(protection ? protection.slot : this.tilePool.blank, 0)},
      ], queries && changes.length < queries.count ? {queries, index: changes.length} : null);
      this.shrink(encoder, this.pipelines.shrinkTile, this.tilePool, slot, 1, LEVELS - 1);
      const tile = newTile(mask.x, mask.y, slot);
      target.tiles.set(key, tile);
      changes.push({key, before: old, after: tile});
    }
    const visibleCounts = queries ? this.resolveQueries(encoder, queries) : null;
    this.device.queue.submit([encoder.finish()]);
    this.cancelStroke();
    if (changes.length === 0) {
      return false;
    }
    this.history.push(this.tilesEntry(target, changes));
    if (visibleCounts) {
      const tiles = changes.slice(0, queries.count).map(change => change.after);
      this.dropEmptyTiles(target.tiles, tiles, visibleCounts, queries);
    }
    return true;
  }

  resolveQueries(encoder, queries) {
    const size = queries.count * 8;
    const resolved = this.device.createBuffer({size, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC});
    const readable = this.device.createBuffer({size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    encoder.resolveQuerySet(queries, 0, queries.count, resolved, 0);
    encoder.copyBufferToBuffer(resolved, 0, readable, 0, size);
    return {resolved, readable};
  }

  // dropEmptyTiles frees the tiles that were erased completely, once the GPU has
  // said which those are.  drawing is the Map that they are in.
  async dropEmptyTiles(drawing, tiles, {resolved, readable}, queries) {
    try {
      await readable.mapAsync(GPUMapMode.READ);
    } catch (err) {
      return;  // The device was lost.
    }
    const counts = new BigUint64Array(readable.getMappedRange());
    tiles.forEach((tile, i) => {
      // The tile may already be gone, if its undo entry is.
      if (counts[i] !== 0n || tile.released) {
        return;
      }
      const key = tileKey(tile.x, tile.y);
      if (drawing.get(key) === tile) {
        drawing.delete(key);
      }
      this.history.forget(tile);
      this.releaseTile(tile);
    });
    readable.destroy();
    resolved.destroy();
    queries.destroy();
  }

  cancelStroke() {
    if (!this.stroke) {
      return;
    }
    for (const mask of this.stroke.masks.values()) {
      this.maskPool.release(mask.slot);
    }
    this.stroke = null;
  }

  // drawPendingMarks adds new marks to the stroke's mask, creating mask
  // tiles where the stroke has reached new ones.
  drawPendingMarks(encoder) {
    const {brush, pending, masks} = this.stroke;
    if (pending.length === 0) {
      return;
    }

    const byTile = new Map();
    const shape = SHAPES[brush.shape];
    for (const mark of pending) {
      const {a, b, reach} = shape.bounds(mark);
      const range = tileRange(Math.min(a.x, b.x) - reach, Math.min(a.y, b.y) - reach,
                              Math.max(a.x, b.x) + reach, Math.max(a.y, b.y) + reach);
      for (let y = range.y0; y <= range.y1; y++) {
        for (let x = range.x0; x <= range.x1; x++) {
          if (!segmentNearTile(a, b, reach, x, y)) {
            continue;
          }
          const key = tileKey(x, y);
          if (!byTile.has(key)) {
            byTile.set(key, {x, y, numbers: []});
          }
          // Measuring from the tile's corner keeps the numbers small, so they
          // are still exact far from the middle of the sketch.
          shape.write(mark, x * TILE_SIZE, y * TILE_SIZE, byTile.get(key).numbers);
        }
      }
    }
    pending.length = 0;

    const all = [];
    for (const {numbers} of byTile.values()) {
      for (const n of numbers) {
        all.push(n);
      }
    }
    const buffer = this.markBuffer.fill(all);

    let first = 0;
    for (const [key, {x, y, numbers}] of byTile) {
      let mask = masks.get(key);
      const loadOp = mask ? 'load' : 'clear';
      if (!mask) {
        mask = {x, y, slot: this.maskPool.alloc(), shrunkTo: 0};
        masks.set(key, mask);
      }
      mask.shrunkTo = 0;
      const count = numbers.length / shape.floats;
      const pass = encoder.beginRenderPass({colorAttachments: [
        {view: this.maskPool.view(mask.slot, 0), loadOp, storeOp: 'store'},
      ]});
      pass.setPipeline(this.pipelines[brush.shape]);
      pass.setVertexBuffer(0, buffer);
      pass.draw(4, count, 0, first);
      pass.end();
      first += count;
    }
  }

  fullscreenPass(encoder, pipeline, view, entries, query = null) {
    const pass = encoder.beginRenderPass({
      colorAttachments: [{view, loadOp: 'clear', storeOp: 'store'}],
      occlusionQuerySet: query ? query.queries : undefined,
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries}));
    if (query) {
      pass.beginOcclusionQuery(query.index);
    }
    pass.draw(3);
    if (query) {
      pass.endOcclusionQuery();
    }
    pass.end();
  }

  // shrink fills in levels from through to of a slot.
  shrink(encoder, pipeline, pool, slot, from, to) {
    for (let level = from; level <= to; level++) {
      this.fullscreenPass(encoder, pipeline, pool.view(slot, level),
                          [{binding: 1, resource: pool.view(slot, level - 1)}]);
    }
  }

  // Undo.  These return whether anything changed.

  undo() {
    return !this.stroke && this.apply(this.history.undo(), 'before');
  }

  redo() {
    return !this.stroke && this.apply(this.history.redo(), 'after');
  }

  apply(entry, side) {
    this.openChange = null;
    if (!entry) {
      return false;
    }
    if (entry.kind === 'other') {
      entry.restore(entry[side]);
      return true;
    }
    if (entry.kind === 'properties') {
      Object.assign(entry.layer, entry[side]);
      return true;
    }
    if (entry.kind === 'layers') {
      this.restoreStructure(entry[side]);
      return true;
    }
    // Show where the change happened.
    if (entry.frame) {
      this.selectFrame(entry.frame);
    }
    if (entry.layer !== this.mask) {
      this.activeLayer = entry.layer;
    }
    for (const change of entry.changes) {
      if (change[side]) {
        entry.drawing.set(change.key, change[side]);
      } else {
        entry.drawing.delete(change.key);
      }
    }
    return true;
  }

  // tilesEntry returns a history entry for changes to a layer's current drawing.
  tilesEntry(layer, changes) {
    return {kind: 'tiles', layer, drawing: layer.tiles, frame: layer.drawings ? this.activeFrame : null, changes};
  }

  // structure returns which layers, frames and drawings there are.
  structure() {
    const {layers, activeLayer, frames, activeFrame} = this;
    return {layers, activeLayer, frames, activeFrame,
            contents: layers.map(({tiles, drawings}) => ({tiles, drawings}))};
  }

  restoreStructure({layers, activeLayer, frames, activeFrame, contents}) {
    layers.forEach((layer, i) => Object.assign(layer, contents[i]));
    // Stay on the same frame, unless the timeline is different.
    const frame = frames === this.frames ? this.activeFrame : activeFrame;
    Object.assign(this, {layers, activeLayer, frames});
    this.selectFrame(frame);
  }

  // restructure makes an undoable change to the layers and frames.  fn must replace
  // lists and Maps of drawings, not modify them.
  restructure(fn) {
    const before = this.structure();
    fn();
    this.history.push({kind: 'layers', before, after: this.structure()});
  }

  // Layers.

  setLayers(layers, activeLayer) {
    this.restructure(() => Object.assign(this, {layers, activeLayer}));
  }

  // addLayer adds a layer above the active one.
  addLayer(name) {
    const layer = newLayer(name);
    const layers = this.layers.slice();
    layers.splice(layers.indexOf(this.activeLayer) + 1, 0, layer);
    this.setLayers(layers, layer);
  }

  // deleteLayer deletes the active layer, unless it is the only one.
  deleteLayer() {
    if (this.layers.length === 1) {
      return;
    }
    const index = this.layers.indexOf(this.activeLayer);
    const layers = this.layers.filter(layer => layer !== this.activeLayer);
    this.setLayers(layers, layers[Math.max(0, index - 1)]);
  }

  // updateLayer changes some of a layer's name, visible and opacity.  Changes to
  // the same ones undo together, until finishUpdate is called.
  updateLayer(layer, changes) {
    const open = this.openChange;
    const keys = Object.keys(changes);
    if (open && open === this.history.done.at(-1) && open.layer === layer && keys.join() === Object.keys(open.after).join()) {
      Object.assign(open.after, changes);
    } else {
      const before = Object.fromEntries(keys.map(key => [key, layer[key]]));
      this.openChange = {kind: 'properties', layer, before, after: {...changes}};
      this.history.push(this.openChange);
    }
    Object.assign(layer, changes);
  }

  finishUpdate() {
    this.openChange = null;
  }

  // moveLayer moves the active layer up (1) or down (-1).
  moveLayer(by) {
    const from = this.layers.indexOf(this.activeLayer);
    const to = from + by;
    if (to < 0 || to >= this.layers.length) {
      return;
    }
    const layers = this.layers.slice();
    layers.splice(from, 1);
    layers.splice(to, 0, this.activeLayer);
    this.setLayers(layers, this.activeLayer);
  }

  // Animation.

  // selectFrame shows a frame's drawing on every animated layer.
  selectFrame(id) {
    this.activeFrame = id;
    for (const layer of this.layers) {
      if (layer.drawings) {
        layer.tiles = layer.drawings.get(id);
      }
    }
  }

  frameIndex() {
    return this.frames.findIndex(({id}) => id === this.activeFrame);
  }

  // setAnimated gives a layer a drawing for each frame, or only one.  Either way it
  // keeps the drawing that is showing now.
  setAnimated(layer, animated) {
    if (animated === Boolean(layer.drawings)) {
      return false;
    }
    this.restructure(() => {
      layer.drawings = !animated ? null : new Map(this.frames.map(({id}) =>
        [id, id === this.activeFrame ? layer.tiles : new Map()]));
    });
    return true;
  }

  // changeFrames replaces the list of frames.  Every animated layer gets empty
  // drawings for new ones, and loses its drawings for missing ones.
  changeFrames(frames, activeFrame) {
    this.restructure(() => {
      this.frames = frames.toSorted((a, b) => a.at - b.at);
      for (const layer of this.layers) {
        if (layer.drawings) {
          layer.drawings = new Map(this.frames.map(({id}) => [id, layer.drawings.get(id) || new Map()]));
        }
      }
      this.selectFrame(activeFrame);
    });
  }

  // addFrame puts a frame at a free place on the timeline and selects it.
  addFrame(at) {
    if (!validPlace(at) || this.frames.some(frame => frame.at === at)) {
      return false;
    }
    const frame = newFrame(at);
    this.changeFrames([...this.frames, frame], frame.id);
    return true;
  }

  // insertFrame adds a frame right after the active one, and selects it.  If that
  // place is taken, later frames move along.
  insertFrame() {
    const at = this.frames[this.frameIndex()].at + 1;
    const taken = this.frames.some(frame => frame.at === at);
    const frames = this.frames.map(each => taken && each.at >= at ? {...each, at: each.at + 1} : each);
    if (!validPlace(at) || !frames.every(each => validPlace(each.at))) {
      return false;
    }
    const frame = newFrame(at);
    this.changeFrames([...frames, frame], frame.id);
    return true;
  }

  // deleteFrame deletes the active frame, unless it is the only one.
  deleteFrame() {
    if (this.frames.length === 1) {
      return false;
    }
    const index = this.frameIndex();
    const frames = this.frames.toSpliced(index, 1);
    this.changeFrames(frames, frames[Math.max(0, index - 1)].id);
    return true;
  }

  // moveFrame moves a frame to a free place on the timeline.
  moveFrame(id, at) {
    if (!validPlace(at) || this.frames.some(frame => frame.at === at)) {
      return false;
    }
    this.changeFrames(this.frames.map(frame => frame.id === id ? {id, at} : frame), this.activeFrame);
    return true;
  }

  // withOnion returns the layers to show while drawing.  If the active layer is
  // animated, onion says whether its drawings for the previous and next frames
  // show faintly below it.
  withOnion(strength) {
    const {activeLayer, frames, onion} = this;
    const index = this.frameIndex();
    const near = [onion.previous && frames[index - 1], onion.next && frames[index + 1]].filter(Boolean);
    if (!activeLayer.drawings || near.length === 0) {
      return this.layers;
    }
    const skins = near.map(({id}) =>
      ({...activeLayer, tiles: activeLayer.drawings.get(id), opacity: activeLayer.opacity * strength}));
    return this.layers.toSpliced(this.layers.indexOf(activeLayer), 0, ...skins);
  }

  // replaceSketch discards everything, including the undo history, and shows
  // layers instead.  timeline is {frames, activeFrame, onion}, if any are animated.
  replaceSketch(layers, activeLayer, mask = newMask(), timeline = newTimeline()) {
    this.cancelStroke();
    this.history.clear();
    this.discardLayers([...this.layers, this.mask]);
    this.layers = layers;
    this.activeLayer = activeLayer;
    this.mask = mask;
    this.editingMask = false;
    Object.assign(this, timeline);
    this.selectFrame(this.activeFrame);
  }

  discardLayers(layers) {
    for (const layer of layers) {
      for (const drawing of drawingsOf(layer)) {
        for (const tile of drawing.values()) {
          this.releaseTile(tile);
        }
      }
    }
  }

  // Tiles.

  // replaceTiles puts new tiles, or null to remove them, into a layer as one
  // undoable change.  replacements is a list of [key, tile].  It returns whether
  // anything changed.
  replaceTiles(layer, replacements) {
    const changes = replacements
        .map(([key, after]) => ({key, before: layer.tiles.get(key) || null, after}))
        .filter(({before, after}) => before || after);
    if (changes.length === 0) {
      return false;
    }
    const entry = this.tilesEntry(layer, changes);
    this.apply(entry, 'after');
    this.history.push(entry);
    return true;
  }

  clearMask() {
    return this.replaceTiles(this.mask, Array.from(this.mask.tiles.keys(), key => [key, null]));
  }

  releaseTile(tile) {
    tile.released = true;
    if (this.holds > 0) {
      this.heldTiles.push(tile);
    } else {
      this.freeTile(tile);
    }
  }

  freeTile({slot, color}) {
    if (color) {
      const shared = this.solids.get(color.join());
      shared.uses--;
      if (shared.uses > 0) {
        return;
      }
      this.solids.delete(color.join());
    }
    this.tilePool.release(slot);
  }

  // solidTile makes a tile that is all one color, given as four numbers from 0 to
  // 255, premultiplied by alpha.  These take hardly any memory, since all tiles of
  // the same color share a slot.
  solidTile(x, y, color, id) {
    const key = color.join();
    if (!this.solids.has(key)) {
      const slot = this.tilePool.alloc();
      const [r, g, b, a] = color.map(n => n / 255);
      const encoder = this.device.createCommandEncoder();
      for (let level = 0; level < LEVELS; level++) {
        encoder.beginRenderPass({colorAttachments: [
          {view: this.tilePool.view(slot, level), clearValue: {r, g, b, a}, loadOp: 'clear', storeOp: 'store'},
        ]}).end();
      }
      this.device.queue.submit([encoder.finish()]);
      this.solids.set(key, {slot, uses: 0});
    }
    const shared = this.solids.get(key);
    shared.uses++;
    return newTile(x, y, shared.slot, id, color);
  }

  // holdTiles keeps the pixels of all current tiles readable while fn runs, even
  // if the user goes on drawing.
  async holdTiles(fn) {
    this.holds++;
    try {
      return await fn();
    } finally {
      this.holds--;
      if (this.holds === 0) {
        this.heldTiles.forEach(tile => this.freeTile(tile));
        this.heldTiles = [];
      }
    }
  }

  // createTiles makes tiles from a list of {x, y, pixels, id}, with pixels as
  // from readTiles.  Solid tiles have color, as for solidTile, instead of pixels.
  // id is optional.
  createTiles(sources) {
    const encoder = this.device.createCommandEncoder();
    const tiles = sources.map(({x, y, pixels, color, id}) => {
      if (color) {
        return this.solidTile(x, y, color, id);
      }
      const slot = this.tilePool.alloc();
      this.device.queue.writeTexture({texture: slot.page.texture, origin: [0, 0, slot.layer]},
                                     pixels, {bytesPerRow: TILE_SIZE * 4}, [TILE_SIZE, TILE_SIZE]);
      this.shrink(encoder, this.pipelines.shrinkTile, this.tilePool, slot, 1, LEVELS - 1);
      return newTile(x, y, slot, id);
    });
    this.device.queue.submit([encoder.finish()]);
    return tiles;
  }

  // Display.

  // draw shows the part of the sketch seen through view on target, a texture
  // view of width by height pixels.  tint shows the mask, if set, with that
  // strength from 0 to 1.  inverted says whether to tint what it doesn't cover.
  // Without paper, what the layers don't cover is transparent instead of white.
  draw(target, width, height, view,
       {present = this.pipelines.present, layers = this.layers, tint = 0, inverted = false, paper = true} = {}) {
    const encoder = this.device.createCommandEncoder();
    const level = Math.min(LEVELS - 1, Math.max(0, Math.round(-Math.log2(view.scale))));
    const reduction = 2 ** level;

    if (this.stroke) {
      this.writeStrokeUniform();
      this.drawPendingMarks(encoder);
      for (const mask of this.stroke.masks.values()) {
        if (mask.shrunkTo < level) {
          this.shrink(encoder, this.pipelines.shrinkMask, this.maskPool, mask.slot, mask.shrunkTo + 1, level);
          mask.shrunkTo = level;
        }
      }
    }

    // Start on a whole screen pixel, so that nothing blurs at 100%.
    const left = Math.round(view.x * view.scale) / view.scale / reduction;
    const top = Math.round(view.y * view.scale) / view.scale / reduction;
    const scale = view.scale * reduction;
    // The sheet has a pixel to spare on each side, for blending at the edges.
    const sheetX = Math.floor(left) - 1;
    const sheetY = Math.floor(top) - 1;
    this.resizeSheet(width, height);
    const usedWidth = Math.min(this.sheet.width, Math.ceil(width / scale) + 3);
    const usedHeight = Math.min(this.sheet.height, Math.ceil(height / scale) + 3);

    const tileSize = TILE_SIZE / reduction;
    this.device.queue.writeBuffer(this.sheetUniform, 0,
                                  new Float32Array([this.sheet.width, this.sheet.height, tileSize, level]));
    this.device.queue.writeBuffer(this.screenUniform, 0,
                                  new Float32Array([left - sheetX, top - sheetY, scale]));

    const range = tileRange(sheetX * reduction, sheetY * reduction,
                            (sheetX + usedWidth) * reduction, (sheetY + usedHeight) * reduction);
    const batches = this.batchTiles(layers, range, tileSize, sheetX, sheetY);
    const buffer = this.placedTileBuffer.fill(batches.flatMap(batch => batch.numbers));

    const pass = encoder.beginRenderPass({colorAttachments: [
      {view: this.sheet.createView(), clearValue: paper ? PAPER : [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store'},
    ]});
    pass.setPipeline(this.pipelines.composite);
    pass.setScissorRect(0, 0, usedWidth, usedHeight);
    pass.setVertexBuffer(0, buffer);
    let first = 0;
    for (const {tilePage, maskPage, protectionPage, numbers} of batches) {
      const count = numbers.length / FLOATS_PER_PLACED_TILE;
      pass.setBindGroup(0, this.bindGroup('composite', tilePage, maskPage, protectionPage));
      pass.draw(4, count, 0, first);
      first += count;
    }
    const tints = tint > 0 ? this.batchTints(range, tileSize, sheetX, sheetY, tint, inverted) : [];
    if (tints.length > 0) {
      pass.setPipeline(this.pipelines.tint);
      pass.setVertexBuffer(0, this.tintBuffer.fill(tints.flatMap(batch => batch.numbers)));
      first = 0;
      for (const {tilePage, maskPage, numbers} of tints) {
        const count = numbers.length / FLOATS_PER_TINT;
        pass.setBindGroup(0, this.bindGroup('tint', tilePage, maskPage));
        pass.draw(4, count, 0, first);
        first += count;
      }
    }
    pass.end();

    this.fullscreenPass(encoder, present, target, [
      {binding: 6, resource: {buffer: this.screenUniform}},
      {binding: 7, resource: this.sheet.createView()},
      {binding: 8, resource: this.sampler},
    ]);
    this.device.queue.submit([encoder.finish()]);
  }

  resizeSheet(width, height) {
    const limit = this.device.limits.maxTextureDimension2D;
    const size = n => Math.min(limit, Math.ceil(n * MAX_SHEET_RATIO) + 4);
    if (this.sheet && this.sheet.width === size(width) && this.sheet.height === size(height)) {
      return;
    }
    if (this.sheet) {
      this.sheet.destroy();
    }
    this.sheet = this.device.createTexture({
      label: 'sheet',
      size: [size(width), size(height)],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
  }

  // batchTiles lists the tiles to draw, from the bottom layer up, grouped by the
  // pages they live in.  Tiles within a layer never overlap, so they can be
  // drawn in any order.
  batchTiles(layers, range, tileSize, sheetX, sheetY) {
    const batches = [];
    for (const layer of layers) {
      if (!layer.visible) {
        continue;
      }
      const masks = this.stroke && layer === this.target ? this.stroke.masks : new Map();
      const byPages = new Map();
      const add = (x, y, tileSlot, maskSlot) => {
        // The sketch's mask only matters where there is a stroke.
        const protection = maskSlot !== this.maskPool.blank && this.mask.tiles.get(tileKey(x, y));
        const protectionSlot = protection ? protection.slot : this.tilePool.blank;
        const pages = [tileSlot, maskSlot, protectionSlot].map(slot => slot.page);
        const key = pages.map(page => page.index).join();
        if (!byPages.has(key)) {
          const [tilePage, maskPage, protectionPage] = pages;
          byPages.set(key, {tilePage, maskPage, protectionPage, numbers: []});
        }
        byPages.get(key).numbers.push(x * tileSize - sheetX, y * tileSize - sheetY,
                                      tileSlot.layer, maskSlot.layer, protectionSlot.layer, layer.opacity);
      };
      for (const {x, y} of tilesInRange(layer.tiles, range)) {
        const key = tileKey(x, y);
        const mask = masks.get(key);
        add(x, y, layer.tiles.get(key).slot, mask ? mask.slot : this.maskPool.blank);
      }
      for (const {x, y, slot} of tilesInRange(masks, range)) {
        if (!layer.tiles.has(tileKey(x, y))) {
          add(x, y, this.tilePool.blank, slot);
        }
      }
      batches.push(...byPages.values());
    }
    return batches;
  }

  // batchTints lists the areas that the mask tints, grouped like batchTiles.
  batchTints(range, tileSize, sheetX, sheetY, strength, inverted) {
    const {tiles} = this.mask;
    const {blank} = this.tilePool;
    const strokes = this.stroke && this.editingMask ? this.stroke.masks : new Map();
    const byPages = new Map();
    const rows = new Map();  // The places with a tile or stroke, by y.
    const add = (x, y, count, tileSlot, maskSlot) => {
      const key = tileSlot.page.index + ',' + maskSlot.page.index;
      if (!byPages.has(key)) {
        byPages.set(key, {tilePage: tileSlot.page, maskPage: maskSlot.page, numbers: []});
      }
      byPages.get(key).numbers.push(x * tileSize - sheetX, y * tileSize - sheetY, count * tileSize, tileSize,
                                    tileSlot.layer, maskSlot.layer, strength, inverted ? 1 : 0);
    };
    const addTile = (x, y) => {
      const tile = tiles.get(tileKey(x, y));
      const stroke = strokes.get(tileKey(x, y));
      add(x, y, 1, tile ? tile.slot : blank, stroke ? stroke.slot : this.maskPool.blank);
      rows.set(y, [...rows.get(y) || [], x]);
    };
    for (const {x, y} of tilesInRange(tiles, range)) {
      addTile(x, y);
    }
    for (const {x, y} of tilesInRange(strokes, range)) {
      if (!tiles.has(tileKey(x, y))) {
        addTile(x, y);
      }
    }
    // Cover the gaps between them.
    for (let y = range.y0; inverted && y <= range.y1; y++) {
      let next = range.x0;
      for (const x of [...(rows.get(y) || []).sort((a, b) => a - b), range.x1 + 1]) {
        if (x > next) {
          add(next, y, x - next, blank, this.maskPool.blank);
        }
        next = x + 1;
      }
    }
    return Array.from(byPages.values());
  }

  // bindGroup returns what the composite or tint pipeline needs to use some pages.
  bindGroup(pipeline, tilePage, maskPage, protectionPage = null) {
    const key = [pipeline, tilePage.index, maskPage.index, protectionPage && protectionPage.index].join();
    if (!this.bindGroups.has(key)) {
      const entries = [
        {binding: 0, resource: {buffer: this.strokeUniform}},
        {binding: 3, resource: {buffer: this.sheetUniform}},
        {binding: 4, resource: tilePage.arrayView},
        {binding: 5, resource: maskPage.arrayView},
      ];
      if (protectionPage) {
        entries.push({binding: 10, resource: protectionPage.arrayView});
      }
      this.bindGroups.set(key, this.device.createBindGroup(
          {layout: this.pipelines[pipeline].getBindGroupLayout(0), entries}));
    }
    return this.bindGroups.get(key);
  }

  // readTiles resolves to the RGBA pixels of each tile, premultiplied by alpha.
  async readTiles(tiles) {
    if (tiles.length === 0) {
      return [];
    }
    const bytesPerRow = TILE_SIZE * 4;
    const tileBytes = bytesPerRow * TILE_SIZE;
    const buffer = this.device.createBuffer({
      size: tileBytes * tiles.length,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = this.device.createCommandEncoder();
    tiles.forEach(({slot}, i) => {
      encoder.copyTextureToBuffer({texture: slot.page.texture, origin: [0, 0, slot.layer]},
                                  {buffer, offset: i * tileBytes, bytesPerRow}, [TILE_SIZE, TILE_SIZE]);
    });
    this.device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(buffer.getMappedRange().slice(0));
    buffer.destroy();
    return tiles.map((_, i) => bytes.subarray(i * tileBytes, (i + 1) * tileBytes));
  }

  // readPlaces resolves to the opaque RGBA pixels that some layers show at each tile
  // position {x, y}.  With mask set, that includes a tint where the mask covers.
  async readPlaces(places, layers, mask) {
    const bytesPerRow = TILE_SIZE * 4;
    const placeBytes = bytesPerRow * TILE_SIZE;
    const texture = this.device.createTexture({
      size: [TILE_SIZE, TILE_SIZE],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const buffer = this.device.createBuffer({
      size: placeBytes * places.length,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    places.forEach(({x, y}, i) => {
      this.draw(texture.createView(), TILE_SIZE, TILE_SIZE, {x: x * TILE_SIZE, y: y * TILE_SIZE, scale: 1},
                {present: this.pipelines.presentRGBA, layers, tint: mask ? 0.5 : 0});
      const encoder = this.device.createCommandEncoder();
      encoder.copyTextureToBuffer({texture}, {buffer, offset: i * placeBytes, bytesPerRow}, [TILE_SIZE, TILE_SIZE]);
      this.device.queue.submit([encoder.finish()]);
    });
    texture.destroy();
    await buffer.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(buffer.getMappedRange().slice(0));
    buffer.destroy();
    return places.map((_, i) => bytes.subarray(i * placeBytes, (i + 1) * placeBytes));
  }

  // readView resolves to the opaque RGBA pixels that draw would show.
  async readView(width, height, view) {
    const texture = this.device.createTexture({
      size: [width, height],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    this.draw(texture.createView(), width, height, view, {present: this.pipelines.presentRGBA});
    const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
    const buffer = this.device.createBuffer({
      size: bytesPerRow * height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = this.device.createCommandEncoder();
    encoder.copyTextureToBuffer({texture}, {buffer, bytesPerRow}, [width, height]);
    this.device.queue.submit([encoder.finish()]);
    texture.destroy();
    await buffer.mapAsync(GPUMapMode.READ);
    const padded = new Uint8Array(buffer.getMappedRange());
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      pixels.set(padded.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
    }
    buffer.destroy();
    return pixels;
  }
}

// newLayer returns an empty layer.  Its tiles are by tileKey.  An animated layer also
// has drawings, a Map from each frame's id to the tiles to show then.
export function newLayer(name) {
  return {id: crypto.randomUUID(), name, visible: true, opacity: 1, tiles: new Map(), drawings: null};
}

export function newFrame(at) {
  return {id: crypto.randomUUID(), at};
}

export function newTimeline() {
  const frame = newFrame(0);
  return {frames: [frame], activeFrame: frame.id, onion: {previous: false, next: false}};
}

// The timeline has this many places for frames.
export const TIMELINE_LENGTH = 10000;

export const validPlace = at => Number.isInteger(at) && at >= 0 && at < TIMELINE_LENGTH;

// newMask returns an empty mask.  It is like a layer, but only the alpha of its
// tiles matters.  It protects what it covers from strokes, or if inverted, what it
// doesn't.  When it isn't visible, it does nothing.
export function newMask() {
  return {...newLayer('Mask'), inverted: false};
}

// A tile's pixels never change, so its id also identifies its contents.  color is
// only set for solid tiles.
function newTile(x, y, slot, id = crypto.randomUUID(), color = null) {
  return {id, x, y, slot, color, released: false};
}

// segmentNearTile reports whether any point within reach of segment a-b could
// be in a tile.  It is exact except near the tile's corners.
export function segmentNearTile(a, b, reach, tileX, tileY) {
  const left = tileX * TILE_SIZE - reach;
  const top = tileY * TILE_SIZE - reach;
  const size = TILE_SIZE + 2 * reach;
  // Clip the segment to the tile's box, grown by reach.
  let enter = 0;
  let leave = 1;
  for (const [start, delta, low] of [[a.x, b.x - a.x, left], [a.y, b.y - a.y, top]]) {
    if (delta === 0) {
      if (start < low || start > low + size) {
        return false;
      }
      continue;
    }
    const t0 = (low - start) / delta;
    const t1 = (low + size - start) / delta;
    enter = Math.max(enter, Math.min(t0, t1));
    leave = Math.min(leave, Math.max(t0, t1));
  }
  return enter <= leave;
}

function* tilesInRange(tiles, {x0, y0, x1, y1}) {
  // Zoomed far out, there can be far more places for tiles than tiles.
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > tiles.size) {
    for (const tile of tiles.values()) {
      if (tile.x >= x0 && tile.x <= x1 && tile.y >= y0 && tile.y <= y1) {
        yield tile;
      }
    }
    return;
  }
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const tile = tiles.get(tileKey(x, y));
      if (tile) {
        yield tile;
      }
    }
  }
}
