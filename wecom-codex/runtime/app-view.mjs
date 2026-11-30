import { readFile } from 'node:fs/promises';

export function observeAppContentSize(content, notify) {
  let frame = null;
  let lastHeight = 0;
  let stopped = false;
  const schedule = () => {
    if (stopped || frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      if (stopped) return;
      const bounds = content.getBoundingClientRect();
      const height = Math.ceil(bounds.height);
      // Body scrollHeight can include the host's previous iframe height and feed it back.
      if (bounds.width <= 0 || height <= 0 || height === lastHeight) return;
      lastHeight = height;
      notify(height);
    });
  };
  const observer = new ResizeObserver(schedule);
  observer.observe(content);
  schedule();
  return () => { stopped = true; observer.disconnect(); if (frame !== null) cancelAnimationFrame(frame); };
}

export async function readAppView(name) {
  if (!['settings', 'history'].includes(name)) throw new Error('未知的企微界面。');
  const html = await readFile(new URL(name + '.html', import.meta.url), 'utf8');
  const slot = '<script id="app-layout"></script>';
  if (!html.includes(slot)) throw new Error('企微界面的布局入口缺失。');
  // ui:// resources cannot resolve local script URLs; inline the shared controller at delivery.
  return html.replace(slot, '<script id="app-layout">' + observeAppContentSize.toString() + '</script>');
}
