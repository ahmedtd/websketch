// Turns the path of an airbrush into overlapping dabs.

// Dabs per radius of travel.
const DABS_PER_RADIUS = 8;

// A leaning pen stretches dabs by at most this much.
const MAX_STRETCH = 2.5;

// The strength of a dab integrated along its middle, relative to its radius.
// This is the area under the falloff in dabs.wgsl, (1 - x^2)^2, from -1 to 1.
const FALLOFF_AREA = 16 / 15;

const mix = (a, b, t) => a + (b - a) * t;

export class Spray {
  constructor(brush) {
    this.brush = brush;
    this.spacing = Math.max(0.5, brush.radius / DABS_PER_RADIUS);
    this.sinceDab = 0;   // Distance traveled since the last dab.
    this.deposited = 0;  // How opaque the paint is where the pen is.
  }

  // add returns the dabs for new segments of a StrokePath.
  add(segments) {
    const dabs = [];
    for (const {a, b} of segments) {
      if (a === b) {
        this.press(b, dabs);
      } else {
        this.travel(a, b, dabs);
      }
    }
    return dabs;
  }

  // press tops the paint up to what the pressure calls for, so that holding
  // still adds nothing, but pressing harder does.
  press(at, dabs) {
    const flow = this.brush.flow(at.p);
    if (flow > this.deposited) {
      dabs.push(this.dab(at, (flow - this.deposited) / (1 - this.deposited)));
      this.deposited = flow;
    }
  }

  travel(a, b, dabs) {
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    let distance = this.spacing - this.sinceDab;
    for (; distance <= length; distance += this.spacing) {
      const t = distance / length;
      const at = {};
      for (const field of ['x', 'y', 'p', 'tiltX', 'tiltY']) {
        at[field] = mix(a[field], b[field], t);
      }
      // Choose the strength so that all the dabs over one spot add up to the
      // flow.  They can't quite reach 1.
      const flow = Math.min(0.998, this.brush.flow(at.p));
      const alpha = 1 - (1 - flow) ** (this.spacing / this.brush.radius / FALLOFF_AREA);
      if (alpha > 0) {
        dabs.push(this.dab(at, alpha));
      }
      this.deposited = flow;
    }
    this.sinceDab = length - (distance - this.spacing);
  }

  // dab returns {x, y, axisX, axisY, minor, alpha}, an ellipse whose long half
  // axis is (axisX, axisY).
  dab({x, y, tiltX, tiltY}, alpha) {
    const {radius} = this.brush;
    const lean = Math.hypot(tiltX, tiltY);
    if (lean < 0.01) {
      return {x, y, axisX: radius, axisY: 0, minor: radius, alpha};
    }
    const major = radius * Math.min(MAX_STRETCH, 1 / Math.sqrt(Math.max(1e-6, 1 - lean * lean)));
    return {x, y, axisX: major * tiltX / lean, axisY: major * tiltY / lean, minor: radius, alpha};
  }
}
