// The sketching page's user interface.

import {TOOLS} from './brushes.js';
import {exportSize} from './export-jpeg.js';
import {GUIDE_KINDS} from './guides.js';
import {Sketch} from './sketch.js';
import {TimelinePanel} from './timeline.js';

const e = React.createElement;

const SWATCHES = ['#212121', '#757575', '#ffffff', '#c62828', '#ef8e19', '#f4d03f', '#2e7d32', '#1565c0', '#6a3fa0'];

// Clicking a control shouldn't leave the keyboard focused on it, so that the
// space bar and shortcuts go on working for the sketch.
const keepFocus = ev => ev.preventDefault();
const dropFocus = ev => ev.currentTarget.blur();

const Button = ({label, pressed, children, ...props}) =>
  e('button', {type: 'button', 'aria-label': label, title: label, 'aria-pressed': pressed,
               onMouseDown: keepFocus, ...props}, children);

// Slider picks a number.  With log set, equal movements multiply it equally.
// onDone is called when a series of changes ends.
const Slider = ({label, text, value, min, max, log, onChange, onDone}) => {
  const to = log ? Math.log : n => n;
  const from = log ? Math.exp : n => n;
  return e('label', {className: 'slider'},
           e('span', {}, label, e('output', {}, text)),
           e('input', {type: 'range', min: to(min), max: to(max), step: 'any', value: to(value),
                       'aria-valuetext': text,
                       onChange: ev => onChange(from(Number(ev.target.value))),
                       onKeyUp: onDone, onBlur: onDone, onPointerUp: dropFocus}));
};

const percent = n => (n < 0.1 ? (n * 100).toFixed(1) : Math.round(n * 100)) + '%';

// The shapes that can be drawn, by kind, with a sign and a key for each.
const SHAPES = {
  rectangle: {name: 'Rectangle', sign: '▭', key: 'r'},
  ellipse: {name: 'Ellipse', sign: '◯', key: 'o'},
  bezier: {name: 'Curve', sign: '∿', key: 'c'},
};

const ToolPanel = ({state, sketch}) => {
  const tool = TOOLS[state.tool];
  return e('section', {className: 'panel tools', 'aria-label': 'Tools'},
           Object.entries(TOOLS).map(([id, {name, key}]) =>
             e(Button, {key: id, label: `${name} (${key.toUpperCase()})`, pressed: state.tool === id,
                        disabled: Boolean(state.shape) && id === 'fill', onClick: () => sketch.setTool(id)}, name)),
           e('div', {className: 'pair shapes', role: 'group', 'aria-label': 'Shapes'},
             Object.entries(SHAPES).map(([kind, {name, sign, key}]) =>
               e(Button, {key: kind, label: `${name} (${key.toUpperCase()})`,
                          pressed: Boolean(state.shape) && state.shape.kind === kind,
                          onClick: () => sketch.startShape(kind)}, sign))),
           state.size === undefined ? null :
             e(Slider, {label: 'Size', text: String(Math.round(state.size)), value: state.size,
                      min: tool.minSize, max: tool.maxSize, log: true, onChange: size => sketch.setSize(size)}),
           state.opacity === undefined ? null : e(React.Fragment, {},
             e(Slider, {label: 'Opacity', text: percent(state.opacity), value: state.opacity, min: 0.05, max: 1,
                        onChange: opacity => sketch.setOpacity(opacity)}),
             e('div', {className: 'swatches', role: 'group', 'aria-label': 'Color'},
               SWATCHES.map(color =>
                 e(Button, {key: color, label: color, pressed: state.color === color, style: {background: color},
                            onClick: () => sketch.setColor(color)}))),
             e('input', {type: 'color', 'aria-label': 'Other color', title: 'Other color', value: state.color,
                         onChange: ev => sketch.setColor(ev.target.value)})),
           e('div', {className: 'pair'},
             e(Button, {label: 'Undo (Ctrl+Z)', disabled: !state.canUndo, onClick: () => sketch.undo()}, 'Undo'),
             e(Button, {label: 'Redo (Ctrl+Shift+Z)', disabled: !state.canRedo, onClick: () => sketch.redo()}, 'Redo')));
};

