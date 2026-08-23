import { useEffect, useState } from 'react';
import { performanceProfiler } from './performanceProfiler';

function formatMs(value) {
  return `${value.toFixed(1)}ms`;
}

function formatCount(value) {
  return Number(value ?? 0).toLocaleString();
}

function getCounter(snapshot, name) {
  return snapshot.counters.find(counter => counter.name === name)?.count ?? 0;
}

function buildReport(snapshot) {
  const { frame, gauges, spans, counters, longFrames } = snapshot;
  const lines = [
    'Knowledge Graph Performance Report',
    'Window: 250ms',
    '',
    'Frame',
    `- cadence: ${formatMs(frame.avgIntervalMs)} avg, ${formatMs(frame.maxIntervalMs)} max`,
    `- fps: ${frame.fps.toFixed(0)}`,
    `- delayed frames: ${frame.delayed16} over 16.7ms, ${frame.delayed33} over 33.3ms`,
    `- JS work: ${formatMs(frame.avgWorkMs)} avg, ${formatMs(frame.maxWorkMs)} max`,
    '',
    'Scene / SVG',
    `- nodes: ${formatCount(gauges.nodesTotal)} total, ${formatCount(gauges.nodesVisible)} visible, ${formatCount(gauges.svgNodes)} SVG`,
    `- edges: ${formatCount(gauges.edgesTotal)} total, ${formatCount(gauges.edgesVisible)} visible, ${formatCount(gauges.svgEdges)} SVG`,
    `- SVG chevrons: ${formatCount(gauges.svgChevrons)}`,
    `- SVG labels: ${formatCount(gauges.svgLabels)}`,
    `- SVG arrows: ${formatCount(gauges.svgArrows)}`,
    `- foreignObject: ${formatCount(gauges.foreignObjects)}`,
    `- animated edge lines: ${formatCount(gauges.animatedEdgeLines)}`,
    `- low-detail single-endpoint edges: ${formatCount(gauges.lowLodEdges)}`,
    `- hidden edge updates skipped: ${formatCount(getCounter(snapshot, 'edgeGeometry.hiddenSkipped'))}`,
    `- card geometry calls: ${formatCount(gauges.edgeGeometryCardToCard)} card-to-card, ${formatCount(gauges.edgeGeometryOneCard)} one-card, ${formatCount(gauges.edgeGeometrySimple)} simple`,
    `- force worker: ${formatCount(getCounter(snapshot, 'force.messages'))} messages, ${formatCount(getCounter(snapshot, 'force.nodeRecords'))} node records, ${formatCount(gauges.forceLastMessageNodes)} nodes in last message`,
    '',
    'Spans',
    ...(spans.length > 0
      ? spans.map(span => `- ${span.name}: ${formatMs(span.totalMs)} total, ${formatMs(span.avgMs)} avg, ${formatMs(span.maxMs)} max, ${span.calls} calls`)
      : ['- none']),
  ];

  if (counters.length > 0) {
    lines.push('', 'Counters', ...counters.map(counter => `- ${counter.name}: ${formatCount(counter.count)}`));
  }
  if (longFrames.length > 0) {
    const delayedFrame = longFrames[0];
    lines.push(
      '',
      'Most recent delayed frame',
      `- gap: ${formatMs(delayedFrame.intervalMs)}, JS work: ${formatMs(delayedFrame.workMs)}`,
      `- edge style: ${delayedFrame.edgeStyle ?? 'unknown'}, animation: ${delayedFrame.edgeAnimate ? 'on' : 'off'}`,
      `- visible edges: ${formatCount(delayedFrame.edgesVisible)}, SVG chevrons: ${formatCount(delayedFrame.svgChevrons)}, SVG labels: ${formatCount(delayedFrame.svgLabels)}`,
    );
  }

  return lines.join('\n');
}

async function copyReport(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textArea = document.createElement('textarea');
  textArea.value = text;
  textArea.style.position = 'fixed';
  textArea.style.opacity = '0';
  document.body.appendChild(textArea);
  textArea.select();
  const copied = document.execCommand('copy');
  document.body.removeChild(textArea);
  if (!copied) throw new Error('Clipboard copy is unavailable');
}

