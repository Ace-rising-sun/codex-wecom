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

const omittedProcess = '（部分过程已省略）';
const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });

// A public process note is not a one-line notification preview. Sanitize the
// whole note, retain its paragraphs, and do not display a bare model heading.
export function publicProcessText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/gu, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
    .replace(/https?:\/\/\S+|file:\/\/\/\S+/giu, '（链接）')
    .replace(/(?:[a-z]:[\\/]|\/(?:Users|home|private|tmp|var|Applications|opt|Volumes)\/)[^\s<>]+/giu, '（本机文件）')
    .replace(/(["']?(?:api[ _-]?key|bot[ _-]?secret|secret|token|password|密码|密钥)["']?\s*[:=：]\s*)(["'])(?:\\[\s\S]|(?!\2)[\s\S])*(?:\2|$)/giu, '$1$2（已隐藏）$2')
    .replace(/(["']?(?:api[ _-]?key|bot[ _-]?secret|secret|token|password|密码|密钥)["']?\s*[:=：]\s*|\bbearer\s+)(?!["'])\S+/giu, '$1（已隐藏）')
    .replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{16,}|xox\w-[\w-]{16,})\b/gu, '（已隐藏）')
    .replace(/[@<>]/gu, char => ({ '@': '＠', '<': '＜', '>': '＞' })[char])
    .split(/\n[\t ]*\n/gu).map(paragraph => {
      const raw = paragraph.trim();
      const text = raw.replace(/^ {0,3}#{1,6}[\t ]+/gmu, '')
        .replace(/\*\*([^*\n]+)\*\*/gu, '$1').replace(/^__([^\n]+)__$/u, '$1')
        .replace(/`([^`\n]+)`/gu, '$1');
      const heading = /^(?:#{1,6}\s|\*\*|__[^_]*(?:__)?$)/u.test(raw);
      if (heading && !raw.includes('\n') && !/[。！？.!?][”"'）)\]]*$/u.test(text.trim())) return '';
      return text;
    }).filter(Boolean).join('\n\n').trim();
}

// Keep recent complete paragraphs/sentences. Prefix clipping used to retain
// only the initial plan and remove the useful findings at the end.
export function fitProcessText(value, maxBytes = 1400) {
  const paragraphs = value.split(/\n[\t ]*\n/gu).map(text => text.trim()).filter(Boolean);
  const wasOmitted = paragraphs.includes(omittedProcess);
  const content = paragraphs.filter(text => text !== omittedProcess).join('\n\n');
  if (!wasOmitted && Buffer.byteLength(content) <= maxBytes) return content;
  const budget = maxBytes - Buffer.byteLength(omittedProcess + '\n\n');
  if (budget <= 0) return '';
  const units = paragraphs.filter(text => text !== omittedProcess).flatMap(text =>
    Buffer.byteLength(text) <= budget ? [text] : [...sentences.segment(text)].map(part => part.segment.trim()));
  const kept = [];
  let used = 0;
  for (const text of units.reverse()) {
    if (!text) continue;
    const bytes = Buffer.byteLength(text) + (kept.length ? 2 : 0);
    if (used + bytes > budget) continue;
    kept.unshift(text); used += bytes;
  }
  return kept.length ? omittedProcess + '\n\n' + kept.join('\n\n') : '';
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
  const head = fitProcessText(process, Math.min(1400, maxBytes - Buffer.byteLength(body + tail) - tags));
  if (!head) return clipUtf8(text, maxBytes - Buffer.byteLength(tail),
    '\n…（内容较长，完整回复可在会话历史查看。）') + tail;
  const close = finish || body ? '</think>' : '';
  return `<think>${head}${close}${body ? '\n\n' + body : ''}${tail}`;
}
