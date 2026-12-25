// Keeps a copy of the sketch in the browser's own storage, so that it survives
// a crash or a closed tab.
//
// Only tiles and images that changed since the last save are written.  Each save is a
// single transaction, so a crash part way leaves the previous one intact.

import {gzip} from './compress.js';
import {TILES_PER_BATCH, batches, describeImage, describeLayers, describeTimeline, loadSketch} from './sketch-file.js';

const DELAY_MS = 1000;

const promised = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

function openDatabase(name) {
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('tiles');   // Blobs, by tile or image id.
    request.result.createObjectStore('sketch');  // One object, at 'current'.
  };
  return promised(request);
}

// onlyTab resolves to whether this is the only tab using name, and keeps others
// out until it closes.
function onlyTab(name) {
  return new Promise(resolve => {
    navigator.locks.request(name, {ifAvailable: true}, lock => {
      resolve(Boolean(lock));
      return lock ? new Promise(() => {}) : undefined;
    });
  });
}

export class Autosave {
  // onStatus is called with one of:
  //   'off'      not saving
  //   'pending'  there are changes to save
  //   'saved'    everything is saved
  //   'failed'   the last save failed
  // and a message for the user, if there is one.
  constructor(engine, view, guides, references, onStatus, name = 'websketch') {
    this.engine = engine;
    this.view = view;
    this.guides = guides;
    this.references = references;
    this.onStatus = onStatus;
    this.name = name;
    this.database = null;
    this.enabled = false;
    this.savedTiles = new Set();
    this.timer = 0;
    this.saving = null;
    this.changedAgain = false;
    this.hurry = false;
  }

  // start restores the last sketch, if there is one, and resolves to whether
  // there was.
  async start() {
    try {
      if (!await onlyTab(this.name)) {
        this.onStatus('off', 'Websketch is open in another tab, so this one isn’t autosaving.');
        return false;
      }
      this.database = await openDatabase(this.name);
    } catch (err) {
      this.onStatus('off', 'Autosave isn’t available: ' + err.message);
      return false;
    }
    let restored;
    try {
      restored = await this.restore();
    } catch (err) {
      this.onStatus('off', 'Your last sketch couldn’t be restored (' + err.message +
                           '). It is being kept, so autosave is off until you choose New or open a file.');
      return false;
    }
    this.enable();
    return restored;
  }

  // enable starts saving, replacing whatever was saved before.
  enable() {
    if (this.database && !this.enabled) {
      this.enabled = true;
      this.onStatus('saved');
    }
  }

  async restore() {
    const transaction = this.database.transaction(['sketch', 'tiles']);
    const [sketch, stored] = await Promise.all([
      promised(transaction.objectStore('sketch').get('current')),
      promised(transaction.objectStore('tiles').getAllKeys()),
    ]);
    // Set even if restoring fails, so that a later save cleans these up.
    this.savedTiles = new Set(stored);
    if (!sketch) {
      return false;
    }
    const images = await loadSketch(this.engine, sketch, async ({id}) => {
      const blob = await promised(this.database.transaction('tiles').objectStore('tiles').get(id));
      if (!blob) {
        throw new Error('part of it is missing');
      }
      return blob;
    });
    Object.assign(this.view, sketch.view);
    this.guides.load(sketch.guides);
    this.references.load(images);
    return true;
  }

  // changed schedules a save.
  changed() {
    if (!this.enabled) {
      return;
    }
    this.onStatus('pending');
    if (this.saving) {
      this.changedAgain = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.save(), DELAY_MS);
  }

  // flush saves any changes without waiting, since the page may be about to go away.
  async flush() {
    if (this.saving) {
      this.hurry = true;
    } else if (this.timer) {
      await this.save();
    }
  }

  // save saves now.
  async save() {
    clearTimeout(this.timer);
    this.timer = 0;
    this.changedAgain = false;
    this.saving = this.write();
    let failure = null;
    try {
      await this.saving;
    } catch (err) {
      failure = err;
    }
    this.saving = null;
    const {hurry} = this;
    this.hurry = false;
    if (failure) {
      this.onStatus('failed', 'Autosave failed: ' + failure.message + '. Save to a file to be safe.');
    } else if (this.changedAgain && hurry) {
      await this.save();
    } else if (this.changedAgain) {
      this.changed();
    } else {
      this.onStatus('saved');
    }
  }

  write() {
    const {engine, view, database} = this;
    const all = [];
    const describe = tiles => {
      const list = Array.from(tiles.values());
      // Solid tiles have no pixels to store.
      list.filter(tile => !tile.color).forEach(tile => all.push(tile));
      return list.map(({id, x, y, color}) => color ? {id, x, y, color} : {id, x, y});
    };
    const images = this.references.list;
    const sketch = {
      view: {x: view.x, y: view.y, scale: view.scale},
      guides: structuredClone(this.guides.toJSON()),
      activeLayer: engine.layers.indexOf(engine.activeLayer),
      layers: describeLayers(engine, describe),
      timeline: describeTimeline(engine),
      mask: {visible: engine.mask.visible, inverted: engine.mask.inverted, tiles: describe(engine.mask.tiles)},
      images: images.map(image => ({id: image.id, ...describeImage(image)})),
    };

    return engine.holdTiles(async () => {
      const added = [];
      for (const batch of batches(all.filter(tile => !this.savedTiles.has(tile.id)), TILES_PER_BATCH)) {
        const compressed = await Promise.all((await engine.readTiles(batch)).map(gzip));
        batch.forEach((tile, i) => added.push([tile.id, new Blob([compressed[i]])]));
      }
      for (const {id, blob} of images) {
        if (!this.savedTiles.has(id)) {
          added.push([id, blob]);
        }
      }
      const current = new Set([...all, ...images].map(({id}) => id));

      const transaction = database.transaction(['sketch', 'tiles'], 'readwrite');
      const done = new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error || new Error('the browser stopped it'));
      });
      const tiles = transaction.objectStore('tiles');
      for (const [id, blob] of added) {
        tiles.put(blob, id);
      }
      for (const id of this.savedTiles) {
        if (!current.has(id)) {
          tiles.delete(id);
        }
      }
      transaction.objectStore('sketch').put(sketch, 'current');
      await done;
      this.savedTiles = current;
    });
  }
}
