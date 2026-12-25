// Undo and redo.
//
// Tiles are never modified, only replaced, so undoing is a matter of putting
// the old ones back.  An entry is one of:
//   {kind: 'tiles', layer, drawing, frame, changes: [{key, before, after}]}
//     where before and after are tiles, or null.  drawing is the Map they are in,
//     and frame is its frame's id if the layer is animated
//   {kind: 'layers', before, after}
//     where before and after are what the engine's structure method returns
//   {kind: 'properties', layer, before, after}
//     where before and after have the same few of a layer's name, visible and
//     opacity
//   {kind: 'other', before, after, restore}
//     for changes outside the engine, where restore(before) undoes them
//
// Entries own the tiles that only they can bring back.

// drawingsOf returns every Map of tiles that a layer has; see newLayer in engine.js.
export function drawingsOf({tiles, drawings}) {
  return drawings ? Array.from(drawings.values()) : [tiles];
}

export class History {
  // release is called with each tile that can no longer be brought back.
  // maxTiles limits how many tiles are kept just for undoing.  Solid tiles count
  // for much less, since they hardly take any memory.
  constructor(release, maxTiles) {
    this.release = release;
    this.maxTiles = maxTiles;
    this.done = [];
    this.undone = [];
  }

  push(entry) {
    this.clearUndone();
    this.done.push(entry);
    let held = this.done.reduce((sum, e) => sum + weight(tilesOnlyIn(e, 'before')), 0);
    // Always allow undoing the latest change, however big.
    while (this.done.length > 1 && held > this.maxTiles) {
      const tiles = tilesOnlyIn(this.done.shift(), 'before');
      held -= weight(tiles);
      tiles.forEach(this.release);
    }
  }

  // undo and redo return the entry to apply, or undefined.
  undo() {
    const entry = this.done.pop();
    if (entry) {
      this.undone.push(entry);
    }
    return entry;
  }

  redo() {
    const entry = this.undone.pop();
    if (entry) {
      this.done.push(entry);
    }
    return entry;
  }

  clearUndone() {
    for (const entry of this.undone) {
      tilesOnlyIn(entry, 'after').forEach(this.release);
    }
    this.undone = [];
  }

  clear() {
    this.clearUndone();
    for (const entry of this.done) {
      tilesOnlyIn(entry, 'before').forEach(this.release);
    }
    this.done = [];
  }

  // forget replaces a tile that turned out to be empty with null.
  forget(tile) {
    for (const entry of [...this.done, ...this.undone]) {
      for (const change of entry.kind === 'tiles' ? entry.changes : []) {
        if (change.before === tile) {
          change.before = null;
        }
        if (change.after === tile) {
          change.after = null;
        }
      }
    }
  }
}

const weight = tiles => tiles.reduce((sum, tile) => sum + (tile.color ? 0.001 : 1), 0);

// tilesOnlyIn returns the tiles in one side of an entry that aren't in the
// other.
function tilesOnlyIn(entry, side) {
  if (entry.kind === 'tiles') {
    return entry.changes.map(change => change[side]).filter(Boolean);
  }
  if (entry.kind === 'properties' || entry.kind === 'other') {
    return [];
  }
  const others = new Set(entry[side === 'before' ? 'after' : 'before'].contents.flatMap(drawingsOf));
  return entry[side].contents.flatMap(drawingsOf).filter(drawing => !others.has(drawing))
      .flatMap(drawing => Array.from(drawing.values()));
}
