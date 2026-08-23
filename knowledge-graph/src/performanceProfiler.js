const PUBLISH_INTERVAL_MS = 250;
const LONG_FRAME_THRESHOLD_MS = 33.3;
const MAX_LONG_FRAME_SAMPLES = 3;

let enabled = false;
let lastPublishAt = 0;
let snapshot = {
  enabled: false,
  frame: {
    avgWorkMs: 0, maxWorkMs: 0,
    avgIntervalMs: 0, maxIntervalMs: 0,
    fps: 0, delayed16: 0, delayed33: 0,
  },
  spans: [],
  counters: [],
  gauges: {},
  longFrames: [],
};
let frameStartedAt = null;
let frameTotalMs = 0;
let frameCount = 0;
let frameMaxMs = 0;
let previousFrameAt = null;
let frameIntervalTotalMs = 0;
let frameIntervalCount = 0;
let frameIntervalMaxMs = 0;
let delayed16 = 0;
let delayed33 = 0;
const spans = new Map();
const counters = new Map();
const gauges = new Map();
const longFrames = [];
let frameContext = {};
let previousFrameContext = {};
let previousFrameWorkMs = 0;
const listeners = new Set();

function publish(now) {
  if (now - lastPublishAt < PUBLISH_INTERVAL_MS) return;
  lastPublishAt = now;
  snapshot = {
    enabled,
    frame: {
      avgWorkMs: frameCount ? frameTotalMs / frameCount : 0,
      maxWorkMs: frameMaxMs,
      avgIntervalMs: frameIntervalCount ? frameIntervalTotalMs / frameIntervalCount : 0,
      maxIntervalMs: frameIntervalMaxMs,
      fps: frameIntervalTotalMs ? (frameIntervalCount * 1000) / frameIntervalTotalMs : 0,
      delayed16,
      delayed33,
    },
    spans: [...spans.entries()]
      .map(([name, stat]) => ({
        name,
        totalMs: stat.totalMs,
        avgMs: stat.calls ? stat.totalMs / stat.calls : 0,
        maxMs: stat.maxMs,
        calls: stat.calls,
      }))
      .sort((a, b) => b.avgMs - a.avgMs),
    counters: [...counters.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count),
    gauges: Object.fromEntries(gauges),
    longFrames: [...longFrames],
  };
  frameTotalMs = 0;
  frameCount = 0;
  frameMaxMs = 0;
  frameIntervalTotalMs = 0;
  frameIntervalCount = 0;
  frameIntervalMaxMs = 0;
  delayed16 = 0;
  delayed33 = 0;
  spans.clear();
  counters.clear();
  listeners.forEach(listener => listener());
}

export const performanceProfiler = {
  setEnabled(nextEnabled) {
    if (enabled === nextEnabled) return;
    enabled = nextEnabled;
    frameStartedAt = null;
    previousFrameAt = null;
    frameContext = {};
    previousFrameContext = {};
    previousFrameWorkMs = 0;
    longFrames.length = 0;
    lastPublishAt = 0;
    if (!enabled) {
      snapshot = { ...snapshot, enabled: false };
      listeners.forEach(listener => listener());
    }
  },

  beginFrame(now) {
    if (!enabled) return;
    frameStartedAt = now;
    if (previousFrameAt != null) {
      const interval = Math.max(0, now - previousFrameAt);
      frameIntervalTotalMs += interval;
      frameIntervalCount += 1;
      frameIntervalMaxMs = Math.max(frameIntervalMaxMs, interval);
      if (interval > 16.7) delayed16 += 1;
      if (interval > LONG_FRAME_THRESHOLD_MS) {
        delayed33 += 1;
        longFrames.unshift({
          intervalMs: interval,
          workMs: previousFrameWorkMs,
          ...previousFrameContext,
        });
        longFrames.splice(MAX_LONG_FRAME_SAMPLES);
      }
    }
    previousFrameAt = now;
  },

  endFrame(now) {
    if (!enabled || frameStartedAt == null) return;
    const duration = Math.max(0, now - frameStartedAt);
    frameStartedAt = null;
    frameTotalMs += duration;
    frameCount += 1;
    frameMaxMs = Math.max(frameMaxMs, duration);
    previousFrameWorkMs = duration;
    previousFrameContext = frameContext;
    publish(now);
  },

  span(name, callback) {
    if (!enabled) return callback();
    const startedAt = performance.now();
    try {
      return callback();
    } finally {
      this.record(name, performance.now() - startedAt);
    }
  },

  record(name, duration) {
    if (!enabled) return;
    const stat = spans.get(name) ?? { totalMs: 0, maxMs: 0, calls: 0 };
    stat.totalMs += duration;
    stat.maxMs = Math.max(stat.maxMs, duration);
    stat.calls += 1;
    spans.set(name, stat);
  },

  count(name, amount = 1) {
    if (!enabled) return;
    counters.set(name, (counters.get(name) ?? 0) + amount);
  },

  getWindowCounters() {
    return Object.fromEntries(counters);
  },

  gauge(name, value) {
    if (!enabled) return;
    gauges.set(name, value);
  },

  setFrameContext(context) {
    if (!enabled) return;
    frameContext = context;
  },

  start(name) {
    return enabled ? { name, startedAt: performance.now() } : null;
  },

  end(token) {
    if (!token) return;
    this.record(token.name, performance.now() - token.startedAt);
  },

  isEnabled() {
    return enabled;
  },

  getSnapshot() {
    return snapshot;
  },

  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
