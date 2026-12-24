// Draws airbrush dabs into one tile of a stroke mask.  Positions are in pixels
// from the tile's top left corner.

const TILE_SIZE = 256.0;

struct Dab {
  @location(0) center: vec2f,
  // The long half axis of the ellipse.
  @location(1) axis: vec2f,
  // The length of the short half axis, and the strength at the center.
  @location(2) minor_alpha: vec2f,
}

struct Varyings {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) center: vec2f,
  @location(1) @interpolate(flat) axis: vec2f,
  @location(2) @interpolate(flat) minor_alpha: vec2f,
}

@vertex
fn vertex(@builtin(vertex_index) i: u32, dab: Dab) -> Varyings {
  let corner = vec2f(f32(i & 1u), f32(i >> 1u)) * 2.0 - 1.0;
  let ndc = (dab.center + corner * length(dab.axis)) / TILE_SIZE * 2.0 - 1.0;
  return Varyings(vec4f(ndc.x, -ndc.y, 0.0, 1.0), dab.center, dab.axis, dab.minor_alpha);
}

@fragment
fn fragment(v: Varyings) -> @location(0) vec4f {
  let from_center = v.position.xy - v.center;
  let major = length(v.axis);
  let along = dot(from_center, v.axis) / (major * major);
  let across = (from_center.x * v.axis.y - from_center.y * v.axis.x) / (major * v.minor_alpha.x);
  let falloff = max(0.0, 1.0 - along * along - across * across);
  return vec4f(falloff * falloff * v.minor_alpha.y);
}
