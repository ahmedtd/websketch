// Measures what a pointing device reports, to learn what a pen and browser
// support.

function newStats() {
  return {
    strokes: 0,
    events: 0,
    samples: 0,
    movingMs: 0,
    maxCoalesced: 0,
    pressures: new Set(),
    minPressure: Infinity,
    maxPressure: -Infinity,
    maxTiltDegrees: 0,
    reportsAngles: false,
    buttons: 0,
    worstDelayMs: 0,
  };
}

// samplesOf returns every position in a pointermove, including those the
// browser merged into it.
export function samplesOf(ev) {
  const coalesced = ev.getCoalescedEvents ? ev.getCoalescedEvents() : [];
  return coalesced.length > 0 ? coalesced : [ev];
}

export class PointerStats {
  constructor() {
    this.byType = new Map();
    this.lastTime = new Map();
  }

  // add records a pointerdown or pointermove that is in contact.
  add(ev) {
    if (!this.byType.has(ev.pointerType)) {
      this.byType.set(ev.pointerType, newStats());
    }
    const s = this.byType.get(ev.pointerType);
    s.buttons |= ev.buttons;
    s.worstDelayMs = Math.max(s.worstDelayMs, performance.now() - ev.timeStamp);

    let samples = [ev];
    if (ev.type === 'pointerdown') {
      s.strokes++;
    } else {
      samples = samplesOf(ev);
      // Time spent holding still would make the rates look too low.
      const elapsed = ev.timeStamp - this.lastTime.get(ev.pointerId);
      if (elapsed > 0 && elapsed < 100) {
        s.movingMs += elapsed;
        s.events++;
        s.samples += samples.length;
      }
      s.maxCoalesced = Math.max(s.maxCoalesced, samples.length);
    }
    this.lastTime.set(ev.pointerId, ev.timeStamp);

    for (const p of samples) {
      s.pressures.add(p.pressure);
      s.minPressure = Math.min(s.minPressure, p.pressure);
      s.maxPressure = Math.max(s.maxPressure, p.pressure);
      s.maxTiltDegrees = Math.max(s.maxTiltDegrees, Math.abs(p.tiltX || 0), Math.abs(p.tiltY || 0));
      s.reportsAngles = s.reportsAngles || p.altitudeAngle !== undefined;
    }
  }

  // summary returns plain data, keyed by pointer type.
  summary() {
    const out = {};
    for (const [type, s] of this.byType) {
      const rate = n => s.movingMs > 0 ? Math.round(n * 1000 / s.movingMs) : 0;
      out[type] = {
        strokes: s.strokes,
        eventsPerSecond: rate(s.events),
        samplesPerSecond: rate(s.samples),
        maxCoalesced: s.maxCoalesced,
        pressureLevels: s.pressures.size,
        minPressure: Number(s.minPressure.toFixed(4)),
        maxPressure: Number(s.maxPressure.toFixed(4)),
        maxTiltDegrees: Math.round(s.maxTiltDegrees),
        reportsAngles: s.reportsAngles,
        buttons: s.buttons,
        worstDelayMs: Math.round(s.worstDelayMs),
      };
    }
    return out;
  }
}
