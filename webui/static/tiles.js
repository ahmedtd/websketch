// Tile arithmetic, and storage for tiles on the GPU.

export const TILE_SIZE = 256;

// Each tile keeps reduced copies of itself, for drawing when zoomed out.  Level
// n is 2^n times smaller than the tile.
export const LEVELS = 6;

const TILES_PER_PAGE = 64;

export function tileKey(x, y) {
  return x + ',' + y;
}

// tileRange returns the inclusive range of tiles that touch a world rectangle.
export function tileRange(left, top, right, bottom) {
  return {
    x0: Math.floor(left / TILE_SIZE),
    y0: Math.floor(top / TILE_SIZE),
    x1: Math.floor(right / TILE_SIZE),
    y1: Math.floor(bottom / TILE_SIZE),
  };
}

// TilePool hands out tile-sized slots.  Slots live in pages, which are texture
// arrays, so that many tiles can be drawn with one set of bindings.
//
// A slot is {page, layer}.  The contents of a newly allocated slot are
// undefined, except for blank, which is always empty.
export class TilePool {
  constructor(device, format) {
    this.device = device;
    this.format = format;
    this.pages = [];
    this.free = [];
    this.blank = this.alloc();
  }

  alloc() {
    if (this.free.length === 0) {
      this.addPage();
    }
    return this.free.pop();
  }

  release(slot) {
    this.free.push(slot);
  }

  addPage() {
    const texture = this.device.createTexture({
      label: `${this.format} tiles ${this.pages.length}`,
      size: [TILE_SIZE, TILE_SIZE, TILES_PER_PAGE],
      format: this.format,
      mipLevelCount: LEVELS,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING |
             GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    });
    const page = {
      index: this.pages.length,
      texture,
      arrayView: texture.createView({dimension: '2d-array'}),
      slotViews: new Map(),
    };
    this.pages.push(page);
    for (let layer = TILES_PER_PAGE - 1; layer >= 0; layer--) {
      this.free.push({page, layer});
    }
  }

  // view returns a view of one level of one slot.
  view(slot, level) {
    const id = slot.layer * LEVELS + level;
    let view = slot.page.slotViews.get(id);
    if (!view) {
      view = slot.page.texture.createView({
        dimension: '2d',
        baseArrayLayer: slot.layer,
        arrayLayerCount: 1,
        baseMipLevel: level,
        mipLevelCount: 1,
      });
      slot.page.slotViews.set(id, view);
    }
    return view;
  }
}
