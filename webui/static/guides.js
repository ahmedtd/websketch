// Guides: perspective lines and shapes that strokes can be made to follow.
//
// This is only geometry, in world coordinates.  See guide-overlay.js for how
// guides look.

import {insertNode, moveControl, newNode, pathShape, setCusp, validNodes} from './bezier-path.js';

// Every kind of guide.
//   points  where to put its control points at first, as fractions of the view
//   snap    whether strokes follow it at first
//   axes    for perspectives, which lines stay parallel instead of meeting at a
//           vanishing point: 'up', and 'across' at a right angle to it
export const GUIDE_KINDS = {
  perspective1: {name: 'One-point perspective', points: [[0.5, 0.4]], snap: false,
                 axes: ['up', 'across']},
  perspective2: {name: 'Two-point perspective', points: [[0.25, 0.4], [0.75, 0.4]], snap: false,
                 axes: ['up']},
  perspective3: {name: 'Three-point perspective', points: [[0.25, 0.3], [0.75, 0.3], [0.5, 0.8]], snap: false},
  line: {name: 'Line', points: [[0.35, 0.5], [0.65, 0.5]], snap: true},
  // The center, and a point on the circle.
  circle: {name: 'Circle', points: [[0.5, 0.5], [0.6, 0.5]], snap: true},
  // A path through any number of points, which are nodes from bezier-path.js.
  bezier: {name: 'Bézier curve', points: [[0.35, 0.6], [0.5, 0.35], [0.65, 0.6]], snap: true},
};

// Shapes to draw, as opposed to guides to draw along.  They can also be paths, as
// above.
//   box   it is a box: its points are the corners, clockwise from the top left when
//         up is 0
//   size  how big to make it at first, as fractions of the smaller side of the view
export const BOX_KINDS = {
  rectangle: {name: 'Rectangle', box: true, size: [0.45, 0.3]},
  ellipse: {name: 'Ellipse', box: true, size: [0.45, 0.3]},
};

const KINDS = {...GUIDE_KINDS, ...BOX_KINDS};

// An up direction this close to the top of the canvas becomes exactly that.
const UPRIGHT_WITHIN = 6 * Math.PI / 180;

// How far a stroke may stray from a curved guide, in world pixels.
const FLATNESS = 0.05;

const TAU = 2 * Math.PI;
const mix = (a, b, t) => a + (b - a) * t;

export const isPerspective = kind => kind.startsWith('perspective');

// Guides holds the guide in use, and remembers the others.  The shape being drawn,
// if there is one, is in a Guides of its own.
export class Guides {
  constructor() {
    this.active = null;   // A key of GUIDE_KINDS, or null for no guide.
    // {points: [{x, y}], snap, up}, by kind.  up is the angle of the up direction of
    // a perspective or box, in radians clockwise from the top of the canvas.  Shapes
    // may also have closed, for a path that ends where it starts, or equal, for a box
    // that is kept square.
    this.settings = {};
    this.selected = -1;   // The index of the path's selected node, or -1.
  }

  get current() {
    return this.active && this.settings[this.active];
  }

  // use switches to a kind of guide, or to none.  A guide that hasn't been used
  // before goes in the middle of area, which is {x, y, width, height}.
  use(kind, area) {
    this.active = kind;
    this.selected = -1;
    if (kind && !this.settings[kind]) {
      this.settings[kind] = {points: [], snap: Boolean(KINDS[kind].snap), up: 0};
      this.center(area);
    }
  }

  // center puts the current guide back to how it starts, except that a path keeps
  // its shape and only moves.
  center({x, y, width, height}) {
    const {points} = this.current;
    if (this.active === 'bezier' && points.length > 0) {
      const middle = axis => (Math.min(...points.map(p => p[axis])) + Math.max(...points.map(p => p[axis]))) / 2;
      const dx = x + width / 2 - middle('x');
      const dy = y + height / 2 - middle('y');
      this.current.points = points.map(p => ({...p, x: p.x + dx, y: p.y + dy}));
      return;
    }
    const {box, size} = KINDS[this.active];
    if (box) {
      const half = size.map(n => n * Math.min(width, height) / 2);
      this.current.points = boxAround({x: x + width / 2, y: y + height / 2}, ...half, 0);
      this.current.up = 0;
      return;
    }
    const make = this.active === 'bezier' ? newNode : (px, py) => ({x: px, y: py});
    this.current.points = GUIDE_KINDS[this.active].points.map(
        ([fx, fy]) => make(x + fx * width, y + fy * height));
    this.current.up = 0;
  }

