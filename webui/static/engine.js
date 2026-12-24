// The painting engine: owns the sketch's pixels, and draws them.
//
// A stroke in progress is kept apart from the sketch, as a mask of how strongly
// it covers each pixel.  It is shown on top of the active layer while drawing,
// and merged into the layer's tiles when it ends.

import {loadShader} from './gpu.js';
import {History} from './history.js';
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
    floats: 7,
    bounds: ({a, b, ra, rb, softness}) => ({a, b, reach: Math.max(ra, rb) + softness}),
    write: ({a, b, ra, rb, softness}, left, top, out) =>
      out.push(a.x - left, a.y - top, ra, b.x - left, b.y - top, rb, softness),
  },
  spray: {
    floats: 6,
    bounds: dab => ({a: dab, b: dab, reach: Math.hypot(dab.axisX, dab.axisY)}),
    write: (dab, left, top, out) =>
      out.push(dab.x - left, dab.y - top, dab.axisX, dab.axisY, dab.minor, dab.alpha),
  },
};

const FLOATS_PER_PLACED_TILE = 5;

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

    const names = ['line', 'spray', 'merge', 'shrinkTile', 'shrinkMask', 'composite', 'present', 'presentRGBA'];
    const built = await Promise.all([
      marks('line', segments, SHAPES.line.floats, [3, 3, 1], strongest),
      marks('spray', dabs, SHAPES.spray.floats, [2, 2, 2], buildUp),
      fullscreen('merge', 'rgba8unorm'),
      fullscreen('shrink', 'rgba8unorm'),
      fullscreen('shrink', 'r16float'),
      device.createRenderPipelineAsync({
        label: 'composite',
        layout: 'auto',
        vertex: {module: tiles, entryPoint: 'place_tile', buffers: instances(FLOATS_PER_PLACED_TILE, [2, 2, 1])},
        fragment: {module: tiles, entryPoint: 'composite',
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
    this.sampler = device.createSampler({magFilter: 'linear', minFilter: 'linear'});
    this.sheet = null;
    this.compositeBindGroups = new Map();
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
    this.device.queue.writeBuffer(this.strokeUniform, 0, 
                                  new Float32Array([...brush.color, brush.opacity, brush.erase ? 1 : 0, 0, 0, 0]));
  }

  // extendStroke continues the stroke.  See StrokePath for the meaning of tilt.
  extendStroke(x, y, pressure, tiltX = 0, tiltY = 0) {
    this.addSegments(this.stroke.path.add(x, y, pressure, tiltX, tiltY));
  }

  addSegments(segments) {
    const {brush, spray, pending} = this.stroke;
    const marks = spray ? spray.add(segments) : segments.map(
        ({a, b}) => ({a, b, ra: brush.radius(a.p), rb: brush.radius(b.p), softness: brush.softness}));
    for (const mark of marks) {
      pending.push(mark);
    }
  }

  endStroke() {
    const {stroke, activeLayer} = this;
    this.addSegments(stroke.path.finish());

    const encoder = this.device.createCommandEncoder();
    this.drawPendingMarks(encoder);
    // Erasing where there is nothing does nothing.
    const masks = Array.from(stroke.masks).filter(([key]) => !stroke.brush.erase || activeLayer.tiles.has(key));
    const changes = [];
    const queries = stroke.brush.erase && masks.length > 0 ?
        this.device.createQuerySet({type: 'occlusion', count: Math.min(MAX_QUERIES, masks.length)}) : null;
    for (const [key, mask] of masks) {
      const old = activeLayer.tiles.get(key) || null;
      const slot = this.tilePool.alloc();
      this.fullscreenPass(encoder, this.pipelines.merge, this.tilePool.view(slot, 0), [
        {binding: 0, resource: {buffer: this.strokeUniform}},
        {binding: 1, resource: this.tilePool.view(old ? old.slot : this.tilePool.blank, 0)},
        {binding: 2, resource: this.maskPool.view(mask.slot, 0)},
      ], queries && changes.length < queries.count ? {queries, index: changes.length} : null);
      this.shrink(encoder, this.pipelines.shrinkTile, this.tilePool, slot, 1, LEVELS - 1);
      const tile = newTile(mask.x, mask.y, slot);
      activeLayer.tiles.set(key, tile);
      changes.push({key, before: old, after: tile});
    }
    const visibleCounts = queries ? this.resolveQueries(encoder, queries) : null;
    this.device.queue.submit([encoder.finish()]);
    this.cancelStroke();
    if (changes.length === 0) {
      return false;
    }
    this.history.push({kind: 'tiles', layer: activeLayer, changes});
    if (visibleCounts) {
      const tiles = changes.slice(0, queries.count).map(change => change.after);
      this.dropEmptyTiles(activeLayer, tiles, visibleCounts, queries);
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
  // said which those are.
  async dropEmptyTiles(layer, tiles, {resolved, readable}, queries) {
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
      if (layer.tiles.get(key) === tile) {
        layer.tiles.delete(key);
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
      ({layers: this.layers, activeLayer: this.activeLayer} = entry[side]);
      return true;
    }
    for (const change of entry.changes) {
      if (change[side]) {
        entry.layer.tiles.set(change.key, change[side]);
      } else {
        entry.layer.tiles.delete(change.key);
      }
    }
    // Show where the change happened.
    this.activeLayer = entry.layer;
    return true;
  }

  // Layers.

  setLayers(layers, activeLayer) {
    const before = {layers: this.layers, activeLayer: this.activeLayer};
    this.layers = layers;
    this.activeLayer = activeLayer;
    this.history.push({kind: 'layers', before, after: {layers, activeLayer}});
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

  // replaceSketch discards everything, including the undo history, and shows
  // layers instead.
  replaceSketch(layers, activeLayer) {
    this.cancelStroke();
    this.history.clear();
    this.discardLayers(this.layers);
    this.layers = layers;
    this.activeLayer = activeLayer;
  }

  discardLayers(layers) {
    for (const layer of layers) {
      for (const tile of layer.tiles.values()) {
        this.releaseTile(tile);
      }
    }
  }

  // Tiles.

  releaseTile(tile) {
    tile.released = true;
    if (this.holds > 0) {
      this.heldTiles.push(tile);
    } else {
      this.tilePool.release(tile.slot);
    }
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
        for (const tile of this.heldTiles) {
          this.tilePool.release(tile.slot);
        }
        this.heldTiles = [];
      }
    }
  }

  // createTiles makes tiles from a list of {x, y, pixels, id}, with pixels as
  // from readTiles.  id is optional.
  createTiles(sources) {
    const encoder = this.device.createCommandEncoder();
    const tiles = sources.map(({x, y, pixels, id}) => {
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
  // view of width by height pixels.
  draw(target, width, height, view, present = this.pipelines.present) {
    const encoder = this.device.createCommandEncoder();
    const level = Math.min(LEVELS - 1, Math.max(0, Math.round(-Math.log2(view.scale))));
    const reduction = 2 ** level;

    if (this.stroke) {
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
    const batches = this.batchTiles(range, tileSize, sheetX, sheetY);
    const buffer = this.placedTileBuffer.fill(batches.flatMap(batch => batch.numbers));

    const pass = encoder.beginRenderPass({colorAttachments: [
      {view: this.sheet.createView(), clearValue: PAPER, loadOp: 'clear', storeOp: 'store'},
    ]});
    pass.setPipeline(this.pipelines.composite);
    pass.setScissorRect(0, 0, usedWidth, usedHeight);
    pass.setVertexBuffer(0, buffer);
    let first = 0;
    for (const {tilePage, maskPage, numbers} of batches) {
      const count = numbers.length / FLOATS_PER_PLACED_TILE;
      pass.setBindGroup(0, this.compositeBindGroup(tilePage, maskPage));
      pass.draw(4, count, 0, first);
      first += count;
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
  batchTiles(range, tileSize, sheetX, sheetY) {
    const batches = [];
    for (const layer of this.layers) {
      if (!layer.visible) {
        continue;
      }
      const masks = this.stroke && layer === this.activeLayer ? this.stroke.masks : new Map();
      const byPages = new Map();
      const add = (x, y, tileSlot, maskSlot) => {
        const pages = tileSlot.page.index + ',' + maskSlot.page.index;
        if (!byPages.has(pages)) {
          byPages.set(pages, {tilePage: tileSlot.page, maskPage: maskSlot.page, numbers: []});
        }
        byPages.get(pages).numbers.push(x * tileSize - sheetX, y * tileSize - sheetY,
                                        tileSlot.layer, maskSlot.layer, layer.opacity);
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

  compositeBindGroup(tilePage, maskPage) {
    const key = tilePage.index + ',' + maskPage.index;
    if (!this.compositeBindGroups.has(key)) {
      this.compositeBindGroups.set(key, this.device.createBindGroup({
        layout: this.pipelines.composite.getBindGroupLayout(0),
        entries: [
          {binding: 0, resource: {buffer: this.strokeUniform}},
          {binding: 3, resource: {buffer: this.sheetUniform}},
          {binding: 4, resource: tilePage.arrayView},
          {binding: 5, resource: maskPage.arrayView},
        ],
      }));
    }
    return this.compositeBindGroups.get(key);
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

  // readView resolves to the opaque RGBA pixels that draw would show.
  async readView(width, height, view) {
    const texture = this.device.createTexture({
      size: [width, height],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    this.draw(texture.createView(), width, height, view, this.pipelines.presentRGBA);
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

// newLayer returns an empty layer.  Its tiles are by tileKey.
export function newLayer(name) {
  return {id: crypto.randomUUID(), name, visible: true, opacity: 1, tiles: new Map()};
}

// A tile's pixels never change, so its id also identifies its contents.
function newTile(x, y, slot, id = crypto.randomUUID()) {
  return {id, x, y, slot, released: false};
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
