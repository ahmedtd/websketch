// The device check page: reports whether this browser, GPU and pen can run
// Websketch well.

import {checkGPU} from './gpu-check.js';
import {PointerStats, samplesOf} from './pointer-stats.js';

const e = React.createElement;

const LABELS = {ok: 'OK', warn: 'Limited', fail: 'Problem', wait: 'Waiting'};

const Row = ({status, children}) =>
  e('li', {className: status}, e('b', {}, LABELS[status]), e('span', {}, children));

const GPUSection = ({gpu}) => {
  if (!gpu) {
    return e('ul', {}, e(Row, {status: 'wait'}, 'Testing the GPU…'));
  }
  if (gpu.error) {
    return e('ul', {}, e(Row, {status: 'fail'}, gpu.error));
  }
  return e('ul', {},
           e(Row, {status: 'ok'}, 'Painting operations gave the right pixels.'),
           e(Row, {status: gpu.software ? 'warn' : 'ok'},
             (gpu.software ? 'Software rendering, which will be slow: ' : 'GPU: ') + (gpu.adapter || 'not named by the browser')),
           e(Row, {status: gpu.readbackMs < 20 ? 'ok' : 'warn'},
             `Reading one tile back takes ${gpu.readbackMs} ms.`));
};

function checkBrowser() {
  return {
    userAgent: navigator.userAgent,
    devicePixelRatio: devicePixelRatio,
    screen: `${screen.width}x${screen.height}`,
    maxTouchPoints: navigator.maxTouchPoints,
    coalescedEvents: 'getCoalescedEvents' in PointerEvent.prototype,
    predictedEvents: 'getPredictedEvents' in PointerEvent.prototype,
    savePicker: 'showSaveFilePicker' in window,
    localFiles: Boolean(navigator.storage && navigator.storage.getDirectory),
    compression: 'CompressionStream' in window,
  };
}

const BrowserSection = ({browser}) => e('ul', {},
  e(Row, {status: browser.coalescedEvents ? 'ok' : 'warn'},
    browser.coalescedEvents ? 'Fast pen movements arrive in full detail.' :
                              'Fast pen movements may lose detail between frames.'),
  e(Row, {status: browser.savePicker ? 'ok' : 'warn'},
    browser.savePicker ? 'Sketches can be saved back to the same file.' :
                         'Each save will be a new download.'),
  e(Row, {status: browser.localFiles ? 'ok' : 'fail'},
    browser.localFiles ? 'Local autosave is available.' : 'Local autosave is not available.'),
  e(Row, {status: browser.compression ? 'ok' : 'fail'},
    browser.compression ? 'File compression is available.' : 'File compression is not available.'));

const PenSection = ({pen}) => {
  if (!pen) {
    return e('ul', {}, e(Row, {status: 'wait'}, 'No pen seen yet.'));
  }
  const varies = pen.pressureLevels > 2;
  return e('ul', {},
           e(Row, {status: varies ? 'ok' : 'warn'},
             varies ? `Pressure from ${pen.minPressure} to ${pen.maxPressure}, with ${pen.pressureLevels} different values.` :
                      'Pressure hasn’t varied yet. Press harder and softer.'),
           e(Row, {status: pen.maxTiltDegrees > 0 ? 'ok' : 'warn'},
             pen.maxTiltDegrees > 0 ? `Tilt works, up to ${pen.maxTiltDegrees}° seen.` :
                                      'No tilt seen yet. Lean the pen over. If this stays, the airbrush will be round.'),
           e(Row, {status: pen.samplesPerSecond >= 100 ? 'ok' : 'warn'},
             `${pen.samplesPerSecond} positions per second, in ${pen.eventsPerSecond} events.`));
};

function describe(ev) {
  const parts = [ev.pointerType, `pressure ${ev.pressure.toFixed(3)}`, `tilt ${ev.tiltX}°, ${ev.tiltY}°`];
  if (ev.altitudeAngle !== undefined) {
    const degrees = r => Math.round(r * 180 / Math.PI) + '°';
    parts.push(`altitude ${degrees(ev.altitudeAngle)}`, `azimuth ${degrees(ev.azimuthAngle)}`);
  }
  parts.push(`buttons ${ev.buttons}`);
  return parts.join(' · ');
}