  // arrow returns the current guide's arrow for the up direction, as its two ends
  // {from, to}, or null if it doesn't have one.
  arrow(length) {
    const {axes, box} = KINDS[this.active];
    const {points, up} = this.current;
    if (box) {
      const middle = middleOf(points);
      const half = distance(points[0], points[3]) / 2;
      const at = far => ({x: middle.x + far * Math.sin(up), y: middle.y - far * Math.cos(up)});
      return {from: at(half), to: at(half + length)};
    }
    if (!axes) {
      return null;
    }
    // Halfway along the horizon, or at the only vanishing point.
    const other = points[1] || points[0];
    const from = {x: (points[0].x + other.x) / 2, y: (points[0].y + other.y) / 2};
    return {from, to: {x: from.x + length * Math.sin(up), y: from.y - length * Math.cos(up)}};
  }

  // pointUpAt turns the up direction towards a position.
  pointUpAt(x, y) {
    const {current} = this;
    const {box} = KINDS[this.active];
    const from = box ? middleOf(current.points) : this.arrow(1).from;
    if (x === from.x && y === from.y) {
      return;
    }
    const angle = Math.atan2(x - from.x, from.y - y);
    const up = Math.abs(angle) < UPRIGHT_WITHIN ? 0 : angle;
    if (box) {
      const [cos, sin] = [Math.cos(up - current.up), Math.sin(up - current.up)];
      current.points = current.points.map(p => {
        const [dx, dy] = [p.x - from.x, p.y - from.y];
        return {x: from.x + dx * cos - dy * sin, y: from.y + dx * sin + dy * cos};
      });
    }
    current.up = up;
  }

  // movePoint moves one of the current guide's points, and any that go with it.
  movePoint(index, x, y) {
    const {points, up, equal} = this.current;
    if (KINDS[this.active].box) {
      this.current.points = moveCorner(points, index, x, y, up, equal);
      return;
    }
    const dx = x - points[index].x;
    const dy = y - points[index].y;
    // A circle's center takes the whole circle along.
    const all = this.active === 'circle' && index === 0;
    this.current.points = points.map((p, i) => all || i === index ? {...p, x: p.x + dx, y: p.y + dy} : p);
  }

  // moveBy moves the whole guide.
  moveBy(dx, dy) {
    this.current.points = this.current.points.map(p => ({...p, x: p.x + dx, y: p.y + dy}));
  }

  // toggleEqual starts or stops keeping a box square.
  toggleEqual() {
    const {points, up, equal} = this.current;
    this.current.equal = !equal;
    if (!equal) {
      const half = Math.max(distance(points[0], points[1]), distance(points[0], points[3])) / 2;
      this.current.points = boxAround(middleOf(points), half, half, up);
    }
  }

  // The rest of the editing is only for paths.

  // toggleClosed joins the path's ends, or separates them.
  toggleClosed() {
    this.current.closed = !this.current.closed;
  }

  // onPath returns where the path is within reach of a position, as a number to
  // pass to insertNode, or null.
  onPath(x, y, reach) {
    const {points, closed} = this.current;
    if (this.active !== 'bezier' || points.length < 2) {
      return null;
    }
    const shape = pathShape(points, closed);
    const t = shape.nearest({x, y}, null);
    const on = shape.at(t);
    return Math.hypot(on.x - x, on.y - y) <= reach ? t : null;
  }

  // insertNode adds a node on the path and selects it.
  insertNode(t) {
    const {points, closed} = this.current;
    this.current.points = insertNode(points, t, closed);
    this.selected = Math.min(points.length - (closed ? 1 : 2), Math.floor(t)) + 1;
  }

  isEnd(index) {
    return !this.current.closed && (index === 0 || index === this.current.points.length - 1);
  }

