// Draws line segments into one tile of a stroke mask.  Positions are in pixels
// from the tile's top left corner.

const TILE_SIZE = 256.0;

struct Segment {
  // Each end is x, y, radius, strength.
  @location(0) a: vec4f,
  @location(1) b: vec4f,
  @location(2) softness: f32,
}

struct Varyings {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) a: vec4f,
  @location(1) @interpolate(flat) b: vec4f,
  @location(2) @interpolate(flat) softness: f32,
}

@vertex
fn vertex(@builtin(vertex_index) i: u32, segment: Segment) -> Varyings {
  // A box around the segment, as a triangle strip.
  let corner = vec2f(f32(i & 1u), f32(i >> 1u));
  let reach = max(segment.a.z, segment.b.z) + segment.softness;
  let low = min(segment.a.xy, segment.b.xy) - reach;
  let high = max(segment.a.xy, segment.b.xy) + reach;
  let ndc = mix(low, high, corner) / TILE_SIZE * 2.0 - 1.0;
  return Varyings(vec4f(ndc.x, -ndc.y, 0.0, 1.0), segment.a, segment.b, segment.softness);
}

@fragment
fn fragment(v: Varyings) -> @location(0) vec4f {
  let along = v.b.xy - v.a.xy;
  let from_a = v.position.xy - v.a.xy;
  let t = clamp(dot(from_a, along) / max(dot(along, along), 1e-6), 0.0, 1.0);
  let distance = length(from_a - along * t);
  let radius = mix(v.a.z, v.b.z, t);
  let strength = mix(v.a.w, v.b.w, t);
  return vec4f(strength * (1.0 - smoothstep(radius - v.softness, radius + v.softness, distance)));
}