const ShapePanel = ({state, sketch}) => {
  const {kind, closed, equal, pressure} = state.shape;
  return e('section', {className: 'panel bottom', 'aria-label': 'Shape'},
           e('div', {className: 'pair'},
             kind === 'bezier' ? e(React.Fragment, {},
               e(Button, {label: 'Join the ends of the curve', pressed: closed,
                          onClick: () => sketch.toggleClosed()}, 'Closed'),
               e(Button, {label: 'Remove the selected point (Delete)', disabled: !state.canRemovePoint,
                          onClick: () => sketch.removePoint()}, 'Remove point')) :
               e(Button, {label: 'Keep the sides equal', pressed: equal, onClick: () => sketch.toggleEqual()},
                 kind === 'ellipse' ? 'Circle' : 'Square')),
           e(Slider, {label: 'Pen pressure', text: percent(pressure), value: pressure, min: 0.05, max: 1,
                      onChange: n => sketch.setShapePressure(n)}),
           e('div', {className: 'pair'},
             e(Button, {label: 'Cancel (Esc)', onClick: () => sketch.cancelShape()}, '✕ Cancel'),
             e(Button, {label: 'Draw the shape (Enter)', onClick: () => sketch.applyShape()}, '✓ Apply')));
};

const ImagePanel = ({state, sketch}) => {
  const {image} = state;
  return e('section', {className: 'panel bottom', 'aria-label': 'Reference images'},
           e('p', {}, image ? 'Drag the image to move it, or a corner to scale it.' :
             state.images > 0 ? 'Tap an image to select it.' : 'There are no reference images.'),
           image ? e(Slider, {label: 'Image opacity', text: percent(image.opacity), value: image.opacity, min: 0.1, max: 1,
                              onChange: opacity => sketch.setImageOpacity(opacity),
                              onDone: () => sketch.finishImageOpacity()}) : null,
           e('div', {className: 'pair'},
             e(Button, {label: 'Add reference images', onClick: () => sketch.pickImages()}, 'Add'),
             e(Button, {label: 'Remove the selected image (Delete)', disabled: !image,
                        onClick: () => sketch.removeImage()}, 'Remove'),
             e(Button, {label: 'Go back to drawing (Esc)', onClick: () => sketch.adjustImages(false)}, 'Done')));
};

const LayerRow = ({layer, active, sketch}) => {
  const [name, setName] = React.useState(null);  // The new name, while editing.
  const finish = () => {
    if (name !== null && name.trim() && name.trim() !== layer.name) {
      sketch.updateLayer(layer.id, {name: name.trim()});
    }
    setName(null);
  };
  return e('li', {className: active ? 'active' : ''},
           e('input', {type: 'checkbox', checked: layer.visible, 'aria-label': `Show ${layer.name}`, title: 'Show',
                       onChange: ev => sketch.updateLayer(layer.id, {visible: ev.target.checked}),
                       onPointerUp: dropFocus}),
           name === null ?
             e(Button, {label: `${layer.name} (double-click to rename)`, pressed: active,
                        onClick: () => active || sketch.selectLayer(layer.id),
                        onDoubleClick: () => setName(layer.name)},
               layer.name, layer.animated ? e('span', {className: 'animated', title: 'Animated'}, '▶') : null) :
             e('input', {type: 'text', value: name, autoFocus: true, 'aria-label': 'Layer name', maxLength: 100,
                         onFocus: ev => ev.target.select(),
                         onChange: ev => setName(ev.target.value),
                         onBlur: finish,
                         onKeyDown: ev => {
                           if (ev.key === 'Enter') {
                             finish();
                           } else if (ev.key === 'Escape') {
                             setName(null);
                           }
                         }}));
};