  // extend adds a node beyond one of the path's ends, starting in the same place,
  // and selects it.
  extend(index) {
    const {points} = this.current;
    const node = newNode(points[index].x, points[index].y);
    if (index === points.length - 1) {
      this.current.points = [...points, node];
      this.selected = points.length;
    } else {
      this.current.points = [node, ...points];
      this.selected = 0;
    }
  }

  moveControl(index, side, x, y) {
    this.current.points = moveControl(this.current.points, index, side, x, y);
  }

  // canRemove returns whether there is a selected node that the path can do without.
  canRemove() {
    return this.active === 'bezier' && this.selected >= 0 && this.current.points.length > 2;
  }

  removeNode() {
    this.current.points = this.current.points.filter((_, i) => i !== this.selected);
    this.selected = Math.min(this.selected, this.current.points.length - 1);
  }

  // toggleCorner switches a node between smooth and a corner.  It means nothing
  // for the ends.
  toggleCorner(index) {
    const {points} = this.current;
    this.current.points = setCusp(points, index, !points[index].cusp);
  }

  // startOver goes back to a simple path in the middle of area.
  startOver(area) {
    this.current.points = [];
    this.selected = -1;
    this.center(area);
  }

  // shape returns the current guide's position, for undoing changes to it.
  shape() {
    const {points, up, closed = false, equal = false} = this.current;
    return structuredClone({kind: this.active, points, up, closed, equal});
  }

  // restore puts back what shape returned, and shows that guide.
  restore({kind, ...shape}) {
    this.active = kind;
    Object.assign(this.settings[kind], structuredClone(shape));
    this.selected = Math.min(this.selected, shape.points.length - 1);
  }

  // outline returns points along the shape, close enough together that straight
  // lines between them look like it.
  outline() {
    const {points, closed} = this.current;
    switch (this.active) {
    case 'rectangle':
      return [...points, points[0]];
    case 'ellipse': {
      const middle = middleOf(points);
      const half = (a, b) => ({x: (b.x - a.x) / 2, y: (b.y - a.y) / 2});
      const across = half(points[0], points[1]);
      const down = half(points[0], points[3]);
      const radius = Math.max(Math.hypot(across.x, across.y), Math.hypot(down.x, down.y));
      const count = Math.max(64, Math.ceil(TAU / Math.sqrt(8 * FLATNESS / radius)));
      return Array.from({length: count + 1}, (_, i) => {
        const t = TAU * (i % count) / count;
        return {x: middle.x + across.x * Math.cos(t) + down.x * Math.sin(t),
                y: middle.y + across.y * Math.cos(t) + down.y * Math.sin(t)};
      });
    }
    case 'bezier': {
      const shape = pathShape(points, closed);
      const steps = Math.ceil(1 / shape.step);
      return Array.from({length: shape.count * steps + 1}, (_, i) => shape.at(i / steps));
    }
    default:
      throw new Error('can’t outline ' + this.active);
    }
  }

  // follow returns something to pass a new stroke's samples through, or null if
  // strokes are free.  Its add and finish methods return the samples to draw, as
  // [x, y, pressure, tiltX, tiltY].  If restart is set after add, what it returned
  // replaces the whole stroke so far.  Perspectives wait for the pen to travel
  // decideAfter before choosing a line.
  follow(decideAfter) {
    if (!this.current || !this.current.snap || (this.active === 'bezier' && this.current.points.length < 2)) {
      return null;
    }
    return isPerspective(this.active) ?
        new LineFollower(p => linesFrom(this.active, this.current, p), decideAfter) :
        new ShapeFollower(shapeOf(this.active, this.current.points));
  }

  toJSON() {
    return {active: this.active, settings: this.settings};
  }

  // load replaces everything with what toJSON returned, or with nothing.  Some
  // sketches were saved before guides had an up direction, or when a curve was
  // just the four points of a single one.
  load(saved) {
    const {active, settings} = structuredClone(saved ? {active: saved.active, settings: saved.settings} :
        {active: null, settings: {}});
    this.active = active;
    this.settings = {};
    this.selected = -1;
    for (const [kind, {points, snap, up = 0}] of Object.entries(settings)) {
      this.settings[kind] = {points: kind === 'bezier' && isSingleCurve(points) ? nodesOf(points) : points, snap, up};
    }
  }
}

const distance = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
const middleOf = ([a, , c]) => ({x: (a.x + c.x) / 2, y: (a.y + c.y) / 2});

