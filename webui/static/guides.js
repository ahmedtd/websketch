// Guides: perspective lines and shapes that strokes can be made to follow.
//
// This is only geometry, in world coordinates.  See guide-overlay.js for how
// guides look.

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
  // The ends are the first and last points.
  bezier: {name: 'Bézier curve', points: [[0.35, 0.6], [0.4, 0.3], [0.6, 0.3], [0.65, 0.6]], snap: true},
};

// An up direction this close to the top of the canvas becomes exactly that.
const UPRIGHT_WITHIN = 6 * Math.PI / 180;

// How far a stroke may stray from a curved guide, in world pixels.
const FLATNESS = 0.05;

// How finely to search a Bézier curve for the point nearest the pen.
const BEZIER_STEPS = 256;

const TAU = 2 * Math.PI;
const mix = (a, b, t) => a + (b - a) * t;

export const isPerspective = kind => kind.startsWith('perspective');

// Guides holds the guide in use, and remembers the others.
export class Guides {
  constructor() {
    this.active = null;   // A key of GUIDE_KINDS, or null for no guide.
    // {points: [{x, y}], snap, up}, by kind.  up is the angle of a perspective's
    // up direction, in radians clockwise from the top of the canvas.
    this.settings = {};
  }

  get current() {
    return this.active && this.settings[this.active];
  }

  // use switches to a kind of guide, or to none.  A guide that hasn't been used
  // before goes in the middle of area, which is {x, y, width, height}.
  use(kind, area) {
    this.active = kind;
    if (kind && !this.settings[kind]) {
      this.settings[kind] = {points: [], snap: GUIDE_KINDS[kind].snap, up: 0};
      this.center(area);
    }
  }

  // center puts the current guide back to how it starts.
  center({x, y, width, height}) {
    this.current.points = GUIDE_KINDS[this.active].points.map(
        ([fx, fy]) => ({x: x + fx * width, y: y + fy * height}));
    this.current.up = 0;
  }

  // arrow returns the current guide's arrow for the up direction, as its two ends
  // {from, to}, or null if it doesn't have one.
  arrow(length) {
    if (!GUIDE_KINDS[this.active].axes) {
      return null;
    }
    const {points, up} = this.current;
    // Halfway along the horizon, or at the only vanishing point.
    const other = points[1] || points[0];
    const from = {x: (points[0].x + other.x) / 2, y: (points[0].y + other.y) / 2};
    return {from, to: {x: from.x + length * Math.sin(up), y: from.y - length * Math.cos(up)}};
  }

  // pointUpAt turns the up direction towards a position.
  pointUpAt(x, y) {
    const {from} = this.arrow(1);
    if (x !== from.x || y !== from.y) {
      const up = Math.atan2(x - from.x, from.y - y);
      this.current.up = Math.abs(up) < UPRIGHT_WITHIN ? 0 : up;
    }
  }

  // movePoint moves one of the current guide's points, and any that go with it.
  movePoint(index, x, y) {
    const {points} = this.current;
    const dx = x - points[index].x;
    const dy = y - points[index].y;
    let moving = [index];
    if (this.active === 'circle' && index === 0) {
      moving = [0, 1];
    } else if (this.active === 'bezier' && index === 0) {
      moving = [0, 1];
    } else if (this.active === 'bezier' && index === 3) {
      moving = [3, 2];
    }
    this.current.points = points.map((p, i) => moving.includes(i) ? {x: p.x + dx, y: p.y + dy} : p);
  }

  // follow returns something to pass a new stroke's samples through, or null if
  // strokes are free.  Its add and finish methods return the samples to draw, as
  // [x, y, pressure, tiltX, tiltY].  If restart is set after add, what it returned
  // replaces the whole stroke so far.  Perspectives wait for the pen to travel
  // decideAfter before choosing a line.
  follow(decideAfter) {
    if (!this.current || !this.current.snap) {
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
  // sketches were saved before guides had an up direction.
  load(saved) {
    const {active, settings} = structuredClone(saved ? {active: saved.active, settings: saved.settings} :
        {active: null, settings: {}});
    this.active = active;
    this.settings = {};
    for (const [kind, {points, snap, up = 0}] of Object.entries(settings)) {
      this.settings[kind] = {points, snap, up};
    }
  }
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
        Array.isArray(guide.points) && guide.points.length === GUIDE_KINDS[kind].points.length &&
        guide.points.every(p => p && Number.isFinite(p.x) && Number.isFinite(p.y)));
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
    const samples = [];
    for (let i = 1; i <= count; i++) {
      const part = i / count;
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
//                     is instead the one reached by sliding towards p from there,
//                     so that a stroke doesn't jump between parts of a shape
//   step              is how far apart values of t can be, if straight lines
//                     between them are to look like the shape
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
    return bezier(points);
  default:
    throw new Error('unknown shape ' + kind);
  }
}

function bezier([a, b, c, d]) {
  const at = t => {
    const s = 1 - t;
    const [ka, kb, kc, kd] = [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t];
    return {x: ka * a.x + kb * b.x + kc * c.x + kd * d.x, y: ka * a.y + kb * b.y + kc * c.y + kd * d.y};
  };
  const nearest = (p, from) => {
    const distance = t => {
      const q = at(t);
      return Math.hypot(q.x - p.x, q.y - p.y);
    };
    const rough = i => distance(i / BEZIER_STEPS);
    let best = 0;
    if (from === null) {
      for (let i = 1; i <= BEZIER_STEPS; i++) {
        if (rough(i) < rough(best)) {
          best = i;
        }
      }
    } else {
      best = Math.round(from * BEZIER_STEPS);
      const direction = best < BEZIER_STEPS && rough(best + 1) < rough(best) ? 1 : -1;
      while (best + direction >= 0 && best + direction <= BEZIER_STEPS && rough(best + direction) < rough(best)) {
        best += direction;
      }
    }
    // Then narrow it down.
    let low = Math.max(0, (best - 1) / BEZIER_STEPS);
    let high = Math.min(1, (best + 1) / BEZIER_STEPS);
    for (let i = 0; i < 40; i++) {
      const third = (high - low) / 3;
      if (distance(low + third) < distance(high - third)) {
        high -= third;
      } else {
        low += third;
      }
    }
    return (low + high) / 2;
  };
  // The largest second derivative gives how sharply it can bend.
  const bend = 6 * Math.max(Math.hypot(a.x - 2 * b.x + c.x, a.y - 2 * b.y + c.y),
                            Math.hypot(b.x - 2 * c.x + d.x, b.y - 2 * c.y + d.y));
  return {at, nearest, step: Math.min(1 / 16, Math.sqrt(8 * FLATNESS / bend))};
}
