// The sketch on screen: connects the canvas and its input to the engine, files
// and autosave.  This is all outside React, so that drawing never waits for the
// UI to render.

import {Autosave} from './autosave.js';
import {TOOLS, makeBrush, parseColor} from './brushes.js';
import {Engine, newLayer} from './engine.js';
import {exportJPEG} from './export-jpeg.js';
import {fill} from './fill.js';
import {FILE_TYPES, pickPictures, pickSaveTarget, pickSketch} from './files.js';
import {openGPU} from './gpu.js';
import {attachInput} from './input.js';
import {GuideOverlay, grabPoints, handleAt} from './guide-overlay.js';
import {Guides} from './guides.js';
import {History, drawingsOf} from './history.js';
import {ReferenceView, References, cornersOf, importPicture, placeIn, scaledBy} from './references.js';
import {readSketch, writeSketch} from './sketch-file.js';
import {watchForUpdates} from './updates.js';
import {View} from './view.js';

const ZOOM_STEP = Math.SQRT2;

// The smallest area worth exporting, in screen pixels.
const MIN_EXPORT_DRAG = 4;

// How close to a path counts as pressing on it, in CSS pixels.
const ON_PATH = 10;

// A tap is a press that moves less than this, in CSS pixels.  Two make a double
// tap if they are this close in time and place.
const TAP_MOVE = 5;
const DOUBLE_TAP_MS = 400;
const DOUBLE_TAP_MOVE = 16;

// How far the pen moves before a stroke picks a perspective line, in CSS pixels.
const PICK_LINE_AFTER = 8;

// How strongly to tint what the mask protects, while editing it and otherwise.
const EDITING_TINT = 0.5;
const TINT = 0.2;

// How strongly to show the previous and next frames, compared to the current one.
const ONION_SKIN = 0.3;

// How far apart to put images that are added together, in CSS pixels.
const IMAGE_SPACING = 32;

export class Sketch {
  // start runs a sketch.  elements has the canvas, and what to place around it:
  // imageLayer goes behind it, and cursor, selection, imageFrame, and the <svg>s
  // guideLayer and shapeLayer go over it.  onChange is called with a new state for
  // the UI whenever it changes; see currentState.
  static async start(elements, onChange) {
    const {device} = await openGPU();
    const format = navigator.gpu.getPreferredCanvasFormat();
    const engine = await Engine.create(device, format);
    const sketch = new Sketch(elements, onChange, device, format, engine);
    await sketch.run();
    return sketch;
  }

  constructor({canvas, cursor, selection, imageLayer, imageFrame, guideLayer, shapeLayer}, onChange, device, format,
              engine) {
    this.canvas = canvas;
    this.cursor = cursor;
    this.selection = selection;
    this.referenceView = new ReferenceView(imageLayer, imageFrame);
    this.guideOverlay = new GuideOverlay(guideLayer);
    this.shapeOverlay = new GuideOverlay(shapeLayer);
    this.onChange = onChange;
    this.device = device;
    this.format = format;
    this.engine = engine;
    this.context = canvas.getContext('webgpu');
    this.seeThrough = null;    // Whether the canvas shows what is behind it.
    this.view = new View();
    this.stopped = false;
    this.frame = 0;
    this.pointer = null;       // Where the pen or mouse is, in canvas pixels.

    this.references = new References();
    this.adjustingImages = false;  // Whether the pen moves reference images instead of drawing.
    this.opacityChange = null;     // The history entry for the image opacity being chosen.

    this.guides = new Guides();
    // {guides, history, stale} while placing a shape.  guides holds the shape, and
    // history its changes.  The engine's stroke is then a preview of it, which is
    // out of date if stale is set.
    this.shape = null;
    this.shapePressure = 0.5;
    this.drawing = false;      // Whether the pen is making a stroke.
    this.fillAt = null;        // Where the pen went down, in world coordinates, to fill.
    this.adjustGuide = true;   // Whether the guide's points can be moved.
    this.follower = null;      // What keeps the current stroke on the guide.
    // {target, dx, dy, before, extending}, while moving one of grabPoints.  Or
    // {image, corner, x, y, before}, while moving a reference image, or scaling it
    // by a corner, where before is the list of them.
    this.dragged = null;
    this.held = null;          // The samples of a stroke that might be a tap on the path.
    this.press = null;         // {x, y, moved} of the press on the guide, in canvas pixels.
    this.lastTap = null;       // {x, y, time, node}, where node is an index or null.

    this.tool = 'pencil';
    this.color = '#212121';
    this.toolSettings = {};
    for (const [tool, {size, opacity}] of Object.entries(TOOLS)) {
      this.toolSettings[tool] = {size, opacity};
    }

    this.fatal = '';
    this.message = '';
    this.updateReady = false;  // Whether reloading would give a new release.
    this.busy = '';            // What is happening that prevents drawing.
    this.autosaveStatus = 'off';
    this.saveTarget = null;    // The file to save to, from pickSaveTarget.
    this.unsaved = false;      // Whether there are changes not in a file.
    this.exporting = null;     // {rect}, while choosing what to export.
    this.autosave = new Autosave(engine, this.view, this.guides, this.references, (status, message) => {
      this.autosaveStatus = status;
      if (message) {
        this.message = message;
      }
      this.emit();
    });
  }

