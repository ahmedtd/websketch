// Merges strokes into tiles, shrinks tiles, and draws them on screen.  All
// colors are premultiplied by alpha.

@vertex
fn fullscreen(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  // One triangle that covers the whole target.
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}

struct Stroke {
  // Not premultiplied; alpha is the opacity of the whole stroke.
  color: vec4f,
  // 1 to remove what is below instead of covering it.
  erase: f32,
}

@group(0) @binding(0) var<uniform> stroke: Stroke;

fn apply_stroke(below: vec4f, coverage: f32) -> vec4f {
  let alpha = coverage * stroke.color.a;
  let paint = vec4f(stroke.color.rgb, 1.0) * alpha * (1.0 - stroke.erase);
  return paint + below * (1.0 - alpha);
}

// merge: writes a tile with a finished stroke applied to it.  Pixels that end up
// empty are discarded, so an occlusion query tells whether the tile is empty.

@group(0) @binding(1) var tile: texture_2d<f32>;
@group(0) @binding(2) var tile_mask: texture_2d<f32>;

@fragment
fn merge(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let p = vec2i(position.xy);
  let color = apply_stroke(textureLoad(tile, p, 0), textureLoad(tile_mask, p, 0).r);
  if (color.a < 0.5 / 255.0) {
    discard;
  }
  return color;
}

// shrink: writes a level of a tile from the level above.

@fragment
fn shrink(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let p = vec2i(position.xy) * 2;
  return (textureLoad(tile, p, 0) +
          textureLoad(tile, p + vec2i(1, 0), 0) +
          textureLoad(tile, p + vec2i(0, 1), 0) +
          textureLoad(tile, p + vec2i(1, 1), 0)) * 0.25;
}

// composite: draws tiles, with the stroke in progress, onto the flat sheet.
// Each pixel of the sheet is exactly one pixel of the tiles' current level.

struct Sheet {
  size: vec2f,
  tile_size: f32,
  level: f32,
}

@group(0) @binding(3) var<uniform> sheet: Sheet;
@group(0) @binding(4) var tiles: texture_2d_array<f32>;
@group(0) @binding(5) var masks: texture_2d_array<f32>;

struct PlacedTile {
  // Position on the sheet, in pixels.
  @location(0) origin: vec2f,
  // Array layers of the tile and its mask.
  @location(1) layers: vec2f,
  @location(2) opacity: f32,
}

struct TileVaryings {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) origin: vec2f,
  @location(1) @interpolate(flat) layers: vec2f,
  @location(2) @interpolate(flat) opacity: f32,
}

@vertex
fn place_tile(@builtin(vertex_index) i: u32, placed: PlacedTile) -> TileVaryings {
  let corner = vec2f(f32(i & 1u), f32(i >> 1u));
  let ndc = (placed.origin + corner * sheet.tile_size) / sheet.size * 2.0 - 1.0;
  return TileVaryings(vec4f(ndc.x, -ndc.y, 0.0, 1.0), placed.origin, placed.layers, placed.opacity);
}

@fragment
fn composite(v: TileVaryings) -> @location(0) vec4f {
  let p = vec2i(v.position.xy - v.origin);
  let level = i32(sheet.level);
  let below = textureLoad(tiles, p, i32(v.layers.x), level);
  let coverage = textureLoad(masks, p, i32(v.layers.y), level).r;
  return apply_stroke(below, coverage) * v.opacity;
}

// present: stretches the sheet onto the screen.

struct Screen {
  // The sheet position of the screen's top left corner.
  offset: vec2f,
  // Screen pixels per sheet pixel.
  scale: f32,
}

@group(0) @binding(6) var<uniform> screen: Screen;
@group(0) @binding(7) var flat_sheet: texture_2d<f32>;
@group(0) @binding(8) var linear_sampler: sampler;

@fragment
fn present(@builtin(position) position: vec4f) -> @location(0) vec4f {
  var p = screen.offset + position.xy / screen.scale;
  // When enlarging, only blend across a screen pixel at the boundary between
  // sheet pixels, so that they stay crisp rather than blurring together.
  let boundary = floor(p + 0.5);
  p = boundary + clamp((p - boundary) * max(screen.scale, 1.0), vec2f(-0.5), vec2f(0.5));
  let color = textureSampleLevel(flat_sheet, linear_sampler, p / vec2f(textureDimensions(flat_sheet)), 0.0);
  return vec4f(color.rgb, 1.0);
}