const LayerPanel = ({state, sketch}) => {
  const index = state.layers.findIndex(layer => layer.id === state.activeLayer);
  const active = state.layers[index];
  const {mask, editingMask} = state;
  return e('section', {className: 'panel layers', 'aria-label': 'Layers'},
           e('ul', {},
             e('li', {className: 'mask'},
               e('input', {type: 'checkbox', checked: mask.visible, 'aria-label': 'Use the mask', title: 'Use the mask',
                           onChange: ev => sketch.updateMask({visible: ev.target.checked}), onPointerUp: dropFocus}),
               e(Button, {label: 'Draw on the mask, to protect parts of the layers (M)', pressed: editingMask,
                          onClick: () => sketch.editMask(!editingMask)}, 'Mask')),
             state.layers.slice().reverse().map(layer =>
             e(LayerRow, {key: layer.id, layer, active: layer === active && !editingMask, sketch}))),
           editingMask ? e(MaskOptions, {mask, sketch}) : e(LayerOptions, {state, active, index, sketch}));
};

const MaskOptions = ({mask, sketch}) =>
  e(React.Fragment, {},
    e('p', {className: 'status'}, 'Draw to protect, erase to uncover. Only untinted parts of the layers can change.'),
    e('div', {className: 'pair'},
      e(Button, {label: 'Protect the rest instead', pressed: mask.inverted,
                 onClick: () => sketch.updateMask({inverted: !mask.inverted})}, 'Invert'),
      e(Button, {label: 'Clear the mask', disabled: mask.empty, onClick: () => sketch.clearMask()}, 'Clear')));

const LayerOptions = ({state, active, index, sketch}) => {
  return e(React.Fragment, {},
           e(Slider, {label: 'Layer opacity', text: percent(active.opacity), value: active.opacity, min: 0, max: 1,
                      onChange: opacity => sketch.updateLayer(active.id, {opacity}, true),
                      onDone: () => sketch.finishUpdate()}),
           e('div', {className: 'pair'},
             e(Button, {label: 'Add a layer', onClick: () => sketch.addLayer()}, 'Add'),
             e(Button, {label: 'Delete the layer', disabled: state.layers.length === 1,
                        onClick: () => sketch.deleteLayer()}, 'Delete')),
           e('div', {className: 'pair'},
             e(Button, {label: 'Move the layer up', disabled: index === state.layers.length - 1,
                        onClick: () => sketch.moveLayer(1)}, 'Up'),
             e(Button, {label: 'Move the layer down', disabled: index === 0,
                        onClick: () => sketch.moveLayer(-1)}, 'Down')),
           e(Button, {label: active.animated ? 'Keep only the current frame’s drawing' :
                        'Give the layer a drawing for each frame', pressed: active.animated,
                      onClick: () => sketch.toggleAnimated()}, 'Animated'));
};

const AUTOSAVE_TEXT = {off: 'Autosave off', pending: 'Autosaving…', saved: 'Autosaved', failed: 'Autosave failed'};

const FileOptions = ({state, sketch, close}) => {
  // These all lead to something else, so the menu gets out of the way.
  const then = fn => () => {
    close();
    fn();
  };
  return e('section', {'aria-label': 'File'},
           e('p', {className: 'status'},
             (state.fileName ? state.fileName + (state.unsaved ? ' (edited)' : '') + ' · ' : '') + AUTOSAVE_TEXT[state.autosave]),
           !state.updateReady ? null :
             e(Button, {label: 'Reload to use the new version', onClick: then(() => sketch.update())}, 'Update Websketch'),
           e('div', {className: 'pair'},
             e(Button, {label: 'New sketch', onClick: then(() => sketch.newSketch())}, 'New'),
             e(Button, {label: 'Open a sketch (Ctrl+O)', onClick: then(() => sketch.open())}, 'Open')),
           e('div', {className: 'pair'},
             e(Button, {label: 'Save (Ctrl+S)', onClick: then(() => sketch.save())}, 'Save'),
             e(Button, {label: 'Save as a new file (Ctrl+Shift+S)', onClick: then(() => sketch.save(true))}, 'Save as')),
           e(Button, {label: 'Export part of the sketch as a JPEG', onClick: then(() => sketch.startExport())},
             'Export JPEG'));
};