  async run() {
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
    this.setSeeThrough(false);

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
    this.unsaved = restored && (this.references.list.length > 0 ||
        this.engine.layers.flatMap(drawingsOf).some(tiles => tiles.size > 0));
    this.busy = '';
    this.detachInput = attachInput(canvas, this.inputActions());
    this.onBeforeUnload = ev => {
      // Autosave takes a moment, so don't leave before it is done.
      if (this.autosaveStatus !== 'saved' && this.unsaved) {
        ev.preventDefault();
      }
    };
    window.addEventListener('beforeunload', this.onBeforeUnload);
    // Phones and tablets often stop apps in the background, without warning.
    this.onVisibilityChange = () => {
      if (document.hidden) {
        this.autosave.flush();
      }
    };
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    // Ask the browser not to clear the autosaved sketch when space runs low.
    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(() => {});
    }
    watchForUpdates(() => {
      this.updateReady = true;
      this.emit();
    }).catch(err => console.warn('Working offline isn’t available: ' + err.message));
    this.redraw();
    this.emit();
  }

  stop() {
    this.stopped = true;
    if (this.detachInput) {
      this.detachInput();
    }
    window.removeEventListener('beforeunload', this.onBeforeUnload);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.observer.disconnect();
    cancelAnimationFrame(this.frame);
    this.device.destroy();
  }

  // editing is what the pen can adjust: the shape being placed, or else the guides.
  get editing() {
    return this.shape ? this.shape.guides : this.guides;
  }

  // canAdjust returns whether there is something with points to move.
  canAdjust() {
    return Boolean(this.editing.current) && (this.shape !== null || this.adjustGuide) && !this.adjustingImages &&
        !this.exporting && !this.busy;
  }

  // State for the UI.

  currentState() {
    const {engine, shape, references} = this;
    const history = shape ? shape.history : engine.history;
    return {
      fatal: this.fatal,
      message: this.message,
      busy: this.busy,
      updateReady: this.updateReady,
      tool: this.tool,
      color: this.color,
      ...this.toolSettings[this.tool],
      scale: this.view.scale,
      canUndo: history.done.length > 0,
      canRedo: history.undone.length > 0,
      layers: engine.layers.map(({id, name, visible, opacity, drawings}) =>
        ({id, name, visible, opacity, animated: drawings !== null})),
      frames: engine.frames,
      activeFrame: engine.activeFrame,
      onion: {...engine.onion},
      activeLayer: engine.activeLayer.id,
      autosave: this.autosaveStatus,
      fileName: this.saveTarget ? this.saveTarget.name : '',
      unsaved: this.unsaved,
      exporting: this.exporting,
      guide: this.guides.active,
      snap: Boolean(this.guides.current && this.guides.current.snap),
      adjustGuide: this.adjustGuide,
      canRemovePoint: this.editing.canRemove(),
      shape: shape && {kind: shape.guides.active, closed: Boolean(shape.guides.current.closed),
                       equal: Boolean(shape.guides.current.equal), pressure: this.shapePressure},
      mask: {visible: engine.mask.visible, inverted: engine.mask.inverted, empty: engine.mask.tiles.size === 0},
      editingMask: engine.editingMask,
      images: references.list.length,
      adjustingImages: this.adjustingImages,
      image: references.current && {opacity: references.current.opacity},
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

  setSeeThrough(seeThrough) {
    if (seeThrough !== this.seeThrough) {
      this.seeThrough = seeThrough;
      this.context.configure({device: this.device, format: this.format,
                              alphaMode: seeThrough ? 'premultiplied' : 'opaque'});
    }
  }

  draw() {
    this.frame = 0;
    // Browsers can show an opaque canvas sooner, so only use another when needed.
    this.setSeeThrough(this.references.list.length > 0 && !this.exporting);
    const {canvas, view, engine} = this;
    if (this.shape && this.shape.stale) {
      this.previewShape();
    }
    const {visible, inverted} = engine.mask;
    engine.draw(this.context.getCurrentTexture().createView(), canvas.width, canvas.height, view,
                {layers: this.exporting ? engine.layers : engine.withOnion(ONION_SKIN),
                 tint: !visible ? 0 : engine.editingMask ? EDITING_TINT : TINT, inverted,
                 paper: !this.seeThrough});
    this.placeImages();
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
    const shown = this.pointer && !this.exporting && !this.shape && !this.adjustingImages && size >= 6;
    this.cursor.hidden = !shown;
    if (shown) {
      const x = this.pointer.x * this.cssScale() - size / 2;
      const y = this.pointer.y * this.cssScale() - size / 2;
      this.cursor.style.width = this.cursor.style.height = size + 'px';
      this.cursor.style.transform = `translate(${x}px, ${y}px)`;
    }
  }

  placeImages() {
    const {references} = this;
    this.referenceView.draw(this.exporting ? [] : references.list, this.adjustingImages && references.current,
                            p => this.toScreen(p), this.view.scale * this.cssScale());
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
    const place = {toScreen: p => this.toScreen(p), scale: view.scale * this.cssScale()};
    this.guideOverlay.draw(this.exporting ? null : this.guides, {
      ...place,
      pen: this.dragged ? null : pen,
      line: follower && follower.line || null,
      adjust: this.adjustGuide && !this.shape && !this.adjustingImages,
    });
    this.shapeOverlay.draw(this.shape && this.shape.guides, {...place, pen: null, line: null, adjust: true});
  }

  // toScreen turns a world position into CSS pixels.
  toScreen({x, y}) {
    const scale = this.view.scale * this.cssScale();
    return {x: (x - this.view.x) * scale, y: (y - this.view.y) * scale};
  }

  // guidePointAt returns the one of grabPoints at a position in canvas pixels, or
  // undefined.
  guidePointAt(x, y) {
    if (!this.canAdjust()) {
      return undefined;
    }
    const scale = this.cssScale();
    const parts = grabPoints(this.editing, this.view.scale * scale);
    return parts[handleAt(parts.map(p => this.toScreen(p)), x * scale, y * scale)];
  }

  // onPath returns where the adjustable path is, near a position in canvas pixels,
  // or null.  See Guides.onPath.
  onPath(x, y) {
    if (!this.canAdjust()) {
      return null;
    }
    const world = this.view.toWorld(x, y);
    return this.editing.onPath(world.x, world.y, ON_PATH / this.cssScale() / this.view.scale);
  }

  // imagePartAt returns the {image, corner} at a position in canvas pixels, where
  // corner is null unless it is one of the selected image's, or null.
  imagePartAt(x, y) {
    const {current} = this.references;
    const scale = this.cssScale();
    const corner = !current ? -1 : handleAt(cornersOf(current).map(p => this.toScreen(p)), x * scale, y * scale);
    if (corner >= 0) {
      return {image: current, corner};
    }
    const image = this.references.at(this.view.toWorld(x, y));
    return image ? {image, corner: null} : null;
  }

  // Taps on the guide.  startPress returns the tap that this press follows, if it
  // makes a double tap.
  startPress(x, y) {
    const last = this.lastTap;
    this.lastTap = null;
    this.press = {x, y, moved: false};
    return last && performance.now() - last.time < DOUBLE_TAP_MS &&
        Math.hypot(x - last.x, y - last.y) * this.cssScale() < DOUBLE_TAP_MOVE ? last : null;
  }

  // movePress returns whether the press has moved too far to be a tap.
  movePress(x, y) {
    const {press} = this;
    press.moved = press.moved || Math.hypot(x - press.x, y - press.y) * this.cssScale() >= TAP_MOVE;
    return press.moved;
  }

  endTap(node) {
    this.lastTap = {x: this.press.x, y: this.press.y, time: performance.now(), node};
  }

  // Input.

  inputActions() {
    const {engine, view} = this;
    let dragStart = null;  // Where dragging out an area to export began.
    const drawSample = (x, y, pressure, tiltX, tiltY) => {
      const world = view.toWorld(x, y);
      const samples = this.follower ? this.follower.add(world.x, world.y, pressure, tiltX, tiltY) :
          [[world.x, world.y, pressure, tiltX, tiltY]];
      if (this.follower && this.follower.restart) {
        engine.beginStroke(engine.stroke.brush);
      }
      samples.forEach(sample => engine.extendStroke(...sample));
    };
    return {
      hover: (x, y) => {
        this.pointer = x === undefined ? null : {x, y};
        this.placeCursor();
        this.placeGuide();
        if (this.adjustingImages) {
          return x !== undefined && this.imagePartAt(x, y) !== null;
        }
        return x !== undefined && !this.drawing && this.guidePointAt(x, y) !== undefined;
      },
      grab: (x, y) => {
        if (this.adjustingImages) {
          return this.grabImage(x, y);
        }
        if (!this.canAdjust()) {
          return false;
        }
        const guides = this.editing;
        const world = view.toWorld(x, y);
        const last = this.lastTap;
        let target = this.guidePointAt(x, y);
        if (!target && !this.shape && !(last && last.node === null)) {
          return false;
        }
        const double = this.startPress(x, y);
        const before = guides.shape();
        let extending = false;
        let node = target && target.part === 'point' && guides.active === 'bezier' ? target.index : null;
        if (double && double.node !== null) {
          // The first tap showed control points, which may now be in the way.
          node = double.node;
          if (guides.isEnd(node)) {
            guides.extend(node);
            node = guides.selected;
            extending = true;
          } else {
            guides.toggleCorner(node);
          }
        } else if (!target) {
          const t = double && this.onPath(x, y);
          if (t !== null) {
            guides.insertNode(t);
            node = guides.selected;
          } else if (this.shape) {
            target = {part: 'all', ...world};  // Dragging anywhere else moves the shape.
          } else {
            return false;
          }
        }
        if (node !== null) {
          guides.selected = node;
          target = {part: 'point', index: node, x: guides.current.points[node].x, y: guides.current.points[node].y};
        }
        this.press.double = Boolean(double);
        // Keep the point the same distance from the pen, so it doesn't jump.
        this.dragged = {target, before, extending, dx: target.x - world.x, dy: target.y - world.y};
        this.guideMoved();
        return true;
      },
      dragTo: (x, y) => {
        if (this.dragged.image) {
          this.dragImage(x, y);
          return;
        }
        const guides = this.editing;
        if (!guides.current) {
          return;
        }
        if (!this.movePress(x, y)) {
          return;  // Don't let a tap nudge the point.
        }
        const {target, dx, dy} = this.dragged;
        const {part, index, side} = target;
        const world = view.toWorld(x, y);
        const at = [world.x + dx, world.y + dy];
        if (part === 'point') {
          guides.movePoint(index, ...at);
        } else if (part === 'control') {
          guides.moveControl(index, side, ...at);
        } else if (part === 'all') {
          guides.moveBy(world.x - target.x, world.y - target.y);
          Object.assign(target, world);
        } else {
          guides.pointUpAt(...at);
        }
        this.guideMoved();
      },
      drop: () => {
        if (this.dragged.image) {
          this.dropImage();
          return;
        }
        const {before, target, extending} = this.dragged;
        const {moved, double} = this.press;
        this.dragged = null;
        if (extending && !moved) {
          this.editing.restore(before);  // Nothing was dragged out.
        }
        if (!moved && !double && this.editing.active === 'bezier' && (target.part === 'point' || target.part === 'all')) {
          this.endTap(target.part === 'point' ? target.index : null);
        }
        if (this.recordGuide(before)) {
          this.changed();
        } else {
          this.guideMoved();
          this.emit();  // The selection may have changed.
        }
      },
      beginStroke: eraser => {
        this.held = null;
        if (this.exporting) {
          dragStart = {};
          return;
        }
        if (this.busy || this.shape || this.adjustingImages || !this.canDraw()) {
          return;
        }
        this.drawing = true;
        if (this.tool === 'fill' && !eraser) {
          this.fillAt = {};
          return;
        }
        engine.beginStroke(this.brush(eraser ? 'eraser' : this.tool));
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
        } else if (this.fillAt) {
          if (this.fillAt.x === undefined) {
            this.fillAt = world;
          }
        } else if (this.drawing) {
          // Tapping the path leaves no mark, since it may become a double tap.
          if (engine.stroke.path.last === null && !this.held && !(this.follower && this.follower.at) &&
              this.onPath(x, y) !== null) {
            this.held = [];
            this.startPress(x, y);
          }
          if (this.held) {
            this.held.push([x, y, pressure, tiltX, tiltY]);
            if (this.movePress(x, y)) {
              const held = this.held;
              this.held = null;
              held.forEach(sample => drawSample(...sample));
            }
          } else {
            drawSample(x, y, pressure, tiltX, tiltY);
          }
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
        } else if (this.fillAt) {
          const {x, y} = this.fillAt;
          this.fillAt = null;
          this.drawing = false;
          this.fill(x, y);
        } else if (this.held) {
          this.held = null;
          this.drawing = false;
          this.follower = null;
          engine.cancelStroke();
          this.endTap(null);
          this.redraw();
        } else if (this.drawing) {
          if (this.follower) {
            this.follower.finish().forEach(sample => engine.extendStroke(...sample));
            this.follower = null;
          }
          this.drawing = false;
          if (engine.endStroke()) {
            this.changed();
          }
          this.redraw();
        }
      },
      cancelStroke: () => {
        dragStart = null;
        this.held = null;
        this.follower = null;
        this.fillAt = null;
        if (this.drawing) {
          this.drawing = false;
          engine.cancelStroke();
        }
        this.redraw();
      },
      panBy: (dx, dy) => {
        view.panBy(dx, dy);
        this.redraw();
      },
      zoomBy: (factor, x, y) => this.zoomTo(view.scale * factor, x, y),
      rememberView: () => {
        const {x, y, scale} = view;
        return () => {
          Object.assign(view, {x, y, scale});
          this.redraw();
          this.emit();
        };
      },
    };
  }

  zoomTo(scale, x = this.canvas.width / 2, y = this.canvas.height / 2) {
    // The stroke's mask is only kept up to date for one scale.
    if (!this.drawing) {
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

  brush(tool) {
    return makeBrush(tool, {...this.toolSettings[tool], color: this.color});
  }

  // canDraw returns whether strokes would show, and tells the user why if not.
  canDraw() {
    const {engine} = this;
    if (!engine.target.visible) {
      this.say(engine.editingMask ? 'The mask is off. Turn it on to change it.' :
          'The selected layer is hidden. Show it to draw on it.');
    }
    return engine.target.visible;
  }

  // toolChanged shows the effect of a different tool, color or size.
  toolChanged() {
    if (this.shape) {
      this.shape.stale = true;
    }
    this.redraw();
    this.emit();
  }

  setTool(tool) {
    if (this.shape && tool === 'fill') {
      return;  // Shapes need a brush.
    }
    this.tool = tool;
    this.adjustingImages = false;
    this.toolChanged();
  }

  setColor(color) {
    this.color = color;
    this.toolChanged();
  }

  setSize(size) {
    const {minSize, maxSize} = TOOLS[this.tool];
    if (minSize !== undefined) {
      this.toolSettings[this.tool].size = Math.min(maxSize, Math.max(minSize, size));
      this.toolChanged();
    }
  }

  setOpacity(opacity) {
    this.toolSettings[this.tool].opacity = opacity;
    this.toolChanged();
  }

  fill(x, y) {
    return this.whileBusy('Filling…', async () => {
      const {opacity} = this.toolSettings.fill;
      if (await fill(this.engine, x, y, parseColor(this.color), opacity)) {
        this.changed();
      }
    });
  }

  // Shapes.

  // startShape places a shape in the middle of the view: a kind of box, or a
  // 'bezier'.  It replaces any shape that is being placed.
  startShape(kind) {
    if (this.busy || this.drawing || this.dragged || this.exporting) {
      return;
    }
    if (this.tool === 'fill') {
      this.tool = 'pencil';
    }
    this.adjustingImages = false;
    const guides = new Guides();
    guides.use(kind, this.visibleArea());
    this.shape = {guides, history: new History(() => {}, 0), stale: true};
    this.lastTap = null;
    this.redraw();
    this.emit();
  }

  previewShape() {
    this.shape.stale = false;
    this.engine.beginStroke(this.brush(this.tool));
    this.engine.strokeAlong(this.shape.guides.outline(), this.shapePressure);
  }

  setShapePressure(pressure) {
    this.shapePressure = pressure;
    this.toolChanged();
  }

  // applyShape draws the shape for good.
  applyShape() {
    if (!this.shape || this.busy || this.dragged || !this.canDraw()) {
      return;
    }
    this.previewShape();
    this.shape = null;
    this.lastTap = null;
    if (this.engine.endStroke()) {
      this.changed();
    }
    this.redraw();
    this.emit();
  }

  cancelShape() {
    if (this.shape && !this.dragged) {
      this.shape = null;
      this.lastTap = null;
      this.engine.cancelStroke();
      this.redraw();
      this.emit();
    }
  }

  // Only for boxes.
  toggleEqual() {
    this.editGuide(guides => guides.toggleEqual());
  }

  // Only for paths.
  toggleClosed() {
    this.editGuide(guides => guides.toggleClosed());
  }

  // Reference images.

  // adjustImages chooses whether the pen moves images, or draws.
  adjustImages(adjusting) {
    if (this.shape || this.exporting || this.busy || this.drawing || this.dragged) {
      return;
    }
    this.adjustingImages = adjusting;
    this.lastTap = null;
    this.redraw();
    this.emit();
  }

  // changeImages makes an undoable change to the list of images.
  changeImages(list) {
    this.recordImages(this.references.list, list);
    this.references.list = list;
  }

  recordImages(before, after) {
    const entry = {kind: 'other', before, after, restore: list => {
      this.references.list = list;
    }};
    this.engine.history.push(entry);
    return entry;
  }

  pickImages() {
    return this.whileBusy('Adding images…', async () => this.addPictures(await pickPictures()));
  }

  // addImages adds files that were pasted or dropped.
  addImages(files) {
    return this.whileBusy('Adding images…', () => this.addPictures(files));
  }

  async addPictures(files) {
    if (files.length === 0) {
      return;
    }
    if (this.shape || this.exporting) {
      throw new Error('Finish what you’re doing before adding images.');
    }
    const area = this.visibleArea();
    const added = [];
    for (const file of files) {
      const picture = await importPicture(file);
      const place = placeIn(area, this.view.scale, picture.element);
      const shift = added.length * IMAGE_SPACING / this.cssScale() / this.view.scale;
      added.push({...picture, ...place, x: place.x + shift, y: place.y + shift, opacity: 1});
    }
    this.changeImages([...this.references.list, ...added]);
    this.references.selected = added.at(-1).id;
    this.adjustingImages = true;
    this.changed();
  }

  removeImage() {
    this.edit(() => {
      const {current, list} = this.references;
      if (!current) {
        return false;
      }
      this.changeImages(list.filter(image => image !== current));
    });
  }

  // setImageOpacity changes the selected image.  Later changes undo along with this
  // one, until finishImageOpacity.
  setImageOpacity(opacity) {
    this.edit(() => {
      const {references, engine: {history}} = this;
      if (!references.current) {
        return false;
      }
      const before = references.list;
      references.update(references.selected, {opacity});
      if (this.opacityChange && this.opacityChange === history.done.at(-1) && this.opacityChange.after === before) {
        this.opacityChange.after = references.list;
      } else {
        this.opacityChange = this.recordImages(before, references.list);
      }
    });
  }

  finishImageOpacity() {
    this.opacityChange = null;
  }

  // grabImage selects what is at a position in canvas pixels, and returns whether
  // there was anything.
  grabImage(x, y) {
    if (this.busy) {
      return false;
    }
    const part = this.imagePartAt(x, y);
    this.references.selected = part && part.image.id;
    if (part) {
      this.startPress(x, y);
      this.dragged = {...part, ...this.view.toWorld(x, y), before: this.references.list};
    }
    this.redraw();
    this.emit();
    return Boolean(part);
  }

  dragImage(x, y) {
    if (!this.movePress(x, y)) {
      return;  // Don't let a tap nudge the image.
    }
    const {image, corner} = this.dragged;
    const world = this.view.toWorld(x, y);
    const dx = world.x - this.dragged.x;
    const dy = world.y - this.dragged.y;
    this.references.update(image.id, corner === null ? {x: image.x + dx, y: image.y + dy} :
        scaledBy(image, corner, dx, dy, this.view.scale * this.cssScale()));
    this.redraw();
  }

  dropImage() {
    const {before} = this.dragged;
    this.dragged = null;
    if (this.references.list !== before) {
      this.recordImages(before, this.references.list);
      this.changed();
    }
  }

  // The mask.

  // editMask chooses whether to draw on the mask, or on the selected layer.
  editMask(editing) {
    this.edit(() => {
      this.engine.editingMask = editing;
    });
  }

  updateMask(changes) {
    this.edit(() => {
      this.engine.updateLayer(this.engine.mask, changes);
      this.engine.finishUpdate();
    });
  }

  clearMask() {
    this.edit(() => this.engine.clearMask());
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

  // guideMoved shows a change to what is being adjusted.
  guideMoved() {
    if (this.shape) {
      this.shape.stale = true;
      this.redraw();
    } else {
      this.placeGuide();
    }
  }

  // editGuide makes an undoable change to the shape being placed, or else to where
  // the current guide is.
  editGuide(fn) {
    this.edit(() => {
      const before = this.editing.shape();
      fn(this.editing);
      return this.recordGuide(before);
    });
    this.guideMoved();
    this.emit();
  }

  // recordGuide makes changes since before undoable, and returns whether they
  // changed the sketch.  A shape isn't part of it until it is applied.
  recordGuide(before) {
    const guides = this.editing;
    if (!guides.current) {
      return false;
    }
    const after = guides.shape();
    if (JSON.stringify(after) === JSON.stringify(before)) {
      return false;
    }
    const history = this.shape ? this.shape.history : this.engine.history;
    history.push({kind: 'other', before, after, restore: shape => guides.restore(shape)});
    return !this.shape;
  }

  centerGuide() {
    this.editGuide(guides => guides.center(this.visibleArea()));
  }

  // These are only for paths.

  removePoint() {
    if (this.editing.canRemove()) {
      this.editGuide(guides => guides.removeNode());
    }
  }

  startPathOver() {
    this.editGuide(guides => guides.startOver(this.visibleArea()));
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
    if (this.busy || this.drawing || this.dragged) {
      return;
    }
    this.lastTap = null;  // The guide may be about to change.
    if (fn() !== false) {
      this.changed();
    }
  }

  undo() {
    this.edit(() => this.shape ? this.undoShape(this.shape.history.undo(), 'before') : this.engine.undo());
  }

  redo() {
    this.edit(() => this.shape ? this.undoShape(this.shape.history.redo(), 'after') : this.engine.redo());
  }

  undoShape(entry, side) {
    if (entry) {
      entry.restore(entry[side]);
      this.guideMoved();
      this.emit();
    }
    return false;  // The sketch itself is the same.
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
      this.engine.editingMask = false;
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

  // Animation.  The frames are shared by every animated layer.

  toggleAnimated() {
    const {engine} = this;
    this.edit(() => engine.setAnimated(engine.activeLayer, !engine.activeLayer.drawings));
  }

  selectFrame(id) {
    this.edit(() => this.engine.selectFrame(id));
  }

  // stepFrame selects the next frame (1) or the previous one (-1).
  stepFrame(by) {
    const {engine} = this;
    const frame = engine.frames[engine.frameIndex() + by];
    if (frame && engine.activeLayer.drawings) {
      this.selectFrame(frame.id);
    }
  }

  addFrame(at) {
    this.edit(() => this.engine.addFrame(at));
  }

  insertFrame() {
    this.edit(() => this.engine.insertFrame());
  }

  deleteFrame() {
    this.edit(() => this.engine.deleteFrame());
  }

  moveFrame(id, at) {
    this.edit(() => this.engine.moveFrame(id, at));
  }

  // setOnion chooses whether to show the 'previous' or 'next' frame faintly.
  setOnion(which, shown) {
    this.edit(() => {
      this.engine.onion = {...this.engine.onion, [which]: shown};
    });
  }

  // Files.

  // whileBusy runs fn with drawing turned off, and shows any error it throws.
  async whileBusy(what, fn) {
    if (this.busy || this.drawing) {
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
    if (this.busy || this.drawing || !this.confirmDiscard()) {
      return;
    }
    const layer = newLayer('Layer 1');
    this.engine.replaceSketch([layer], layer);
    Object.assign(this.view, new View());
    this.guides.load(null);
    this.references.load([]);
    this.replaced(null);
    this.redraw();
    this.emit();
  }

  // replaced records that a different sketch is showing.
  replaced(target) {
    this.saveTarget = target;
    this.exporting = null;
    this.shape = null;
    this.adjustingImages = false;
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
        const {view, guides, images} = await readSketch(this.engine, picked.file);
        Object.assign(this.view, view);
        this.guides.load(guides);
        this.references.load(images);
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
        await target.write(await writeSketch(this.engine, this.view, this.guides, this.references.list));
        this.saveTarget = target;
        this.unsaved = false;
      }
    });
  }

  // update reloads the page to use a new release.
  update() {
    return this.whileBusy('Updating…', async () => {
      await this.autosave.flush();
      location.reload();
    });
  }

  startExport() {
    if (this.shape) {
      this.say('Apply or cancel the shape before exporting.');
    } else if (!this.drawing) {
      this.exporting = {rect: null};
      this.adjustingImages = false;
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
