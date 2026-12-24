// Paths of Bézier curves that run smoothly through a list of nodes.
//
// A node is {x, y, cusp, in, out}.  in and out are the control points before and
// after it, relative to it, or null for ones that are placed automatically.  The
// path is smooth at a node, unless cusp is set: then it can turn sharply there.

// How far a stroke may stray from a path, in world pixels.
const FLATNESS = 0.05;

// How finely to search each segment for the point nearest the pen.
const STEPS = 256;

// How far along the path a stroke can move at once, as a multiple of how far the
// pen is from it.  It needs to be enough to get around a sharp corner whose inside
// the pen has cut across, but not to jump between unrelated parts of the path.
const REACH = 4;

// How close to a corner a stroke goes before turning, in world pixels.
const CORNER = 0.2;

const mix = (a, b, t) => a + (b - a) * t;
const between = (p, q, t) => ({x: mix(p.x, q.x, t), y: mix(p.y, q.y, t)});
const distance = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
const minus = (p, q) => ({x: p.x - q.x, y: p.y - q.y});
const plus = (p, q) => ({x: p.x + q.x, y: p.y + q.y});
const times = (p, k) => ({x: p.x * k, y: p.y * k});

// withLength returns a vector's direction with another length.
function withLength(v, length) {
  const size = Math.hypot(v.x, v.y);
  return size > 0 ? times(v, length / size) : {x: 0, y: 0};
}

export const newNode = (x, y) => ({x, y, cusp: false, in: null, out: null});

// controlsOf returns the positions {in, out} of every node's control points.
// Those outside the ends of the path are null.  A closed path has no ends: it goes
// on from the last node to the first.
export function controlsOf(nodes, closed = false) {
  const last = nodes.length - 1;
  const nodeAt = i => nodes[(i + nodes.length) % nodes.length];
  const hasBefore = i => closed || i > 0;
  const hasAfter = i => closed || i < last;
  const controls = nodes.map((node, i) => {
    const at = side => node[side] ? plus(node, node[side]) : null;
    const control = {in: hasBefore(i) ? at('in') : null, out: hasAfter(i) ? at('out') : null};
    if (node.cusp || !hasBefore(i) || !hasAfter(i) || (control.in && control.out)) {
      return control;
    }
    // Go through at the angle halfway between the directions to its neighbors.
    const before = distance(nodeAt(i - 1), node);
    const after = distance(nodeAt(i + 1), node);
    let along;
    if (control.in) {
      along = minus(node, control.in);
    } else if (control.out) {
      along = minus(control.out, node);
    } else {
      const forward = withLength(minus(nodeAt(i + 1), node), 1);
      along = minus(forward, withLength(minus(nodeAt(i - 1), node), 1));
      if (Math.hypot(along.x, along.y) < 1e-6) {
        along = {x: -forward.y, y: forward.x};  // It doubles back on itself.
      }
    }
    return {in: control.in || minus(node, withLength(along, before / 3)),
            out: control.out || plus(node, withLength(along, after / 3))};
  });

  // Ends and corners bend as little as the other end of the segment allows.
  const controlsAt = i => controls[(i + nodes.length) % nodes.length];
  const relaxed = (node, other, control) => control ? between(node, control, 0.5) : between(node, other, 1 / 3);
  return controls.map((control, i) => ({
    in: control.in || (hasBefore(i) ? relaxed(nodes[i], nodeAt(i - 1), controlsAt(i - 1).out) : null),
    out: control.out || (hasAfter(i) ? relaxed(nodes[i], nodeAt(i + 1), controlsAt(i + 1).in) : null),
  }));
}

// segmentsOf returns the four points of each of the path's curves.
export function segmentsOf(nodes, closed = false) {
  const controls = controlsOf(nodes, closed);
  return (closed ? nodes : nodes.slice(1)).map((_, i) => {
    const next = (i + 1) % nodes.length;
    return [nodes[i], controls[i].out, controls[next].in, nodes[next]];
  });
}

function pointOn([a, b, c, d], t) {
  const s = 1 - t;
  const [ka, kb, kc, kd] = [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t];
  return {x: ka * a.x + kb * b.x + kc * c.x + kd * d.x, y: ka * a.y + kb * b.y + kc * c.y + kd * d.y};
}