// boxAround returns the corners of a box, given half its width and height.
function boxAround({x, y}, halfWidth, halfHeight, up) {
  const [cos, sin] = [Math.cos(up), Math.sin(up)];
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([across, down]) => {
    const [dx, dy] = [across * halfWidth, down * halfHeight];
    return {x: x + dx * cos - dy * sin, y: y + dx * sin + dy * cos};
  });
}

// moveCorner returns the corners of a box after moving one, with the opposite one
// staying where it is.
function moveCorner(points, index, x, y, up, equal) {
  const fixed = points[(index + 2) % 4];
  const [cos, sin] = [Math.cos(up), Math.sin(up)];
  let width = (x - fixed.x) * cos + (y - fixed.y) * sin;
  let height = (y - fixed.y) * cos - (x - fixed.x) * sin;
  if (equal) {
    const side = Math.max(Math.abs(width), Math.abs(height));
    width = width < 0 ? -side : side;
    height = height < 0 ? -side : side;
  }
  const corner = (w, h) => ({x: fixed.x + w * cos - h * sin, y: fixed.y + w * sin + h * cos});
  // Going around, sides alternate between the box's width and height.
  const next = index % 2 === 0 ? corner(0, height) : corner(width, 0);
  const previous = index % 2 === 0 ? corner(width, 0) : corner(0, height);
  const moved = [];
  moved[index] = corner(width, height);
  moved[(index + 1) % 4] = next;
  moved[(index + 2) % 4] = fixed;
  moved[(index + 3) % 4] = previous;
  return moved;
}

const isSingleCurve = points => points.length === 4 && points[0].cusp === undefined;

function nodesOf([a, b, c, d]) {
  return [{...newNode(a.x, a.y), out: {x: b.x - a.x, y: b.y - a.y}},
          {...newNode(d.x, d.y), in: {x: c.x - d.x, y: c.y - d.y}}];
}

// validGuides returns whether saved is something that toJSON could return.
export function validGuides(saved) {
  const has = kind => Object.hasOwn(GUIDE_KINDS, kind);
  if (!saved || !saved.settings || typeof saved.settings !== 'object') {
    return false;
  }
  const {active, settings} = saved;
  return (active === null || (typeof active === 'string' && has(active) && Object.hasOwn(settings, active))) &&
      Object.entries(settings).every(([kind, guide]) =>
        has(kind) && guide && typeof guide.snap === 'boolean' && (guide.up === undefined || Number.isFinite(guide.up)) &&
        Array.isArray(guide.points) && guide.points.every(p => p && Number.isFinite(p.x) && Number.isFinite(p.y)) &&
        (kind === 'bezier' ? isSingleCurve(guide.points) || validNodes(guide.points) :
          guide.points.length === GUIDE_KINDS[kind].points.length));
}

// linesFrom returns the perspective's lines through a point.  Each has a
// direction (dx, dy) of length 1, and either the vanishing point it leads to or
// the name of its axis.
export function linesFrom(kind, {points, up}, {x, y}) {
  const lines = [];
  for (const to of points) {
    const length = Math.hypot(to.x - x, to.y - y);
    // At the vanishing point itself, there is no telling which way to go.
    if (length > 1e-6) {
      lines.push({dx: (to.x - x) / length, dy: (to.y - y) / length, to});
    }
  }
  const directions = {
    up: {dx: Math.sin(up), dy: -Math.cos(up)},
    across: {dx: Math.cos(up), dy: Math.sin(up)},
  };
  return lines.concat((GUIDE_KINDS[kind].axes || []).map(axis => ({...directions[axis], axis})));
}

// LineFollower keeps a stroke on whichever line through its start is closest to
// the way the pen has gone.  A pen's first movements can be misleading, so it may
// change its mind as the pen gets further away, and start the stroke again.
class LineFollower {
  constructor(linesAt, decideAfter) {
    this.linesAt = linesAt;
    this.furthest = decideAfter;  // The furthest the pen has been from the start.
    this.samples = [];
    this.line = null;
    this.at = null;               // Where the stroke has got to.
    this.restart = false;
  }

