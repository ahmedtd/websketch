// Compression of tiles, for saving.

export async function gzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// gunzip throws unless blob decompresses to exactly size bytes.  It stops early
// rather than expanding more than that.
export async function gunzip(blob, size) {
  const out = new Uint8Array(size);
  let length = 0;
  const reader = blob.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  for (;;) {
    const {done, value} = await reader.read();
    if (done) {
      break;
    }
    if (length + value.length > size) {
      await reader.cancel();
      throw new Error('A tile is larger than it should be');
    }
    out.set(value, length);
    length += value.length;
  }
  if (length !== size) {
    throw new Error('A tile is smaller than it should be');
  }
  return out;
}
