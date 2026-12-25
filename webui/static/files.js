// Opening and saving files on the user's computer.

const SKETCH = {description: 'Websketch sketch', accept: {'application/x-websketch': ['.websketch']}};
const JPEG = {description: 'JPEG picture', accept: {'image/jpeg': ['.jpg', '.jpeg']}};
export const FILE_TYPES = {sketch: SKETCH, jpeg: JPEG};

// The user closing a file picker isn't an error.
const unlessCanceled = err => {
  if (err.name === 'AbortError') {
    return null;
  }
  throw err;
};

// pickSaveTarget asks where to save, and resolves to {name, write}, or null if
// the user cancels.  Call it directly from a click, before anything slow, or the
// browser will refuse to ask.
export async function pickSaveTarget(suggestedName, type) {
  if (!window.showSaveFilePicker) {
    return {name: suggestedName, write: blob => download(blob, suggestedName)};
  }
  const handle = await window.showSaveFilePicker({suggestedName, types: [type]}).catch(unlessCanceled);
  return handle && handleTarget(handle);
}

function handleTarget(handle) {
  return {
    name: handle.name,
    write: async blob => {
      // The file is only replaced when this is closed.
      const stream = await handle.createWritable();
      try {
        await stream.write(blob);
      } catch (err) {
        await stream.abort();
        throw err;
      }
      await stream.close();
    },
  };
}

function download(blob, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

// pickPictures asks for pictures to add, and resolves to a list of files.
export function pickPictures() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.multiple = true;
  return new Promise(resolve => {
    input.onchange = () => resolve(Array.from(input.files));
    input.oncancel = () => resolve([]);
    input.click();
  });
}

// pickSketch asks for a sketch to open, and resolves to {file, target}, or null.
// target is null if the browser can't save back to the same file.
export async function pickSketch() {
  if (window.showOpenFilePicker) {
    const handles = await window.showOpenFilePicker({types: [SKETCH]}).catch(unlessCanceled);
    return handles && {file: await handles[0].getFile(), target: handleTarget(handles[0])};
  }
  const input = document.createElement('input');
  input.type = 'file';
  // Not limited by extension, which iPadOS doesn't recognize.
  return new Promise(resolve => {
    input.onchange = () => resolve({file: input.files[0], target: null});
    input.oncancel = () => resolve(null);
    input.click();
  });
}