const ZoomOptions = ({state, sketch}) =>
  e('section', {'aria-label': 'Zoom'},
    e('h2', {}, 'Zoom'),
    e('div', {className: 'pair'},
      e(Button, {label: 'Zoom out (−)', onClick: () => sketch.zoomOut()}, '−'),
      e(Button, {label: 'Zoom to 100% (0)', onClick: () => sketch.zoomTo(1)}, percent(state.scale)),
      e(Button, {label: 'Zoom in (+)', onClick: () => sketch.zoomIn()}, '+')));

const GuideOptions = ({state, sketch}) => {
  return e('section', {'aria-label': 'Guide'},
           e('h2', {}, 'Guide'),
           e('select', {'aria-label': 'Guide', title: 'Guide', value: state.guide || '',
                        onChange: ev => {
                          sketch.setGuide(ev.target.value || null);
                          ev.target.blur();
                        }},
             e('option', {value: ''}, 'No guide'),
             Object.entries(GUIDE_KINDS).map(([id, {name}]) => e('option', {key: id, value: id}, name))),
           !state.guide ? null : e('div', {className: 'pair'},
             e(Button, {label: 'Keep strokes on the guide (S)', pressed: state.snap,
                        onClick: () => sketch.toggleSnap()}, 'Snap'),
             e(Button, {label: 'Move the guide by dragging its points (G)', pressed: state.adjustGuide,
                        onClick: () => sketch.toggleAdjustGuide()}, 'Adjust'),
             e(Button, {label: 'Bring the guide back into view', onClick: () => sketch.centerGuide()}, 'Center')),
           state.guide !== 'bezier' ? null : e('div', {className: 'pair'},
             e(Button, {label: 'Remove the selected point (Delete)', disabled: !state.canRemovePoint,
                        onClick: () => sketch.removePoint()}, 'Remove point'),
             e(Button, {label: 'Go back to a simple curve', onClick: () => sketch.startPathOver()}, 'Start over')));
};

const ImageOptions = ({state, sketch, close}) =>
  e('section', {'aria-label': 'Reference images'},
    e('h2', {}, 'Reference images'),
    e('div', {className: 'pair'},
      e(Button, {label: 'Add images to draw from', disabled: Boolean(state.shape), onClick: () => {
        close();
        sketch.pickImages();
      }}, 'Add'),
      e(Button, {label: 'Move, scale or remove images (I)', pressed: state.adjustingImages,
                 disabled: Boolean(state.shape) || state.images === 0, onClick: () => {
                   close();
                   sketch.adjustImages(!state.adjustingImages);
                 }}, 'Adjust')));

// Menu holds everything that isn't needed all the time.
const Menu = ({open, setOpen, ...props}) => {
  const close = () => setOpen(false);
  return e(React.Fragment, {},
           // Pressing the canvas closes the menu, without leaving a mark.
           open ? e('div', {className: 'menu-backdrop', onPointerDown: close}) : null,
           e('div', {className: 'panel menu-button'},
             e(Button, {label: 'Menu', 'aria-expanded': open, 'aria-controls': 'menu', onClick: () => setOpen(!open)},
               props.state.updateReady ? '☰ Menu •' : '☰ Menu')),
           open ? e('div', {id: 'menu', className: 'panel menu'},
                    e(FileOptions, {...props, close}), e(ImageOptions, {...props, close}),
                    e(GuideOptions, props), e(ZoomOptions, props)) : null);
};