// Pad is a scribbling area.  It calls onStats with a fresh summary at most once
// per frame while drawing.
const Pad = ({onStats}) => {
  const canvasRef = React.useRef(null);
  const liveRef = React.useRef(null);

  React.useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas.getContext('2d');
    const stats = new PointerStats();
    const last = new Map();
    let frame = 0;

    // Resizing a canvas erases it, so put the drawing back afterwards.
    const observer = new ResizeObserver(() => {
      const width = Math.round(canvas.clientWidth * devicePixelRatio);
      const height = Math.round(canvas.clientHeight * devicePixelRatio);
      if (canvas.width !== width || canvas.height !== height) {
        const old = canvas.width > 0 && canvas.height > 0 ? new OffscreenCanvas(canvas.width, canvas.height) : null;
        if (old) {
          old.getContext('2d').drawImage(canvas, 0, 0);
        }
        canvas.width = width;
        canvas.height = height;
        if (old) {
          context.drawImage(old, 0, 0);
        }
      }
    });
    observer.observe(canvas);

    const report = ev => {
      stats.add(ev);
      const text = describe(ev);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        liveRef.current.textContent = text;
        onStats(stats.summary());
      });
    };

    const position = ev => {
      const rect = canvas.getBoundingClientRect();
      return {x: (ev.clientX - rect.left) * canvas.width / rect.width,
              y: (ev.clientY - rect.top) * canvas.height / rect.height};
    };

    const down = ev => {
      ev.preventDefault();
      canvas.setPointerCapture(ev.pointerId);
      last.set(ev.pointerId, position(ev));
      report(ev);
    };
    const move = ev => {
      if (!last.has(ev.pointerId)) {
        return;
      }
      ev.preventDefault();
      context.lineCap = 'round';
      context.strokeStyle = '#222';
      for (const sample of samplesOf(ev)) {
        const from = last.get(ev.pointerId);
        const to = position(sample);
        context.lineWidth = devicePixelRatio * (0.5 + 8 * sample.pressure);
        context.beginPath();
        context.moveTo(from.x, from.y);
        context.lineTo(to.x, to.y);
        context.stroke();
        last.set(ev.pointerId, to);
      }
      report(ev);
    };
    const up = ev => last.delete(ev.pointerId);
    const block = ev => ev.preventDefault();

    const listeners = [
      ['pointerdown', down], ['pointermove', move], ['pointerup', up], ['pointercancel', up],
      ['contextmenu', block],
      // Without this, iPadOS can treat pen strokes as handwriting or a tap to zoom.
      ['touchstart', block],
    ];
    for (const [type, fn] of listeners) {
      canvas.addEventListener(type, fn, {passive: false});
    }
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      for (const [type, fn] of listeners) {
        canvas.removeEventListener(type, fn);
      }
    };
  }, [onStats]);

  return e(React.Fragment, {},
           e('canvas', {ref: canvasRef, className: 'pad', 'aria-label': 'Scribbling area'}),
           e('p', {ref: liveRef, className: 'live'}, 'Scribble with your pen: press hard and soft, lean it over, and move fast.'));
};

const Report = ({data}) => {
  const [copied, setCopied] = React.useState('');
  const text = JSON.stringify(data, null, 2);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied('Copied.');
    } catch (err) {
      setCopied('Couldn’t copy. Select the text below instead.');
    }
  };
  return e(React.Fragment, {},
           e('button', {type: 'button', onClick: copy}, 'Copy report'),
           ' ', e('span', {role: 'status'}, copied),
           e('textarea', {className: 'report', readOnly: true, value: text, 'aria-label': 'Report'}));
};

const DeviceCheck = () => {
  const [gpu, setGPU] = React.useState(null);
  const [pointers, setPointers] = React.useState({});
  const [browser] = React.useState(checkBrowser);

  React.useEffect(() => {
    checkGPU().then(setGPU);
  }, []);

  return e('main', {className: 'check'},
           e('h1', {}, 'Device check'),
           e('h2', {}, 'Pen'),
           e(Pad, {onStats: setPointers}),
           e(PenSection, {pen: pointers.pen}),
           e('h2', {}, 'GPU'),
           e(GPUSection, {gpu}),
           e('h2', {}, 'Browser'),
           e(BrowserSection, {browser}),
           e('h2', {}, 'Report'),
           e(Report, {data: {gpu, pointers, browser}}));
};

ReactDOM.createRoot(document.getElementById('root')).render(e(DeviceCheck));
