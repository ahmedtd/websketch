// The sketch on screen: connects the canvas and its input to the engine, files
// and autosave.  This is all outside React, so that drawing never waits for the
// UI to render.

import {Autosave} from './autosave.js';
import {TOOLS, makeBrush} from './brushes.js';
import {Engine, newLayer} from './engine.js';
import {exportJPEG} from './export-jpeg.js';
import {FILE_TYPES, pickSaveTarget, pickSketch} from './files.js';
import {openGPU} from './gpu.js';
import {attachInput} from './input.js';
import {GuideOverlay, grabPoints, handleAt} from './guide-overlay.js';
import {Guides} from './guides.js';
import {readSketch, writeSketch} from './sketch-file.js';
import {View} from './view.js';

const ZOOM_STEP = Math.SQRT2;

// The smallest area worth exporting, in screen pixels.
const MIN_EXPORT_DRAG = 4;

// How far the pen moves before a stroke picks a perspective line, in CSS pixels.
const PICK_LINE_AFTER = 8;

export class Sketch {
  // start runs a sketch on a canvas.  cursor, selection and guideLayer (an <svg>)
  // are elements to place over it.  onChange is called with a new state for the UI whenever it
  // changes; see currentState.
  static async start(canvas, cursor, selection, guideLayer, onChange) {
    const {device} = await openGPU();
    const format = navigator.gpu.getPreferredCanvasFormat();
    const engine = await Engine.create(device, format);
    const sketch = new Sketch(canvas, cursor, selection, guideLayer, onChange, device, engine);
    await sketch.run(format);
    return sketch;
  }

  constructor(canvas, cursor, selection, guideLayer, onChange, device, engine) {
    this.canvas = canvas;
    this.cursor = cursor;
    this.selection = selection;
    this.guideOverlay = new GuideOverlay(guideLayer);
    this.onChange = onChange;
    this.device = device;
    this.engine = engine;
    this.context = canvas.getContext('webgpu');
    this.view = new View();
    this.stopped = false;
    this.frame = 0;
    this.pointer = null;       // Where the pen or mouse is, in canvas pixels.

    this.guides = new Guides();
    this.adjustGuide = true;   // Whether the guide's points can be moved.
    this.follower = null;      // What keeps the current stroke on the guide.
    this.dragged = null;       // {index, dx, dy} of the one of grabPoints being moved.

    this.tool = 'pencil';
    this.color = '#212121';
    this.toolSettings = {};
    for (const [tool, {size, opacity}] of Object.entries(TOOLS)) {
      this.toolSettings[tool] = {size, opacity};
    }

    this.fatal = '';
    this.message = '';
    this.busy = '';            // What is happening that prevents drawing.
    this.autosaveStatus = 'off';
    this.saveTarget = null;    // The file to save to, from pickSaveTarget.
    this.unsaved = false;      // Whether there are changes not in a file.
    this.exporting = null;     // {rect}, while choosing what to export.
    this.autosave = new Autosave(engine, this.view, this.guides, (status, message) => {
      this.autosaveStatus = status;
      if (message) {
        this.message = message;
      }
      this.emit();
    });
  }

  async run(format) {
    const {device, canvas} = this;
    device.lost.then(info => {
      if (!this.stopped) {
        this.fatal = 'The GPU connection was lost. Reload the page. ' + info.message;
        this.emit();
      }
    });
    device.addEventListener('uncapturederror', ({error}) => {
      console.error(error.message);
      this.say(error instanceof GPUOutOfMemoryError ?
          'The GPU is out of memory, so recent marks may be missing. Save your sketch and reload.' :
          'Something went wrong while drawing: ' + error.message);
    });
    this.context.configure({device, format, alphaMode: 'opaque'});

    // Until the canvas has its size, positions on it mean nothing.
    await new Promise(resolve => {
      this.observer = new ResizeObserver(([entry]) => {
        this.resize(entry);
        resolve();
      });
      try {
        this.observer.observe(canvas, {box: 'device-pixel-content-box'});
      } catch (err) {
        this.observer.observe(canvas);
      }
    });

    this.busy = 'Opening your last sketch…';
    this.emit();
    const restored = await this.autosave.start();
    // Only the browser's own copy of a restored sketch is known to exist.
    this.unsaved = restored && this.engine.layers.some(layer => layer.tiles.size > 0);
    this.busy = '';
    this.detachInput = attachInput(canvas, this.inputActions());
    this.onBeforeUnload = ev => {
      // Autosave takes a moment, so don't leave before it is done.
      if (this.autosaveStatus !== 'saved' && this.unsaved) {
        ev.preventDefault();
      }
    };
    window.addEventListener('beforeunload', this.onBeforeUnload);
    this.redraw();
    this.emit();
  }