const ExportPanel = ({state, sketch}) => {
  const [scale, setScale] = React.useState(1);
  const [quality, setQuality] = React.useState(0.92);
  const {rect} = state.exporting;
  const size = rect && exportSize(rect, scale);
  return e('section', {className: 'panel bottom', 'aria-label': 'Export'},
           e('p', {}, !rect ? 'Drag across the area to export.' :
             size.error || `${size.width} × ${size.height} pixels`),
           e('label', {}, 'Scale ',
             e('select', {value: scale, onChange: ev => setScale(Number(ev.target.value))},
               [0.25, 0.5, 1, 2, 4].map(n => e('option', {key: n, value: n}, percent(n))))),
           e(Slider, {label: 'Quality', text: percent(quality), value: quality, min: 0.3, max: 1, onChange: setQuality}),
           e('div', {className: 'pair'},
             e(Button, {label: 'Cancel (Esc)', onClick: () => sketch.cancelExport()}, 'Cancel'),
             e(Button, {label: 'Export JPEG', disabled: !rect || Boolean(size.error),
                        onClick: () => sketch.export(scale, quality)}, 'Export JPEG')));
};

// shortcut runs the action for a key press, and returns whether there was one.
function shortcut(ev, sketch) {
  const key = ev.key.toLowerCase();
  if (ev.ctrlKey || ev.metaKey) {
    switch (key) {
    case 'z': ev.shiftKey ? sketch.redo() : sketch.undo(); return true;
    case 'y': sketch.redo(); return true;
    case 's': sketch.save(ev.shiftKey); return true;
    case 'o': sketch.open(); return true;
    }
    return false;
  }
  if (ev.altKey) {
    return false;
  }
  const tool = Object.keys(TOOLS).find(id => TOOLS[id].key === key);
  if (tool) {
    sketch.setTool(tool);
    return true;
  }
  const shape = Object.keys(SHAPES).find(kind => SHAPES[kind].key === key);
  if (shape) {
    sketch.startShape(shape);
    return true;
  }
  const {size} = sketch.toolSettings[sketch.tool];
  switch (key) {
  case '[': sketch.setSize(size / 1.2); return true;
  case ']': sketch.setSize(size * 1.2); return true;
  case '+': case '=': sketch.zoomIn(); return true;
  case '-': sketch.zoomOut(); return true;
  case '0': sketch.zoomTo(1); return true;
  case 's': sketch.toggleSnap(); return true;
  case 'g': sketch.toggleAdjustGuide(); return true;
  case 'delete': case 'backspace':
    if (sketch.adjustingImages) {
      sketch.removeImage();
    } else {
      sketch.removePoint();
    }
    return true;
  case 'i': sketch.adjustImages(!sketch.adjustingImages); return true;
  case ',': sketch.stepFrame(-1); return true;
  case '.': sketch.stepFrame(1); return true;
  case 'm': sketch.editMask(!sketch.engine.editingMask); return true;
  case 'enter':
    if (sketch.shape && ev.target === document.body) {
      sketch.applyShape();
      return true;
    }
    return false;
  case 'escape':
    if (sketch.shape) {
      sketch.cancelShape();
      return true;
    }
    if (sketch.exporting) {
      sketch.cancelExport();
      return true;
    }
    if (sketch.adjustingImages) {
      sketch.adjustImages(false);
      return true;
    }
  }
  return false;
}

