// Checks that this device can do what the painting engine needs, by doing it
// and reading back the pixels.

import {loadShader, openGPU} from './gpu.js';

const SIZE = 256;

// OVER accumulates coverage like repeated passes of an airbrush.  MAX keeps the
// strongest coverage, like a pencil that doesn't darken where it overlaps.
const OVER = {srcFactor: 'one', dstFactor: 'one-minus-src', operation: 'add'};
const MAX = {srcFactor: 'one', dstFactor: 'one', operation: 'max'};

async function readTexture(device, texture, layer, bytesPerPixel) {
  const bytesPerRow = SIZE * bytesPerPixel;
  const buffer = device.createBuffer({
    size: bytesPerRow * SIZE,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({texture, origin: [0, 0, layer]}, {buffer, bytesPerRow}, [SIZE, SIZE]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const bytes = buffer.getMappedRange().slice(0);
  buffer.destroy();
  return bytes;
}

function draw(device, pipeline, view, instances, bindGroup) {
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginRenderPass({colorAttachments: [{view, loadOp: 'clear', storeOp: 'store'}]});
  pass.setPipeline(pipeline);
  if (bindGroup) {
    pass.setBindGroup(0, bindGroup);
  }
  pass.draw(3, instances);
  pass.end();
  device.queue.submit([encoder.finish()]);
}

async function checkPainting(device) {
  const module = await loadShader(device, 'shaders/device-check.wgsl');
  const pipeline = (entryPoint, target) => device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: {module, entryPoint: 'fullscreen'},
    fragment: {module, entryPoint, targets: [target]},
  });

  const mask = device.createTexture({
    size: [SIZE, SIZE],
    format: 'r16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
  });
  const center = (SIZE / 2) * SIZE + SIZE / 2;

  // Half floats: 0x3800 is 0.5, and 0x3a00 is 0.75.
  for (const [name, blend, want] of [['maximum', MAX, 0x3800], ['build-up', OVER, 0x3a00]]) {
    const p = await pipeline('half_dab', {format: 'r16float', blend: {color: blend, alpha: blend}});
    draw(device, p, mask.createView(), 2);
    const got = new Uint16Array(await readTexture(device, mask, 0, 2))[center];
    if (got !== want) {
      throw new Error(`Stroke mask ${name} blending gave 0x${got.toString(16)}, not 0x${want.toString(16)}`);
    }
  }

  // Merge the mask, which now holds 0.75, into the second tile of an array.
  const tiles = device.createTexture({
    size: [SIZE, SIZE, 2],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const merge = await pipeline('merge', {format: 'rgba8unorm'});
  const bindGroup = device.createBindGroup({
    layout: merge.getBindGroupLayout(0),
    entries: [{binding: 0, resource: mask.createView()}],
  });
  const view = tiles.createView({dimension: '2d', baseArrayLayer: 1, arrayLayerCount: 1});
  draw(device, merge, view, 1, bindGroup);
  const pixel = Array.from(new Uint8Array(await readTexture(device, tiles, 1, 4), center * 4, 4));
  const near = (got, want) => Math.abs(got - want) <= 1;
  if (!near(pixel[0], 191) || pixel[1] !== 0 || pixel[2] !== 0 || !near(pixel[3], 191)) {
    throw new Error(`Merging a stroke gave (${pixel.join(', ')}), not (191, 0, 0, 191)`);
  }

  // How long the page waits to get one tile back from the GPU.
  const times = [];
  for (let i = 0; i < 15; i++) {
    const start = performance.now();
    await readTexture(device, tiles, 1, 4);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);

  mask.destroy();
  tiles.destroy();
  return {readbackMs: Number(times[7].toFixed(2))};
}

// checkGPU resolves to a plain object describing the GPU.  Its error property
// is empty if everything the engine needs works.
export async function checkGPU() {
  const result = {error: ''};
  let device;
  try {
    const gpu = await openGPU();
    device = gpu.device;
    const info = gpu.adapter.info || {};
    result.adapter = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' ');
    result.software = Boolean(info.isFallbackAdapter);
    result.maxTextureDimension2D = gpu.adapter.limits.maxTextureDimension2D;
    result.maxTextureArrayLayers = gpu.adapter.limits.maxTextureArrayLayers;
    result.maxBufferSize = gpu.adapter.limits.maxBufferSize;

    device.pushErrorScope('validation');
    let failure = null;
    try {
      Object.assign(result, await checkPainting(device));
    } catch (err) {
      failure = err;
    }
    // A validation error explains a wrong pixel better than the pixel does.
    const invalid = await device.popErrorScope();
    if (invalid || failure) {
      throw invalid || failure;
    }
  } catch (err) {
    result.error = err.message;
  } finally {
    if (device) {
      device.destroy();
    }
  }
  return result;
}