// pathShape returns a path of two or more nodes as a shape; see shapeOf in
// guides.js.  Whole numbers t are the nodes.  count is how many curves it has.
export function pathShape(nodes, closed = false) {
  const segments = segmentsOf(nodes, closed);
  const at = t => {
    const i = Math.min(segments.length - 1, Math.max(0, Math.floor(t)));
    return pointOn(segments[i], t - i);
  };

  // Points along the path, and how far along it they are.
  const count = segments.length * STEPS;
  const points = [];
  const along = [0];
  for (let i = 0; i <= count; i++) {
    points.push(at(i / STEPS));
    if (i > 0) {
      along.push(along[i - 1] + distance(points[i - 1], points[i]));
    }
  }

  const nearest = (p, from) => {
    let first = 0;
    let last = count;
    if (from !== null) {
      const start = Math.min(count, Math.max(0, Math.round(from * STEPS)));
      const reach = REACH * distance(p, at(from));
      first = last = start;
      while (first > 0 && along[start] - along[first] <= reach) {
        first--;
      }
      while (last < count && along[last] - along[start] <= reach) {
        last++;
      }
    }
    let best = first;
    for (let i = first + 1; i <= last; i++) {
      if (distance(points[i], p) < distance(points[best], p)) {
        best = i;
      }
    }
    // Then narrow it down, on each side separately in case this is a corner.
    const narrow = (low, high) => {
      for (let i = 0; i < 40; i++) {
        const third = (high - low) / 3;
        if (distance(at(low + third), p) < distance(at(high - third), p)) {
          high -= third;
        } else {
          low += third;
        }
      }
      return (low + high) / 2;
    };
    const middle = best / STEPS;
    return [narrow(Math.max(0, best - 1) / STEPS, middle), narrow(middle, Math.min(count, best + 1) / STEPS)]
        .reduce((a, b) => distance(at(b), p) < distance(at(a), p) ? b : a, middle);
  };

  // The largest second derivative gives how sharply a curve can bend.
  const bend = Math.max(...segments.map(([a, b, c, d]) =>
    6 * Math.max(Math.hypot(a.x - 2 * b.x + c.x, a.y - 2 * b.y + c.y),
                 Math.hypot(b.x - 2 * c.x + d.x, b.y - 2 * c.y + d.y))));

  // Strokes are smoothed, which would round off corners if they didn't go right
  // up to them.
  const stops = [];
  nodes.forEach((node, i) => {
    if (node.cusp && i > 0 && i < nodes.length - 1) {
      const [, , c] = segments[i - 1];
      const [, b] = segments[i];
      const margin = control => Math.min(1 / STEPS, CORNER / (3 * distance(node, control)));
      stops.push(i - margin(c), i, i + margin(b));
    }
  });
  return {at, nearest, count: segments.length, step: Math.min(1 / 16, Math.sqrt(8 * FLATNESS / bend)), stops};
}

// These return a new list of nodes.

// moveControl puts a node's in or out control point at a position.  Unless the
// node is a cusp, the other one turns to stay in line with it.
export function moveControl(nodes, index, side, x, y) {
  const node = {...nodes[index], [side]: {x: x - nodes[index].x, y: y - nodes[index].y}};
  const other = side === 'in' ? 'out' : 'in';
  if (!node.cusp && node[other]) {
    node[other] = withLength(times(node[side], -1), Math.hypot(node[other].x, node[other].y));
  }
  return nodes.with(index, node);
}

// insertNode adds a node on the path, at t.
export function insertNode(nodes, t, closed = false) {
  const segments = segmentsOf(nodes, closed);
  const i = Math.min(segments.length - 1, Math.floor(t));
  const next = (i + 1) % nodes.length;
  const part = t - i;
  const [a, b, c, d] = segments[i];
  const [ab, bc, cd] = [between(a, b, part), between(b, c, part), between(c, d, part)];
  const [abc, bcd] = [between(ab, bc, part), between(bc, cd, part)];
  const middle = between(abc, bcd, part);
  const node = newNode(middle.x, middle.y);
  const before = {...nodes[i]};
  const after = {...nodes[next]};
  // Keep the shape of curves that were adjusted by hand.
  if (before.out || after.in) {
    node.in = minus(abc, middle);
    node.out = minus(bcd, middle);
    before.out = before.out && minus(ab, a);
    after.in = after.in && minus(cd, d);
  }
  return nodes.with(i, before).with(next, after).toSpliced(i + 1, 0, node);
}

// setCusp makes a node a corner, or smooth.  Either way, its control points go
// back to being placed automatically, since the old ones wouldn't suit it.
export function setCusp(nodes, index, cusp) {
  return nodes.with(index, {...nodes[index], cusp, in: null, out: null});
}

export function validNodes(nodes) {
  const isPoint = p => Boolean(p) && Number.isFinite(p.x) && Number.isFinite(p.y);
  return Array.isArray(nodes) && nodes.every(node =>
    isPoint(node) && typeof node.cusp === 'boolean' &&
    (node.in === null || isPoint(node.in)) && (node.out === null || isPoint(node.out)));
}