const App = () => {
  const elements = React.useRef({}).current;  // See Sketch.start.
  const [refs] = React.useState(() => Object.fromEntries(
      ['canvas', 'cursor', 'selection', 'imageLayer', 'imageFrame', 'guideLayer', 'shapeLayer'].map(name =>
        [name, element => { elements[name] = element; }])));
  const [sketch, setSketch] = React.useState(null);
  const [state, setState] = React.useState(null);
  const [error, setError] = React.useState('');
  const [menuOpen, setMenuOpen] = React.useState(false);

  React.useEffect(() => {
    let running = null;
    let unmounted = false;
    Sketch.start({...elements}, setState).then(started => {
      if (unmounted) {
        started.stop();
        return;
      }
      running = started;
      setSketch(started);
    }, err => setError(err.message));
    return () => {
      unmounted = true;
      if (running) {
        running.stop();
      }
    };
  }, []);

  React.useEffect(() => {
    if (!sketch) {
      return undefined;
    }
    const onKeyDown = ev => {
      const typing = ev.target.matches && ev.target.matches('input[type=text], select');
      if (menuOpen && ev.key === 'Escape') {
        setMenuOpen(false);
      } else if (!typing && shortcut(ev, sketch)) {
        ev.preventDefault();
      }
    };
    // Pictures can also be pasted, or dropped on the page.
    const addFrom = data => {
      const files = Array.from(data.files).filter(({type}) => type.startsWith('image/'));
      if (files.length > 0) {
        sketch.addImages(files);
      }
      return files.length > 0;
    };
    const onPaste = ev => {
      if (addFrom(ev.clipboardData)) {
        ev.preventDefault();
      }
    };
    // Otherwise the browser leaves the page to show the file.
    const onDragOver = ev => ev.preventDefault();
    const onDrop = ev => {
      ev.preventDefault();
      if (!addFrom(ev.dataTransfer) && ev.dataTransfer.files.length > 0) {
        sketch.say('Only pictures can be dropped here. Use Open for sketches.');
      }
    };
    const listeners = {keydown: onKeyDown, paste: onPaste, dragover: onDragOver, drop: onDrop};
    Object.entries(listeners).forEach(([type, fn]) => window.addEventListener(type, fn));
    return () => Object.entries(listeners).forEach(([type, fn]) => window.removeEventListener(type, fn));
  }, [sketch, menuOpen]);

  const fatal = error || (state && state.fatal);
  const ready = sketch && state && !fatal;
  const props = {state, sketch};
  const animating = ready && !state.editingMask && state.layers.find(({id}) => id === state.activeLayer).animated;
  return e(React.Fragment, {},
           e('div', {ref: refs.imageLayer, className: 'image-layer', 'aria-hidden': true}),
           e('canvas', {ref: refs.canvas, className: 'sketch-canvas'}),
           e('svg', {ref: refs.guideLayer, className: 'guide-layer', 'aria-hidden': true}),
           e('svg', {ref: refs.shapeLayer, className: 'guide-layer shape', 'aria-hidden': true}),
           e('div', {ref: refs.imageFrame, className: 'image-frame', hidden: true}),
           e('div', {ref: refs.selection, className: 'selection', hidden: true}),
           e('div', {ref: refs.cursor, className: 'brush-cursor', hidden: true}),
           ready ? e('div', {inert: state.busy ? '' : undefined, className: animating ? 'animating' : ''},
                     e(ToolPanel, props), e(LayerPanel, props),
                     animating ? e(TimelinePanel, {...props, Button}) : null,
                     state.shape ? e(ShapePanel, props) : null,
                     state.adjustingImages ? e(ImagePanel, props) : null,
                     state.exporting ? e(ExportPanel, props) : e(Menu, {open: menuOpen, setOpen: setMenuOpen, ...props})) :
             null,
           e('div', {className: 'messages', role: 'status'},
             state && state.busy ? e('p', {className: 'busy'}, state.busy) : null,
             ready && state.message ? e('p', {}, state.message, ' ',
               e(Button, {label: 'Dismiss', onClick: () => sketch.say('')}, 'OK')) : null),
           fatal ? e('div', {className: 'notice'},
                     e('p', {role: 'alert'}, 'Websketch can’t run here. ' + fatal),
                     e('a', {href: 'device-check'}, 'Check this device')) : null);
};

ReactDOM.createRoot(document.getElementById('root')).render(e(App));