  stop() {
    this.stopped = true;
    if (this.detachInput) {
      this.detachInput();
    }
    window.removeEventListener('beforeunload', this.onBeforeUnload);
    this.observer.disconnect();
    cancelAnimationFrame(this.frame);
    this.device.destroy();
  }

  // State for the UI.

  currentState() {
    const {engine} = this;
    return {
      fatal: this.fatal,
      message: this.message,
      busy: this.busy,
      tool: this.tool,
      color: this.color,
      ...this.toolSettings[this.tool],
      scale: this.view.scale,
      canUndo: engine.history.done.length > 0,
      canRedo: engine.history.undone.length > 0,
      layers: engine.layers.map(({id, name, visible, opacity}) => ({id, name, visible, opacity})),
      activeLayer: engine.activeLayer.id,
      autosave: this.autosaveStatus,
      fileName: this.saveTarget ? this.saveTarget.name : '',
      unsaved: this.unsaved,
      exporting: this.exporting,
      guide: this.guides.active,
      snap: Boolean(this.guides.current && this.guides.current.snap),
      adjustGuide: this.adjustGuide,
    };
  }

  emit() {
    this.onChange(this.currentState());
  }

  say(message) {
    this.message = message;
    this.emit();
  }

  // changed records that the sketch differs from what was saved.
  changed() {
    this.unsaved = true;
    this.autosave.changed();
    this.redraw();
    this.emit();
  }

  // Display.

  resize(entry) {
    // The exact size in physical pixels, where the browser tells us.
    const box = entry.devicePixelContentBoxSize && entry.devicePixelContentBoxSize[0];
    const pixels = (exact, css) => Math.min(this.device.limits.maxTextureDimension2D,
                                            Math.max(1, exact || Math.round(css * devicePixelRatio)));
    this.canvas.width = pixels(box && box.inlineSize, entry.contentRect.width);
    this.canvas.height = pixels(box && box.blockSize, entry.contentRect.height);
    // Resizing blanks the canvas, so draw now, before the browser shows it.
    cancelAnimationFrame(this.frame);
    this.draw();
  }

  redraw() {
    if (!this.frame) {
      this.frame = requestAnimationFrame(() => this.draw());
    }
  }

  draw() {
    this.frame = 0;
    const {canvas, view} = this;
    this.engine.draw(this.context.getCurrentTexture().createView(), canvas.width, canvas.height, view);
    this.placeCursor();
    this.placeSelection();
    this.placeGuide();
  }

  cssScale() {
    return this.canvas.clientWidth / this.canvas.width;
  }

  // placeCursor outlines what the tool would touch.
  placeCursor() {
    const size = this.toolSettings[this.tool].size * this.view.scale * this.cssScale();
    const shown = this.pointer && !this.exporting && size >= 6;
    this.cursor.hidden = !shown;
    if (shown) {
      const x = this.pointer.x * this.cssScale() - size / 2;
      const y = this.pointer.y * this.cssScale() - size / 2;
      this.cursor.style.width = this.cursor.style.height = size + 'px';
      this.cursor.style.transform = `translate(${x}px, ${y}px)`;
    }
  }

  placeSelection() {
    const rect = this.exporting && this.exporting.rect;
    this.selection.hidden = !rect;
    if (rect) {
      const scale = this.view.scale * this.cssScale();
      this.selection.style.width = rect.width * scale + 'px';
      this.selection.style.height = rect.height * scale + 'px';
      this.selection.style.transform =
          `translate(${(rect.x - this.view.x) * scale}px, ${(rect.y - this.view.y) * scale}px)`;
    }
  }

  placeGuide() {
    const {view, follower, pointer} = this;
    const pen = follower && follower.at || pointer && view.toWorld(pointer.x, pointer.y);
    this.guideOverlay.draw(this.exporting ? null : this.guides, {
      toScreen: p => this.toScreen(p),
      scale: view.scale * this.cssScale(),
      pen: this.dragged ? null : pen,
      line: follower && follower.line || null,
      adjust: this.adjustGuide,
    });
  }

  // toScreen turns a world position into CSS pixels.
  toScreen({x, y}) {
    const scale = this.view.scale * this.cssScale();
    return {x: (x - this.view.x) * scale, y: (y - this.view.y) * scale};
  }

  // guidePointAt returns the index of the one of grabPoints at a position in
  // canvas pixels, or -1.
  guidePointAt(x, y) {
    if (!this.guides.current || !this.adjustGuide || this.exporting || this.busy) {
      return -1;
    }
    const scale = this.cssScale();
    return handleAt(grabPoints(this.guides, this.view.scale * scale).map(p => this.toScreen(p)), x * scale, y * scale);
  }

  // Input.

