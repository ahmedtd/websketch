// Shows the current guide over the canvas.  It is never part of the picture.

import {controlsOf, segmentsOf} from './bezier-path.js';
import {isPerspective, linesFrom} from './guides.js';

const SVG = 'http://www.w3.org/2000/svg';

// In CSS pixels.
const HANDLE_RADIUS = 9;
const CONTROL_RADIUS = 6;
const GRAB_RADIUS = 18;
const ARROW_LENGTH = 60;

export class GuideOverlay {
  // svg is an empty element that covers the canvas.
  constructor(svg) {
    this.svg = svg;
    const add = (name, className) => {
      const element = document.createElementNS(SVG, name);
      element.setAttribute('class', className);
      svg.append(element);
      return element;
    };
    // Each line is drawn twice, light then dark, so that it shows on any color.
    this.faint = [add('path', 'guide-halo faint'), add('path', 'guide-line faint')];
    this.strong = [add('path', 'guide-halo'), add('path', 'guide-line')];
    this.arrow = [add('path', 'guide-arrow-halo'), add('path', 'guide-arrow')];
    this.addHandle = () => add('rect', 'guide-handle');
    this.handles = [];
  }

  // draw shows guides, which may have none active, or hides it if guides is null.
  //   toScreen  turns world positions into CSS pixels
  //   scale     CSS pixels per world pixel
  //   pen       the world position to show perspective lines from, or null
  //   line      the perspective line that a stroke is following, or null
  //   adjust    whether the points can be moved
  draw(guides, {toScreen, scale, pen, line, adjust}) {
    const guide = guides && guides.current;
    this.svg.toggleAttribute('hidden', !guide);
    if (!guide) {
      return;
    }
    const width = this.svg.clientWidth;
    const height = this.svg.clientHeight;
    const points = guide.points.map(toScreen);
    let strong = '';
    let faint = '';
    // Vanishing points can be very far away, so only draw what is on screen.
    const segment = (from, dx, dy, t0, t1) => clipLine(from, dx, dy, t0, t1, width, height);

    if (isPerspective(guides.active)) {
      if (points.length > 1) {
        const [a, b] = points;
        faint += segment(a, b.x - a.x, b.y - a.y, -Infinity, Infinity);  // The horizon.
      }
      for (const each of pen ? linesFrom(guides.active, guide, pen) : []) {
        const from = toScreen(pen);
        const length = each.to ? Math.hypot(each.to.x - pen.x, each.to.y - pen.y) * scale : Infinity;
        const chosen = !line || (each.to ? each.to === line.to : each.axis === line.axis);
        const main = segment(from, each.dx, each.dy, each.to ? 0 : -Infinity, length);
        if (chosen) {
          strong += main;
        } else {
          faint += main;
        }
        // Carry on past the pen, since strokes can go that way too.
        if (each.to) {
          faint += segment(from, each.dx, each.dy, -Infinity, 0);
        }
      }
    } else if (guides.active === 'line') {
      const [a, b] = points;
      strong = segment(a, b.x - a.x, b.y - a.y, 0, 1);
    } else if (guides.active === 'circle') {
      const [center, edge] = points;
      const r = Math.hypot(edge.x - center.x, edge.y - center.y);
      strong = `M${center.x - r} ${center.y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
    } else if (guides.active === 'rectangle') {
      strong = `M${points.map(p => `${p.x} ${p.y}`).join('L')}Z`;
    } else if (guides.active === 'ellipse') {
      const [a, b, c, d] = points;
      const [left, right] = [[a, d], [b, c]].map(([p, q]) => `${(p.x + q.x) / 2} ${(p.y + q.y) / 2}`);
      const radii = [b, d].map(p => Math.hypot(p.x - a.x, p.y - a.y) / 2).join(' ');
      const turn = `${radii} ${guide.up * 180 / Math.PI} 1 0`;
      strong = `M${left}A${turn} ${right}A${turn} ${left}`;
      faint = `M${points.map(p => `${p.x} ${p.y}`).join('L')}Z`;
    } else {
      segmentsOf(guide.points, guide.closed).forEach((curve, i) => {
        const [a, b, c, d] = curve.map(toScreen);
        strong += `${i === 0 ? `M${a.x} ${a.y}` : ''}C${b.x} ${b.y} ${c.x} ${c.y} ${d.x} ${d.y}`;
      });
    }
    for (const control of adjust ? grabPoints(guides, scale).filter(({part}) => part === 'control') : []) {
      const node = points[control.index];
      const end = toScreen(control);
      faint += segment(node, end.x - node.x, end.y - node.y, 0, 1);
    }
    this.strong.forEach(path => path.setAttribute('d', strong));
    this.faint.forEach(path => path.setAttribute('d', faint));

    const arrow = adjust && guides.arrow(ARROW_LENGTH / scale);
    this.arrow.forEach(path => path.setAttribute('d', arrow ? arrowPath(toScreen(arrow.from), toScreen(arrow.to)) : ''));

    const shown = adjust ? grabPoints(guides, scale).filter(({part}) => part !== 'arrow') :
        isPerspective(guides.active) ? guide.points : [];
    while (this.handles.length < shown.length) {
      this.handles.push(this.addHandle());
    }
    this.handles.forEach((handle, i) => {
      const point = shown[i];
      handle.toggleAttribute('hidden', !point);
      if (point) {
        const {x, y} = toScreen(point);
        const radius = !adjust ? 3 : point.part === 'control' ? CONTROL_RADIUS : HANDLE_RADIUS;
        const corner = point.part === 'point' && guide.points[point.index].cusp;
        for (const [name, value] of Object.entries({x: x - radius, y: y - radius, width: 2 * radius, height: 2 * radius,
                                                    rx: corner ? 0 : radius})) {
          handle.setAttribute(name, value);
        }
        handle.classList.toggle('control', point.part === 'control');
        handle.classList.toggle('selected', point.part === 'point' && point.index === guides.selected);
      }
    });
  }
}

// arrowPath returns path data for an arrow with an open head.
function arrowPath(from, to) {
  // A quarter of the way back from the tip, and out to each side.
  const dx = (to.x - from.x) / 4;
  const dy = (to.y - from.y) / 4;
  const side = sign => `${to.x - dx - sign * dy * 0.7} ${to.y - dy + sign * dx * 0.7}`;
  return `M${from.x} ${from.y}L${to.x} ${to.y}M${side(1)}L${to.x} ${to.y}L${side(-1)}`;
}

// grabPoints returns everything that can be dragged, as {part, x, y}, in world
// coordinates.  part is one of:
//   'point'    one of the current guide's points, at index
//   'control'  a control point of the path's selected node, which is at index.
//              side is 'in' or 'out'
//   'arrow'    the tip of a perspective's arrow
// scale is CSS pixels per world pixel.
export function grabPoints(guides, scale) {
  const {points, closed} = guides.current;
  const parts = points.map(({x, y}, index) => ({part: 'point', index, x, y}));
  if (guides.active === 'bezier' && guides.selected >= 0) {
    const index = guides.selected;
    for (const [side, control] of Object.entries(controlsOf(points, closed)[index])) {
      if (control) {
        parts.push({part: 'control', index, side, ...control});
      }
    }
  }
  const arrow = guides.arrow(ARROW_LENGTH / scale);
  if (arrow) {
    parts.push({part: 'arrow', ...arrow.to});
  }
  return parts;
}

// handleAt returns the index of the point nearest (x, y) and close enough to
// grab, or -1.  Everything is in CSS pixels.
export function handleAt(points, x, y) {
  let best = -1;
  let closest = GRAB_RADIUS;
  points.forEach((point, i) => {
    const distance = Math.hypot(point.x - x, point.y - y);
    if (distance <= closest) {
      best = i;
      closest = distance;
    }
  });
  return best;
}

// clipLine returns path data for the part of a line that is inside the screen.
// The line is from + (dx, dy) * t, for t from t0 to t1.
export function clipLine(from, dx, dy, t0, t1, width, height) {
  if (dx === 0 && dy === 0) {
    return '';
  }
  for (const [start, speed, size] of [[from.x, dx, width], [from.y, dy, height]]) {
    if (speed === 0) {
      if (start < 0 || start > size) {
        return '';
      }
      continue;
    }
    const ends = [-start / speed, (size - start) / speed];
    t0 = Math.max(t0, Math.min(...ends));
    t1 = Math.min(t1, Math.max(...ends));
  }
  return t0 < t1 ? `M${from.x + dx * t0} ${from.y + dy * t0}L${from.x + dx * t1} ${from.y + dy * t1}` : '';
}
