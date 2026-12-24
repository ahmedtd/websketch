// Turns pen, mouse, touch and wheel input into drawing and moving the view.
//
// Pens and mice draw.  They move the view instead with the space bar held, or
// with any button but the main one (such as the buttons on a pen's barrel).  The
// eraser end of a pen erases, whatever the tool.
// Fingers never draw: one moves the view, and two also zoom it.

import {samplesOf} from './pointer-stats.js';

// Touches this soon after the pen was last near the screen are probably the
// hand holding it.
const PALM_MS = 500;

// A palm often lands just before the pen comes near.  If touches turn out to be a
// palm this soon after they began, whatever they did to the view is undone.
const PALM_FIRST_MS = 1500;

// How far fingers move before the view does, in CSS pixels.
const TOUCH_SLOP = 8;

// The button number of the eraser end of a pen.
const ERASER_BUTTON = 5;

// tiltOf returns the shadow on the screen of a pen of length 1.
export function tiltOf(ev) {
  if (ev.altitudeAngle !== undefined) {
    const length = Math.cos(ev.altitudeAngle);
    return [length * Math.cos(ev.azimuthAngle), length * Math.sin(ev.azimuthAngle)];
  }
  const x = Math.tan((ev.tiltX || 0) * Math.PI / 180);
  const y = Math.tan((ev.tiltY || 0) * Math.PI / 180);
  const length = Math.hypot(x, y, 1);
  return [x / length, y / length];
}

