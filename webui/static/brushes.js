// The drawing tools.

// Sizes are widths in world pixels.
export const TOOLS = {
  pen: {name: 'Pen', key: 'p', minSize: 1, maxSize: 40, size: 4, opacity: 1},
  pencil: {name: 'Pencil', key: 'n', minSize: 1, maxSize: 40, size: 4, opacity: 1},
  eraser: {name: 'Eraser', key: 'e', minSize: 4, maxSize: 600, size: 40},
  airbrush: {name: 'Airbrush', key: 'a', minSize: 10, maxSize: 1200, size: 160, opacity: 1},
  // This one isn't a brush; see fill.js.
  fill: {name: 'Fill', key: 'f', opacity: 1},
};

// parseColor turns #rrggbb into three numbers from 0 to 1.
export function parseColor(hex) {
  return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
}

// makeBrush returns what the engine needs to draw with a tool.
//
// A line brush draws a line that is no darker where it crosses itself.  radius
// gives the distance from the line's center to the middle of its soft edge, and
// strength how opaque it is, for a pressure from 0 to 1.  softness is half the
// width of the edge.
//
// A spray brush builds up overlapping dabs that fade out to radius.  flow gives
// how opaque the middle of a stroke gets, for a pressure from 0 to 1.
export function makeBrush(tool, {size, color, opacity}) {
  switch (tool) {
  case 'pen':
    return {
      shape: 'line', erase: false, color: parseColor(color), opacity,
      radius: pressure => size / 2 * (0.7 + 0.6 * pressure),
      strength: () => 1,
      softness: Math.min(0.8, size * 0.2),
    };
  case 'pencil':
    return {
      shape: 'line', erase: false, color: parseColor(color), opacity,
      radius: pressure => size / 2 * (0.6 + 0.6 * pressure),
      // Faint for a light touch, and full a little before the pen's limit, which is
      // hard to reach.
      strength: pressure => 0.05 + 0.95 * Math.min(1, pressure / 0.9) ** 1.3,
      softness: Math.min(0.8, size * 0.2),
    };
  case 'eraser':
    return {
      shape: 'line', erase: true, color: [0, 0, 0], opacity: 1,
      radius: pressure => size / 2 * (0.7 + 0.3 * pressure),
      strength: () => 1,
      softness: Math.max(0.8, size * 0.12),
    };
  case 'airbrush':
    return {
      shape: 'spray', erase: false, color: parseColor(color), opacity,
      radius: size / 2,
      // Gentle at first, and full a little before the pen's limit, which is
      // hard to reach.
      flow: pressure => {
        const t = Math.min(1, pressure / 0.9);
        return t * t * (3 - 2 * t);
      },
    };
  default:
    throw new Error('unknown tool ' + tool);
  }
}