export default function PerformanceHUD() {
  const [snapshot, setSnapshot] = useState(() => performanceProfiler.getSnapshot());
  const [copyStatus, setCopyStatus] = useState('Copy report');

  useEffect(() => performanceProfiler.subscribe(() => {
    setSnapshot(performanceProfiler.getSnapshot());
  }), []);

  if (!snapshot.enabled) return null;

  const handleCopy = async (event) => {
    event.stopPropagation();
    try {
      await copyReport(buildReport(snapshot));
      setCopyStatus('Copied');
    } catch (_) {
      setCopyStatus('Copy failed');
    }
  };

  return (
    <aside style={{
      position: 'absolute', top: 12, right: 12, width: 300,
      padding: '10px 12px', border: '1px solid #7b8cff55', borderRadius: 7,
      background: '#07070fe8', boxShadow: '0 0 20px #00000055',
      color: '#c8ccff', fontFamily: 'monospace', fontSize: 10,
      lineHeight: 1.45, pointerEvents: 'none', userSelect: 'none', zIndex: 10,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        <div style={{ color: '#9ba7ff', fontSize: 11, fontWeight: 700, letterSpacing: '0.08em' }}>
          PROFILING · 250ms WINDOW
        </div>
        <button
          type="button"
          onClick={handleCopy}
          style={{
            pointerEvents: 'auto', border: '1px solid #7b8cff77', borderRadius: 4,
            background: '#15152de8', color: '#c8ccff', cursor: 'pointer',
            fontFamily: 'monospace', fontSize: 10, lineHeight: 1, padding: '5px 7px',
          }}
        >
          {copyStatus}
        </button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: '1px 12px', color: '#a8acce' }}>
        <span>Frame cadence</span><strong>{formatMs(snapshot.frame.avgIntervalMs)}</strong>
        <span>Frame max gap</span><strong>{formatMs(snapshot.frame.maxIntervalMs)}</strong>
        <span>FPS</span><strong>{snapshot.frame.fps.toFixed(0)}</strong>
        <span>Delayed frames</span><strong>{snapshot.frame.delayed16} / {snapshot.frame.delayed33}</strong>
        <span>JS work avg / max</span><strong>{formatMs(snapshot.frame.avgWorkMs)} / {formatMs(snapshot.frame.maxWorkMs)}</strong>
      </div>
      <div style={{ borderTop: '1px solid #ffffff18', margin: '8px 0 6px' }} />
      <div style={{ color: '#777ca8', marginBottom: 2 }}>SCENE / SVG</div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: '1px 12px', color: '#a8acce' }}>
        <span>Nodes total / visible</span><strong>{formatCount(snapshot.gauges.nodesTotal)} / {formatCount(snapshot.gauges.nodesVisible)}</strong>
        <span>Edges total / visible</span><strong>{formatCount(snapshot.gauges.edgesTotal)} / {formatCount(snapshot.gauges.edgesVisible)}</strong>
        <span>SVG nodes / edges</span><strong>{formatCount(snapshot.gauges.svgNodes)} / {formatCount(snapshot.gauges.svgEdges)}</strong>
        <span>Chevron / labels</span><strong>{formatCount(snapshot.gauges.svgChevrons)} / {formatCount(snapshot.gauges.svgLabels)}</strong>
        <span>Arrows / foreignObject</span><strong>{formatCount(snapshot.gauges.svgArrows)} / {formatCount(snapshot.gauges.foreignObjects)}</strong>
        <span>Animated edge lines</span><strong>{formatCount(snapshot.gauges.animatedEdgeLines)}</strong>
        <span>Low-detail single-endpoint edges</span><strong>{formatCount(snapshot.gauges.lowLodEdges)}</strong>
        <span>Card geometry calls C/C · C/pt · pt/pt</span><strong>{formatCount(snapshot.gauges.edgeGeometryCardToCard)} · {formatCount(snapshot.gauges.edgeGeometryOneCard)} · {formatCount(snapshot.gauges.edgeGeometrySimple)}</strong>
        <span>Force messages / node records</span><strong>{formatCount(getCounter(snapshot, 'force.messages'))} / {formatCount(getCounter(snapshot, 'force.nodeRecords'))}</strong>
      </div>
      <div style={{ borderTop: '1px solid #ffffff18', margin: '8px 0 6px' }} />
      <div style={{ color: '#777ca8', marginBottom: 2 }}>SPANS</div>
      {snapshot.spans.length === 0 ? (
        <div style={{ color: '#646880' }}>Waiting for instrumented work</div>
      ) : snapshot.spans.slice(0, 6).map(span => (
        <div key={span.name} style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8 }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{span.name}</span>
          <span>{formatMs(span.totalMs)} total</span>
        </div>
      ))}
      {snapshot.counters.length > 0 && <>
        <div style={{ borderTop: '1px solid #ffffff18', margin: '8px 0 6px' }} />
        <div style={{ color: '#777ca8', marginBottom: 2 }}>COUNTERS</div>
        {snapshot.counters.slice(0, 5).map(counter => (
          <div key={counter.name} style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8 }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{counter.name}</span>
            <span>{counter.count}</span>
          </div>
        ))}
      </>}
      {snapshot.longFrames.length > 0 && <>
        <div style={{ borderTop: '1px solid #ffffff18', margin: '8px 0 6px' }} />
        <div style={{ color: '#777ca8', marginBottom: 2 }}>RECENT DELAYED FRAME</div>
        {(() => {
          const frame = snapshot.longFrames[0];
          return <div style={{ color: '#a8acce' }}>
            <div>gap {formatMs(frame.intervalMs)} · JS work {formatMs(frame.workMs)} · style {frame.edgeStyle ?? 'unknown'} · animation {frame.edgeAnimate ? 'on' : 'off'}</div>
            <div>visible edges {formatCount(frame.edgesVisible)} · SVG chevrons {formatCount(frame.svgChevrons)} · labels {formatCount(frame.svgLabels)}</div>
          </div>;
        })()}
      </>}
    </aside>
  );
}
