// Reference images: pictures to draw from or trace.  They are attached to the
// sketch, behind its layers, but are never part of the picture.
//
// An image is {id, blob, element, x, y, width, height, opacity}, where blob is the
// encoded picture, element is an <img> showing it, and the rest says where it is in
// the world.  Images are never modified, only replaced, so that undo can simply put
// back an old list of them.

// Bigger pictures are shrunk to fit this many pixels on each side.
const MAX_SIDE = 4096;

// What this module encodes pictures as.  Some browsers can only make PNGs.
export const IMAGE_TYPES = ['image/webp', 'image/png'];
const QUALITY = 0.92;

// How much of the view a new image fills, at most.
const FILL = 0.5;

// The smallest that dragging makes the longer side, in CSS pixels.
const MIN_DRAG_SIZE = 32;

export class References {
  constructor() {
    this.load([]);
  }

  load(list) {
    this.list = list;       // From the bottom up.
    this.selected = null;   // An image's id.
  }

  // current returns the selected image, or undefined.
  get current() {
    return this.list.find(({id}) => id === this.selected);
  }

  // update changes some of an image's x, y, width, height and opacity.
  update(id, changes) {
    this.list = this.list.map(image => image.id === id ? {...image, ...changes} : image);
  }

  // at returns the topmost image at a world position, or undefined.
  at({x, y}) {
    return this.list.findLast(image => x >= image.x && x <= image.x + image.width &&
                                       y >= image.y && y <= image.y + image.height);
  }
}

// cornersOf returns an image's corners, each followed by the ones next to it.
export function cornersOf({x, y, width, height}) {
  return [{x, y}, {x: x + width, y}, {x: x + width, y: y + height}, {x, y: y + height}];
}

// scaledBy returns the new {x, y, width, height} of an image after dragging one of
// its corners by (dx, dy).  It keeps its proportions, and the opposite corner stays
// in place.  scale is CSS pixels per world pixel.
export function scaledBy(image, corner, dx, dy, scale) {
  const corners = cornersOf(image);
  const fixed = corners[(corner + 2) % 4];
  const across = {x: corners[corner].x - fixed.x, y: corners[corner].y - fixed.y};
  const wanted = 1 + (dx * across.x + dy * across.y) / (across.x ** 2 + across.y ** 2);
  // Something already smaller than the limit can stay that way.
  const least = Math.min(1, MIN_DRAG_SIZE / scale / Math.max(image.width, image.height));
  const factor = Math.max(least, wanted);
  return {
    x: fixed.x + Math.min(0, across.x * factor),
    y: fixed.y + Math.min(0, across.y * factor),
    width: image.width * factor,
    height: image.height * factor,
  };
}

// placeIn returns the {x, y, width, height} for a new image in the middle of area,
// a world rectangle seen at scale screen pixels per world pixel.
export function placeIn(area, scale, {naturalWidth, naturalHeight}) {
  const factor = Math.min(1 / scale, FILL * area.width / naturalWidth, FILL * area.height / naturalHeight);
  const width = naturalWidth * factor;
  const height = naturalHeight * factor;
  return {x: area.x + (area.width - width) / 2, y: area.y + (area.height - height) / 2, width, height};
}

// openPicture resolves to an <img> of a blob, ready to show, or throws.
export async function openPicture(blob) {
  const element = new Image();
  element.draggable = false;
  element.alt = '';
  const url = URL.createObjectURL(blob);
  try {
    element.src = url;
    await element.decode();
  } finally {
    URL.revokeObjectURL(url);
  }
  if (!element.naturalWidth || !element.naturalHeight) {
    throw new Error('the picture has no size');
  }
  return element;
}

// importPicture resolves to the {id, blob, element} of a picture file.  The file is
// encoded again, which limits its size and leaves out anything hidden in it, such as
// where a photo was taken.
export async function importPicture(file) {
  let original;
  try {
    original = await openPicture(file);
  } catch (err) {
    throw new Error(`“${file.name}” isn’t a picture that this browser can open.`);
  }
  const {naturalWidth, naturalHeight} = original;
  const factor = Math.min(1, MAX_SIDE / Math.max(naturalWidth, naturalHeight));
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(naturalWidth * factor)),
                                     Math.max(1, Math.round(naturalHeight * factor)));
  const context = canvas.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(original, 0, 0, canvas.width, canvas.height);
  const blob = await canvas.convertToBlob({type: IMAGE_TYPES[0], quality: QUALITY});
  return {id: crypto.randomUUID(), blob, element: await openPicture(blob)};
}

// ReferenceView shows the images, and a frame around the selected one.
export class ReferenceView {
  // layer is an empty element behind the canvas, and frame one over it.
  constructor(layer, frame) {
    this.layer = layer;
    this.frame = frame;
    this.shown = [];
    this.handles = cornersOf({x: 0, y: 0, width: 1, height: 1}).map(({x, y}) => {
      const handle = document.createElement('span');
      handle.style.left = x * 100 + '%';
      handle.style.top = y * 100 + '%';
      frame.append(handle);
      return handle;
    });
  }

  // draw shows a list of images.  toScreen turns world positions into CSS pixels,
  // and scale is CSS pixels per world pixel.  framed is the selected image, if any.
  draw(images, framed, toScreen, scale) {
    if (images !== this.shown) {
      this.layer.replaceChildren(...images.map(({element}) => element));
      this.shown = images;
    }
    for (const {element, opacity, ...image} of images) {
      const {x, y} = toScreen(image);
      element.style.opacity = opacity;
      element.style.transform = `translate(${x}px, ${y}px) scale(${image.width * scale / element.naturalWidth}, ${
          image.height * scale / element.naturalHeight})`;
    }
    this.frame.hidden = !framed;
    if (framed) {
      const {x, y} = toScreen(framed);
      this.frame.style.transform = `translate(${x}px, ${y}px)`;
      this.frame.style.width = framed.width * scale + 'px';
      this.frame.style.height = framed.height * scale + 'px';
    }
  }
}
