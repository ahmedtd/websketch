// Access to the GPU, shared by every page.

// GPUUnavailable is thrown when the browser can't give us a usable device.  Its
// message is written to be shown to the user.
export class GPUUnavailable extends Error {}

// openGPU returns {adapter, device}, or throws GPUUnavailable.
export async function openGPU() {
  if (!window.isSecureContext) {
    throw new GPUUnavailable(
        'This page was not loaded securely, so the browser hides WebGPU. Use https://, or http://localhost.');
  }
  if (!navigator.gpu) {
    throw new GPUUnavailable('This browser does not support WebGPU, or has it turned off.');
  }
  let adapter;
  try {
    adapter = await navigator.gpu.requestAdapter({powerPreference: 'high-performance'});
  } catch (err) {
    throw new GPUUnavailable('The browser failed to find a GPU: ' + err.message);
  }
  if (!adapter) {
    throw new GPUUnavailable('This browser supports WebGPU, but not on this GPU or driver.');
  }
  try {
    return {adapter, device: await adapter.requestDevice()};
  } catch (err) {
    throw new GPUUnavailable('The browser failed to open the GPU: ' + err.message);
  }
}

// loadShader fetches and compiles a WGSL file, named relative to this module.
// Compile errors throw, with the position of the first one.
export async function loadShader(device, url) {
  const response = await fetch(new URL(url, import.meta.url));
  if (!response.ok) {
    throw new Error(`Loading ${url} failed: ${response.status}`);
  }
  const module = device.createShaderModule({label: url, code: await response.text()});
  const info = await module.getCompilationInfo();
  const error = info.messages.find(m => m.type === 'error');
  if (error) {
    throw new Error(`${url}:${error.lineNum}:${error.linePos}: ${error.message}`);
  }
  return module;
}
