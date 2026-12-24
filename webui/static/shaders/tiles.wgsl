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
  // What the sketch's mask does: 0 for nothing, 1 to protect what it covers, or 2
  // to protect everything else.
  protect: f32,
}

@group(0) @binding(0) var<uniform> stroke: Stroke;

// mask_alpha is how much the sketch's mask covers the pixel.
fn apply_stroke(below: vec4f, coverage: f32, mask_alpha: f32) -> vec4f {
  var open = 1.0;
  if (stroke.protect == 1.0) {
    open = 1.0 - mask_alpha;
  } else if (stroke.protect == 2.0) {
    open = mask_alpha;
  }
  let alpha = coverage * stroke.color.a * open;
  let paint = vec4f(stroke.color.rgb, 1.0) * alpha * (1.0 - stroke.erase);
  return paint + below * (1.0 - alpha);
}

// merge: writes a tile with a finished stroke applied to it.  Pixels that end up
// empty are discarded, so an occlusion query tells whether the tile is empty.

@group(0) @binding(1) var tile: texture_2d<f32>;
@group(0) @binding(2) var tile_mask: texture_2d<f32>;
@group(0) @binding(9) var tile_protection: texture_2d<f32>;

@fragment
fn merge(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let p = vec2i(position.xy);
  let color = apply_stroke(textureLoad(tile, p, 0), textureLoad(tile_mask, p, 0).r,
                           textureLoad(tile_protection, p, 0).a);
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
@group(0) @binding(10) var protections: texture_2d_array<f32>;

struct PlacedTile {
  // Position on the sheet, in pixels.
  @location(0) origin: vec2f,
  // Array layers of the tile, the stroke's mask, and the sketch's mask.
  @location(1) layers: vec3f,
  @location(2) opacity: f32,
}

struct TileVaryings {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) origin: vec2f,
  @location(1) @interpolate(flat) layers: vec3f,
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
  let mask_alpha = textureLoad(protections, p, i32(v.layers.z), level).a;
  return apply_stroke(below, coverage, mask_alpha) * v.opacity;
}

// tint: shows what the sketch's mask protects, with any stroke being added to it.

const TINT = vec3f(0.85, 0.1, 0.45);

struct TintedArea {
  @location(0) origin: vec2f,
  @location(1) size: vec2f,
  // Array layers of the mask's tile and the stroke's mask.  Larger areas than a
  // tile have blank ones.
  @location(2) layers: vec2f,
  // How strong the tint is, and 1 if the mask protects what it doesn't cover.
  @location(3) strength_inverted: vec2f,
}

struct TintVaryings {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) origin: vec2f,
  @location(1) @interpolate(flat) layers: vec2f,
  @location(2) @interpolate(flat) strength_inverted: vec2f,
}

@vertex
fn place_tint(@builtin(vertex_index) i: u32, area: TintedArea) -> TintVaryings {
  let corner = vec2f(f32(i & 1u), f32(i >> 1u));
  let ndc = (area.origin + corner * area.size) / sheet.size * 2.0 - 1.0;
  return TintVaryings(vec4f(ndc.x, -ndc.y, 0.0, 1.0), area.origin, area.layers, area.strength_inverted);
}

@fragment
fn tint(v: TintVaryings) -> @location(0) vec4f {
  let p = min(vec2i(v.position.xy - v.origin), vec2i(i32(sheet.tile_size) - 1));
  let level = i32(sheet.level);
  let below = textureLoad(tiles, p, i32(v.layers.x), level);
  let alpha = apply_stroke(below, textureLoad(masks, p, i32(v.layers.y), level).r, 0.0).a;
  return vec4f(TINT, 1.0) * v.strength_inverted.x * mix(alpha, 1.0 - alpha, v.strength_inverted.y);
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