// attachInput listens for input on canvas.  actions has:
//   beginStroke(eraser), extendStroke(x, y, pressure, tiltX, tiltY), endStroke(),
//   cancelStroke()
//   hover(x, y), with no arguments when the pointer has left, which returns
//     whether there is something to grab there
//   grab(x, y), which returns whether it did, then dragTo(x, y) and drop()
//   panBy(dx, dy), zoomBy(factor, x, y)
//   rememberView(), which returns a function that puts the view back
// with positions in canvas pixels.  It returns a function that stops listening.
export function attachInput(canvas, actions) {
  let drawing = null;           // The id of the pointer that is drawing.
  let dragging = null;          // The id of the pointer that grabbed something.
  let canGrab = false;          // Whether the pointer is over something to grab.
  let panning = null;           // {id, x, y} of the pointer that is panning.
  const touches = new Map();    // {x, y}, by pointer id.
  // {time, start, moving, undo} of the touches, from the first one down to the last
  // one up.  start is the gesture before it moved, and undo is from rememberView.
  let touching = null;
  let spaceHeld = false;
  let lastPenTime = -Infinity;

  const position = ev => {
    const rect = canvas.getBoundingClientRect();
    return {x: (ev.clientX - rect.left) * canvas.width / rect.width,
            y: (ev.clientY - rect.top) * canvas.height / rect.height};
  };

  const updateCursor = () => {
    canvas.style.cursor = panning || dragging !== null ? 'grabbing' : spaceHeld || canGrab ? 'grab' : 'crosshair';
  };

  // rejectPalm ignores the current touches until they lift.
  const rejectPalm = ev => {
    if (touches.size > 0 && ev.timeStamp - touching.time < PALM_FIRST_MS && touching.moving) {
      touching.undo();
    }
    touches.clear();
  };

  const penSeen = ev => {
    if (ev.pointerType === 'pen') {
      lastPenTime = ev.timeStamp;
      rejectPalm(ev);
    }
  };

  const down = ev => {
    ev.preventDefault();
    penSeen(ev);
    if (ev.pointerType === 'touch') {
      if (drawing === null && dragging === null && ev.timeStamp - lastPenTime > PALM_MS) {
        canvas.setPointerCapture(ev.pointerId);
        if (touches.size === 0) {
          touching = {time: ev.timeStamp, moving: false, undo: actions.rememberView()};
        }
        touches.set(ev.pointerId, position(ev));
        touching.start = gesture(touches);
      }
      return;
    }
    if (drawing !== null || dragging !== null || panning) {
      return;
    }
    touches.clear();
    canvas.setPointerCapture(ev.pointerId);
    const {x, y} = position(ev);
    if ((ev.button !== 0 && ev.button !== ERASER_BUTTON) || spaceHeld) {
      panning = {id: ev.pointerId, x, y};
      updateCursor();
      return;
    }
    if (ev.button === 0 && actions.grab(x, y)) {
      dragging = ev.pointerId;
      updateCursor();
      return;
    }
    drawing = ev.pointerId;
    actions.beginStroke(ev.button === ERASER_BUTTON);
    actions.extendStroke(x, y, ev.pressure, ...tiltOf(ev));
  };

  const move = ev => {
    penSeen(ev);
    if (ev.pointerType !== 'touch') {
      const {x, y} = position(ev);
      canGrab = actions.hover(x, y);
      updateCursor();
    }
    if (ev.pointerId === dragging) {
      const {x, y} = position(ev);
      actions.dragTo(x, y);
    } else if (ev.pointerId === drawing) {
      for (const sample of samplesOf(ev)) {
        const {x, y} = position(sample);
        actions.extendStroke(x, y, sample.pressure, ...tiltOf(sample));
      }
    } else if (panning && ev.pointerId === panning.id) {
      const {x, y} = position(ev);
      actions.panBy(x - panning.x, y - panning.y);
      panning.x = x;
      panning.y = y;
    } else if (touches.has(ev.pointerId)) {
      const before = gesture(touches);
      touches.set(ev.pointerId, position(ev));
      const after = gesture(touches);
      if (!touching.moving) {
        const {start} = touching;
        const moved = Math.max(Math.hypot(after.x - start.x, after.y - start.y), Math.abs(after.spread - start.spread));
        touching.moving = moved * canvas.clientWidth / canvas.width >= TOUCH_SLOP;
        return;
      }
      actions.panBy(after.x - before.x, after.y - before.y);
      if (before.spread > 0 && after.spread > 0) {
        actions.zoomBy(after.spread / before.spread, after.x, after.y);
      }
    }
  };

  const finish = ev => {
    if (ev.type === 'pointercancel' && touches.has(ev.pointerId)) {
      rejectPalm(ev);  // The device decided that it was one.
    }
    penSeen(ev);
    touches.delete(ev.pointerId);
    if (touches.size > 0) {
      touching.start = gesture(touches);
    }
    if (ev.pointerId === drawing) {
      drawing = null;
      if (ev.type === 'pointercancel') {
        actions.cancelStroke();
      } else {
        actions.endStroke();
      }
    } else if (ev.pointerId === dragging) {
      dragging = null;
      actions.drop();
      updateCursor();
    } else if (panning && ev.pointerId === panning.id) {
      panning = null;
      updateCursor();
    }
  };

  const leave = () => actions.hover();

  const wheel = ev => {
    ev.preventDefault();
    if (drawing !== null) {
      return;
    }
    // Wheels can report distance in pixels, lines or pages.
    const unit = [1, 16, 400][ev.deltaMode] * canvas.width / canvas.clientWidth;
    if (ev.ctrlKey || ev.metaKey) {
      const {x, y} = position(ev);
      const amount = Math.min(25, Math.max(-25, ev.deltaY * [1, 16, 400][ev.deltaMode]));
      actions.zoomBy(Math.exp(-amount / 100), x, y);
    } else {
      // Some browsers already turn shift and the wheel into sideways scrolling.
      const sideways = ev.shiftKey && ev.deltaX === 0;
      actions.panBy(-(sideways ? ev.deltaY : ev.deltaX) * unit, -(sideways ? 0 : ev.deltaY) * unit);
    }
  };

  const key = ev => {
    // Leave the space bar alone when it would press a focused button.
    if (ev.code !== 'Space' || (ev.type === 'keydown' && ev.target !== document.body)) {
      return;
    }
    ev.preventDefault();
    spaceHeld = ev.type === 'keydown';
    updateCursor();
  };
  const blur = () => {
    spaceHeld = false;
    updateCursor();
  };
  const block = ev => ev.preventDefault();

  const listeners = [
    [canvas, 'pointerdown', down],
    [canvas, 'pointermove', move],
    [canvas, 'pointerup', finish],
    [canvas, 'pointercancel', finish],
    [canvas, 'pointerleave', leave],
    [canvas, 'wheel', wheel],
    [canvas, 'contextmenu', block],
    // Without this, iPadOS can treat pen strokes as handwriting or a tap to zoom.
    [canvas, 'touchstart', block],
    [window, 'keydown', key],
    [window, 'keyup', key],
    [window, 'blur', blur],
  ];
  for (const [target, type, fn] of listeners) {
    target.addEventListener(type, fn, {passive: false});
  }
  updateCursor();
  return () => {
    for (const [target, type, fn] of listeners) {
      target.removeEventListener(type, fn);
    }
  };
}

// gesture returns the center of the touches, and their average distance from it.
function gesture(touches) {
  const points = Array.from(touches.values());
  const x = points.reduce((sum, p) => sum + p.x, 0) / points.length;
  const y = points.reduce((sum, p) => sum + p.y, 0) / points.length;
  const spread = points.reduce((sum, p) => sum + Math.hypot(p.x - x, p.y - y), 0) / points.length;
  return {x, y, spread};
}
