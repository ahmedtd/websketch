// The timeline panel, for placing and choosing the frames of animated layers.

import {TIMELINE_LENGTH} from './engine.js';

const e = React.createElement;

// How wide each place is, in CSS pixels.  This is also in style.css.
const PLACE = 28;

// How many empty places to show after the last frame, at least.
const SPARE = 48;

// How far a frame has to be dragged before it moves, in CSS pixels.
const DRAG = 6;

// Frame is one frame on the track.  Pressing selects it, and dragging moves it.
const Frame = ({frame, number, until, active, isFree, sketch}) => {
  // {x, moved, at} while pressed, where at is where letting go would put it.
  const [drag, setDrag] = React.useState(null);
  const ref = React.useRef(null);
  React.useEffect(() => {
    if (active) {
      ref.current.scrollIntoView({block: 'nearest', inline: 'nearest'});
    }
  }, [active, frame.at]);
  // dragged returns what drag becomes when the pointer is where an event says.
  const dragged = ev => {
    const distance = ev.clientX - drag.x;
    const to = frame.at + Math.round(distance / PLACE);
    return {x: drag.x, moved: drag.moved || Math.abs(distance) >= DRAG,
            at: to === frame.at || isFree(to) ? to : drag.at};
  };
  const at = drag ? drag.at : frame.at;
  return e(React.Fragment, {},
           // It goes on showing until the next frame.
           drag || until <= frame.at + 1 ? null :
             e('div', {className: 'hold', style: {left: frame.at * PLACE, width: (until - frame.at) * PLACE}}),
           e('button', {
             ref, type: 'button', className: 'frame', 'aria-pressed': active, style: {left: at * PLACE},
             'aria-label': `Frame ${number}, at ${frame.at + 1}`, title: `Frame ${number} (drag to move)`,
             onMouseDown: ev => ev.preventDefault(),  // Leave the keyboard with the sketch.
             onPointerDown: ev => {
               if (ev.button === 0) {
                 ev.currentTarget.setPointerCapture(ev.pointerId);
                 setDrag({x: ev.clientX, moved: false, at: frame.at});
               }
             },
             onPointerMove: ev => drag && setDrag(dragged(ev)),
             onPointerUp: ev => {
               if (!drag) {
                 return;
               }
               // The latest movement may not have been drawn yet.
               const {moved, at: to} = dragged(ev);
               setDrag(null);
               if (moved) {
                 sketch.moveFrame(frame.id, to);
               } else {
                 sketch.selectFrame(frame.id);
               }
             },
             onPointerCancel: () => setDrag(null),
             // For the keyboard; pointers are dealt with above.
             onClick: ev => ev.detail === 0 && sketch.selectFrame(frame.id),
           }, number));
};

// Track is only drawn again when the frames change, since there can be many.
const Track = React.memo(({frames, activeFrame, sketch}) => {
  const last = frames.at(-1).at;
  const length = Math.min(TIMELINE_LENGTH, last + 1 + SPARE);
  const taken = new Set(frames.map(({at}) => at));
  const isFree = at => at >= 0 && at < length && !taken.has(at);
  const labels = [];
  for (let at = 4; at < length; at += 5) {
    labels.push(e('span', {key: at, className: 'place', style: {left: at * PLACE}}, at + 1));
  }
  return e('div', {className: 'track-scroll'},
           e('div', {
             className: 'track', style: {width: length * PLACE}, title: 'Tap an empty place to add a frame there',
             onClick: ev => {
               const at = Math.floor((ev.clientX - ev.currentTarget.getBoundingClientRect().left) / PLACE);
               if (!ev.target.closest('.frame') && isFree(at)) {
                 sketch.addFrame(at);
               }
             },
           }, labels, frames.map((frame, i) =>
             e(Frame, {key: frame.id, frame, number: i + 1, active: frame.id === activeFrame, isFree, sketch,
                       until: i + 1 < frames.length ? frames[i + 1].at : frame.at + 1}))));
});

export const TimelinePanel = ({state, sketch, Button}) => {
  const {frames, activeFrame, onion} = state;
  const index = frames.findIndex(({id}) => id === activeFrame);
  const skin = (which, text) =>
    e('label', {}, e('input', {type: 'checkbox', checked: onion[which],
                               onChange: ev => sketch.setOnion(which, ev.target.checked),
                               onPointerUp: ev => ev.currentTarget.blur()}), text);
  return e('section', {className: 'panel timeline', 'aria-label': 'Timeline'},
           e('div', {className: 'timeline-controls'},
             e(Button, {label: 'Previous frame (,)', disabled: index === 0, onClick: () => sketch.stepFrame(-1)}, '◀'),
             e('span', {className: 'count'}, `Frame ${index + 1} of ${frames.length}`),
             e(Button, {label: 'Next frame (.)', disabled: index === frames.length - 1,
                        onClick: () => sketch.stepFrame(1)}, '▶'),
             e(Button, {label: 'Add a frame after this one', onClick: () => sketch.insertFrame()}, 'Add frame'),
             e(Button, {label: 'Delete this frame from every animated layer', disabled: frames.length === 1,
                        onClick: () => sketch.deleteFrame()}, 'Delete frame'),
             skin('previous', 'Onion-skin previous'), skin('next', 'Onion-skin next')),
           e(Track, {frames, activeFrame, sketch}));
};