  add(...sample) {
    this.samples.push(sample);
    this.restart = false;
    const [start] = this.samples;
    const dx = sample[0] - start[0];
    const dy = sample[1] - start[1];
    const distance = Math.hypot(dx, dy);
    if (distance >= this.furthest) {
      this.furthest = distance;
      const line = this.closest(dx / distance, dy / distance);
      if (!this.line || line.dx !== this.line.dx || line.dy !== this.line.dy) {
        this.restart = this.line !== null;
        this.line = line;
        return this.samples.map(each => this.onLine(each));
      }
    }
    if (!this.line) {
      this.at = {x: start[0], y: start[1]};
      return [];
    }
    return [this.onLine(sample)];
  }

  // finish returns the samples of a stroke too short to have chosen a line.
  finish() {
    const [start] = this.samples;
    return this.line ? [] : this.samples.map(([, , ...rest]) => [start[0], start[1], ...rest]);
  }

  // closest returns the line closest to a direction, given with length 1.
  closest(dx, dy) {
    const [[x, y]] = this.samples;
    const lines = this.linesAt({x, y});
    if (lines.length === 0) {
      return this.line || {dx, dy};
    }
    const along = line => Math.abs(line.dx * dx + line.dy * dy);
    return lines.reduce((best, line) => along(line) > along(best) ? line : best);
  }

  onLine([x, y, ...rest]) {
    const [[startX, startY]] = this.samples;
    const {dx, dy} = this.line;
    const along = (x - startX) * dx + (y - startY) * dy;
    this.at = {x: startX + along * dx, y: startY + along * dy};
    return [this.at.x, this.at.y, ...rest];
  }
}

// ShapeFollower keeps a stroke on a shape from shapeOf.
class ShapeFollower {
  constructor(shape) {
    this.shape = shape;
    this.restart = false;
    this.last = null;  // {t, rest} of the latest sample.
    this.at = null;
  }

  add(x, y, ...rest) {
    const {shape, last} = this;
    const t = shape.nearest({x, y}, last && last.t);
    // Go along the shape, not straight across to the new position.
    const count = last ? Math.min(4096, Math.max(1, Math.ceil(Math.abs(t - last.t) / shape.step))) : 1;
    const parts = [];
    for (let i = 1; i <= count; i++) {
      parts.push(i / count);
    }
    for (const stop of last && t !== last.t && shape.stops || []) {
      const part = (stop - last.t) / (t - last.t);
      if (part > 0 && part < 1) {
        parts.push(part);
      }
    }
    parts.sort((a, b) => a - b);
    const samples = [];
    for (const part of parts) {
      this.at = shape.at(last ? mix(last.t, t, part) : t);
      samples.push([this.at.x, this.at.y, ...rest.map((n, j) => last ? mix(last.rest[j], n, part) : n)]);
    }
    this.last = {t, rest};
    return samples;
  }

  finish() {
    return [];
  }
}

// shapeOf returns a shape, whose points are at(t) for a range of numbers t.
//   nearest(p, from)  gives t for the point nearest p.  If from isn't null, it
//                     only looks at parts of the shape that a stroke could have
//                     reached from there
//   step              is how far apart values of t can be, if straight lines
//                     between them are to look like the shape
//   stops             if set, has more values of t to go through exactly
export function shapeOf(kind, points) {
  switch (kind) {
  case 'line': {
    const [a, b] = points;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const squared = dx * dx + dy * dy;
    return {
      at: t => ({x: mix(a.x, b.x, t), y: mix(a.y, b.y, t)}),
      nearest: p => squared === 0 ? 0 :
          Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / squared)),
      step: 1,
    };
  }
  case 'circle': {
    const [center, edge] = points;
    const radius = Math.hypot(edge.x - center.x, edge.y - center.y);
    return {
      at: t => ({x: center.x + radius * Math.cos(t), y: center.y + radius * Math.sin(t)}),
      nearest: (p, from) => {
        const t = Math.atan2(p.y - center.y, p.x - center.x);
        // Go the short way around.
        return from === null ? t : t + TAU * Math.round((from - t) / TAU);
      },
      step: Math.min(0.1, Math.sqrt(8 * FLATNESS / radius)),
    };
  }
  case 'bezier':
    return pathShape(points);
  default:
    throw new Error('unknown shape ' + kind);
  }
}
