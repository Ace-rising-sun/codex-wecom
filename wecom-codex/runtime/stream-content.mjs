export function clipUtf8(value, bytes, suffix = '…') {
  if (bytes <= 0) return '';
  if (Buffer.byteLength(value) <= bytes) return value;
  if (Buffer.byteLength(suffix) > bytes) return '';
  const budget = bytes - Buffer.byteLength(suffix);
  let output = '', used = 0;
  for (const char of value) {
    const size = Buffer.byteLength(char);
    if (used + size > budget) break;
    output += char; used += size;
  }
  return output + suffix;
}

export function escapeThinkTags(value) {
  return value.replace(/<\s*\/?\s*(?:think(?:ing)?|thought)\b[^<>]*>/giu,
    tag => tag.replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
}

// The native client owns the disclosure control. Reserve complete tags and the
// duration before clipping either lane; answer text gets the larger budget.
export function streamContent({ process = '', text = '', footer = '', finish = false, maxBytes = 20_000 }) {
  process = escapeThinkTags(process.trim()); text = escapeThinkTags(text);
  const tail = footer ? '\n\n' + footer : '';
  const tags = process ? Buffer.byteLength('<think></think>\n\n') : 0;
  const body = clipUtf8(text, maxBytes - Buffer.byteLength(tail) - tags - (process ? 96 : 0),
    '\n…（内容较长，完整回复可在会话历史查看。）');
  if (!process) return body + tail;
  const head = clipUtf8(process, Math.min(1400, maxBytes - Buffer.byteLength(body + tail) - tags));
  const close = finish || body ? '</think>' : '';
  return `<think>${head}${close}${body ? '\n\n' + body : ''}${tail}`;
}