  inputActions() {
    const {engine, view} = this;
    let dragStart = null;  // Where dragging out an area to export began.
    return {
      hover: (x, y) => {
        this.pointer = x === undefined ? null : {x, y};
        this.placeCursor();
        this.placeGuide();
        return x !== undefined && !engine.stroke && this.guidePointAt(x, y) >= 0;
      },
      grab: (x, y) => {
        const index = this.guidePointAt(x, y);
        if (index < 0) {
          return false;
        }
        // Keep the point the same distance from the pen, so it doesn't jump.
        const point = grabPoints(this.guides, view.scale * this.cssScale())[index];
        const world = view.toWorld(x, y);
        this.dragged = {index, dx: point.x - world.x, dy: point.y - world.y};
        return true;
      },
      dragTo: (x, y) => {
        if (!this.guides.current) {
          return;
        }
        const {index, dx, dy} = this.dragged;
        const world = view.toWorld(x, y);
        if (index < this.guides.current.points.length) {
          this.guides.movePoint(index, world.x + dx, world.y + dy);
        } else {
          this.guides.pointUpAt(world.x + dx, world.y + dy);
        }
        this.placeGuide();
      },
      drop: () => {
        this.dragged = null;
        this.changed();
      },
      beginStroke: eraser => {
        if (this.exporting) {
          dragStart = {};
          return;
        }
        if (this.busy) {
          return;
        }
        if (!engine.activeLayer.visible) {
          this.say('The selected layer is hidden. Show it to draw on it.');
          return;
        }
        const tool = eraser ? 'eraser' : this.tool;
        engine.beginStroke(makeBrush(tool, {...this.toolSettings[tool], color: this.color}));
        this.follower = this.guides.follow(PICK_LINE_AFTER / this.cssScale() / view.scale);
      },
      extendStroke: (x, y, pressure, tiltX, tiltY) => {
        const world = view.toWorld(x, y);
        if (dragStart) {
          if (dragStart.x === undefined) {
            Object.assign(dragStart, world);
          }
          this.exporting = {rect: {
            x: Math.round(Math.min(dragStart.x, world.x)),
            y: Math.round(Math.min(dragStart.y, world.y)),
            width: Math.round(Math.abs(world.x - dragStart.x)),
            height: Math.round(Math.abs(world.y - dragStart.y)),
          }};
          this.redraw();
        } else if (engine.stroke) {
          const samples = this.follower ? this.follower.add(world.x, world.y, pressure, tiltX, tiltY) :
              [[world.x, world.y, pressure, tiltX, tiltY]];
          if (this.follower && this.follower.restart) {
            engine.beginStroke(engine.stroke.brush);
          }
          samples.forEach(sample => engine.extendStroke(...sample));
          this.redraw();
        }
      },
      endStroke: () => {
        if (dragStart) {
          dragStart = null;
          const {width, height} = this.exporting.rect;
          if (Math.min(width, height) * view.scale < MIN_EXPORT_DRAG || Math.min(width, height) < 1) {
            this.exporting = {rect: null};
          }
          this.redraw();
          this.emit();
        } else if (engine.stroke) {
          if (this.follower) {
            this.follower.finish().forEach(sample => engine.extendStroke(...sample));
            this.follower = null;
          }
          if (engine.endStroke()) {
            this.changed();
          }
          this.redraw();
        }
      },
      cancelStroke: () => {
        dragStart = null;
        this.follower = null;
        engine.cancelStroke();
        this.redraw();
      },
      panBy: (dx, dy) => {
        view.panBy(dx, dy);
        this.redraw();
      },
      zoomBy: (factor, x, y) => this.zoomTo(view.scale * factor, x, y),
    };
  }

  zoomTo(scale, x = this.canvas.width / 2, y = this.canvas.height / 2) {
    // The stroke's mask is only kept up to date for one scale.
    if (!this.engine.stroke) {
      this.view.zoomTo(scale, x, y);
      this.redraw();
      this.emit();
    }
  }

  zoomIn() {
    this.zoomTo(this.view.scale * ZOOM_STEP);
  }

  zoomOut() {
    this.zoomTo(this.view.scale / ZOOM_STEP);
  }

  // Tools.

  setTool(tool) {
    this.tool = tool;
    this.redraw();
    this.emit();
  }

  setColor(color) {
    this.color = color;
    this.emit();
  }

  setSize(size) {
    const {minSize, maxSize} = TOOLS[this.tool];
    this.toolSettings[this.tool].size = Math.min(maxSize, Math.max(minSize, size));
    this.redraw();
    this.emit();
  }

  setOpacity(opacity) {
    this.toolSettings[this.tool].opacity = opacity;
    this.emit();
  }

  // Guides.

