import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { observeAppContentSize, readAppView } from '../wecom-codex/runtime/app-view.mjs';

const code = observeAppContentSize.toString();

function fixture(notify = () => {}) {
  const frames = new Map(); let sequence = 0; let observer;
  const measurements = { width: 680, height: 854 };
  const emitted = [];
  const context = { requestAnimationFrame: callback => { const id = ++sequence; frames.set(id, callback); return id; },
    cancelAnimationFrame: id => frames.delete(id),
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; observer = this; }
      observe(target) { this.target = target; }
      disconnect() { this.disconnected = true; }
    } };
  runInNewContext(code, context);
  const content = { getBoundingClientRect: () => measurements };
  const stop = context.observeAppContentSize(content, height => { emitted.push(height); notify(height, observer); });
  const flush = () => { const callbacks = [...frames.values()]; frames.clear(); for (const callback of callbacks) callback(); };
  return { frames, measurements, emitted, observer, stop, flush };
}

test('height notifications follow intrinsic content and shrink after collapsing', () => {
  const f = fixture(); f.flush(); assert.deepEqual(f.emitted, [854]);
  f.measurements.height = 2200; f.observer.callback(); f.flush();
  f.measurements.height = 854; f.observer.callback(); f.flush();
  assert.deepEqual(f.emitted, [854, 2200, 854]);
  f.measurements.height = 854.1; f.observer.callback(); f.flush();
  f.measurements.height = 854.8; f.observer.callback(); f.flush();
  assert.deepEqual(f.emitted, [854, 2200, 854, 855]);
});

test('settings and history receive the same self-contained layout controller', async () => {
  for (const name of ['settings', 'history']) {
    const page = await readAppView(name);
    assert.ok(page.includes('<script id="app-layout">' + code + '</script>'));
    assert.doesNotMatch(page, /document\.body\.scrollHeight|observe\(document\.body\)/u);
    assert.match(page, /scrollbar-gutter: stable/u);
  }
  await assert.rejects(readAppView('../config'), /未知/u);
});

test('host resize echoes stop when the content itself has not changed', () => {
  let hostHeight;
  const f = fixture((height, observer) => { hostHeight = height + 24; observer.callback(); });
  for (let i = 0; i < 10; i++) f.flush();
  assert.equal(hostHeight, 878); assert.deepEqual(f.emitted, [854]); assert.equal(f.frames.size, 0);
  f.observer.callback(); f.observer.callback(); f.flush();
  assert.equal(f.emitted.length, 1);
});

test('resize bursts coalesce, hidden frames are ignored, and teardown stops later updates', () => {
  const f = fixture();
  for (let i = 0; i < 20; i++) f.observer.callback();
  assert.equal(f.frames.size, 1);
  f.measurements.width = 0; f.flush(); assert.deepEqual(f.emitted, []);
  f.measurements.width = 680; f.observer.callback(); f.flush(); assert.deepEqual(f.emitted, [854]);
  f.measurements.height = 1000; f.observer.callback(); f.stop(); f.flush();
  f.observer.callback(); f.flush();
  assert.equal(f.observer.disconnected, true); assert.deepEqual(f.emitted, [854]);
});
