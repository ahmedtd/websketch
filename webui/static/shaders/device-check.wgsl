// Exercises the GPU operations the painting engine depends on.

// Two overlapping copies of a half-covered, full-target dab.
@vertex
fn fullscreen(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  // One triangle that covers the whole target.
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn half_dab() -> @location(0) vec4f {
  return vec4f(0.5);
}

@group(0) @binding(0) var mask: texture_2d<f32>;

// Merges a stroke mask into a tile, as premultiplied red.
@fragment
fn merge(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let coverage = textureLoad(mask, vec2i(pos.xy), 0).r;
  return vec4f(1.0, 0.0, 0.0, 1.0) * coverage;
}