  // visibleArea returns the part of the sketch on screen.
  visibleArea() {
    const {canvas, view} = this;
    return {x: view.x, y: view.y, width: canvas.width / view.scale, height: canvas.height / view.scale};
  }

  // setGuide switches to a kind of guide, or to none with null.
  setGuide(kind) {
    this.edit(() => {
      this.guides.use(kind, this.visibleArea());
      this.adjustGuide = true;
    });
  }

  centerGuide() {
    this.edit(() => this.guides.center(this.visibleArea()));
  }

  toggleSnap() {
    this.edit(() => {
      const guide = this.guides.current;
      if (!guide) {
        return false;
      }
      guide.snap = !guide.snap;
    });
  }

  toggleAdjustGuide() {
    this.adjustGuide = !this.adjustGuide;
    this.redraw();
    this.emit();
  }

  // Editing.  None of this works during a stroke, or while a file is opening.

  edit(fn) {
    if (this.busy || this.engine.stroke || this.dragged) {
      return;
    }
    if (fn() !== false) {
      this.changed();
    }
  }

  undo() {
    this.edit(() => this.engine.undo());
  }

  redo() {
    this.edit(() => this.engine.redo());
  }

  addLayer() {
    const names = new Set(this.engine.layers.map(layer => layer.name));
    let n = this.engine.layers.length + 1;
    while (names.has('Layer ' + n)) {
      n++;
    }
    this.edit(() => this.engine.addLayer('Layer ' + n));
  }

  deleteLayer() {
    this.edit(() => this.engine.deleteLayer());
  }

  moveLayer(by) {
    this.edit(() => this.engine.moveLayer(by));
  }

  selectLayer(id) {
    this.edit(() => {
      this.engine.activeLayer = this.engine.layers.find(layer => layer.id === id);
    });
  }

  // updateLayer changes a layer's name, visible or opacity.  With more set, later
  // changes to the same thing undo along with this one, until finishUpdate.
  updateLayer(id, changes, more = false) {
    this.edit(() => {
      this.engine.updateLayer(this.engine.layers.find(layer => layer.id === id), changes);
      if (!more) {
        this.engine.finishUpdate();
      }
    });
  }

  finishUpdate() {
    this.engine.finishUpdate();
  }

  // Files.

  // whileBusy runs fn with drawing turned off, and shows any error it throws.
  async whileBusy(what, fn) {
    if (this.busy || this.engine.stroke) {
      return;
    }
    this.busy = what;
    this.message = '';
    this.emit();
    try {
      await fn();
    } catch (err) {
      this.message = err.message;
    }
    this.busy = '';
    this.redraw();
    this.emit();
  }

  confirmDiscard() {
    return !this.unsaved || window.confirm('This sketch has changes that aren’t saved to a file. Discard them?');
  }

  newSketch() {
    if (this.busy || this.engine.stroke || !this.confirmDiscard()) {
      return;
    }
    const layer = newLayer('Layer 1');
    this.engine.replaceSketch([layer], layer);
    Object.assign(this.view, new View());
    this.guides.load(null);
    this.replaced(null);
    this.redraw();
    this.emit();
  }

  // replaced records that a different sketch is showing.
  replaced(target) {
    this.saveTarget = target;
    this.exporting = null;
    this.message = '';
    this.autosave.enable();
    this.autosave.changed();
    this.unsaved = false;
  }

  open() {
    return this.whileBusy('Opening…', async () => {
      if (!this.confirmDiscard()) {
        return;
      }
      const picked = await pickSketch();
      if (picked) {
        const {view, guides} = await readSketch(this.engine, picked.file);
        Object.assign(this.view, view);
        this.guides.load(guides);
        this.replaced(picked.target);
      }
    });
  }

  // save writes the sketch to its file, asking for one if needed.
  save(askWhere = false) {
    return this.whileBusy('Saving…', async () => {
      const target = (!askWhere && this.saveTarget) ||
          await pickSaveTarget(this.saveTarget ? this.saveTarget.name : 'sketch.websketch', FILE_TYPES.sketch);
      if (target) {
        await target.write(await writeSketch(this.engine, this.view, this.guides));
        this.saveTarget = target;
        this.unsaved = false;
      }
    });
  }

  startExport() {
    if (!this.engine.stroke) {
      this.exporting = {rect: null};
      this.message = '';
      this.redraw();
      this.emit();
    }
  }

  cancelExport() {
    this.exporting = null;
    this.redraw();
    this.emit();
  }

  export(scale, quality) {
    return this.whileBusy('Exporting…', async () => {
      const target = await pickSaveTarget('sketch.jpg', FILE_TYPES.jpeg);
      if (target) {
        await target.write(await exportJPEG(this.engine, this.exporting.rect, scale, quality));
        this.exporting = null;
        this.message = `Exported ${target.name}.`;
      }
    });
  }
}
