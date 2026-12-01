// Telegram channel posting through the official Bot API. Plain fetch.
// Setup: create a bot with @BotFather, make it an admin of the channel ("Post messages"),
// then set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID (@channelname or -100… id) in Vercel.
// The bot token is part of the URL Telegram requires, so it is never put in errors or logs.

const API = 'https://api.telegram.org';
export const TG_CAPTION_MAX = 1024; // longer captions go in a follow-up text message
export const TG_URL_PHOTO_MAX = 5 * 1024 * 1024; // Telegram fetches URLs itself only up to these sizes;
export const TG_URL_OTHER_MAX = 20 * 1024 * 1024; // bigger files are downloaded and uploaded by us
export const TG_UPLOAD_PHOTO_MAX = 10 * 1024 * 1024;
export const TG_UPLOAD_OTHER_MAX = 50 * 1024 * 1024;

export class TgError extends Error {
  constructor({ message, kind = 'transient', ambiguous = false, code = null }) {
    super(message);
    this.kind = kind; // 'transient' | 'permanent'
    this.ambiguous = ambiguous; // the message may have been posted even though we got no answer
    this.code = code;
  }
}

export function telegramConfigured(env) {
  return Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
}

// Public link to a channel message, only for public channels (@name).
export function tgLink(chatId, messageId) {
  return typeof chatId === 'string' && chatId.startsWith('@') && messageId ? `https://t.me/${chatId.slice(1)}/${messageId}` : null;
}

export function tgClient({ token, chatId, fetchImpl = fetch, timeoutMs = 50000 }) {
  async function call(method, body) {
    let res;
    try {
      res = await fetchImpl(`${API}/bot${token}/${method}`, {
        method: 'POST',
        body,
        headers: body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      throw new TgError({ message: timedOut ? 'Telegram did not answer in time' : 'Network error reaching Telegram', kind: 'transient', ambiguous: true });
    }
    const json = await res.json().catch(() => ({}));
    if (json.ok) return json.result;
    const code = json.error_code || res.status;
    const desc = String(json.description || `HTTP ${res.status}`).replace(token, '***');
    if (code === 429 || code >= 500) throw new TgError({ message: `Telegram is busy: ${desc}`, kind: 'transient', code });
    if (code === 401 || code === 404) throw new TgError({ message: 'Telegram rejected the bot token (TELEGRAM_BOT_TOKEN)', kind: 'permanent', code });
    if (code === 403) throw new TgError({ message: `The bot can't post in the channel; make it an admin with "Post messages" (${desc})`, kind: 'permanent', code });
    throw new TgError({ message: `Telegram refused the post: ${desc}`, kind: 'permanent', code });
  }

  const json = (obj) => JSON.stringify({ chat_id: chatId, ...obj });

  // Sends a file by URL when Telegram can fetch it itself, otherwise downloads and uploads it.
  async function sendFile(method, field, item, extra) {
    const photo = item.kind === 'image';
    const size = await sizeOf(item.url, fetchImpl);
    const urlMax = photo ? TG_URL_PHOTO_MAX : TG_URL_OTHER_MAX;
    if (size && size <= urlMax) return call(method, json({ [field]: item.url, ...extra }));
    const upMax = photo ? TG_UPLOAD_PHOTO_MAX : TG_UPLOAD_OTHER_MAX;
    if (size > upMax) throw new TgError({ message: `${item.url} is ${(size / 1048576).toFixed(0)} MB; Telegram bots can send at most ${upMax / 1048576} MB`, kind: 'permanent' });
    const form = new FormData();
    form.set('chat_id', chatId);
    for (const [k, v] of Object.entries(extra)) if (v !== undefined) form.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    form.set(field, await download(item.url, fetchImpl, upMax), fileName(item.url));
    return call(method, form);
  }

  return {
    sendPhoto: (item, caption) => sendFile('sendPhoto', 'photo', item, { caption }),
    sendVideo: (item, caption) => sendFile('sendVideo', 'video', item, { caption, supports_streaming: true }),
    // Albums go by URL; Telegram's URL size limits apply (5 MB photos, 20 MB videos).
    sendAlbum: (items, caption) => call('sendMediaGroup', json({
      media: items.map((m, i) => ({ type: m.kind === 'image' ? 'photo' : 'video', media: m.url, ...(i === 0 && caption ? { caption } : {}) })),
    })),
    sendText: (text) => call('sendMessage', json({ text, link_preview_options: { is_disabled: true } })),
  };
}

async function sizeOf(url, fetchImpl) {
  try {
    const r = await fetchImpl(url, { method: 'HEAD', signal: AbortSignal.timeout(10000) });
    return Number(r.headers.get('content-length') || 0);
  } catch {
    return 0;
  }
}

async function download(url, fetchImpl, max) {
  let r;
  try {
    r = await fetchImpl(url, { signal: AbortSignal.timeout(60000) });
  } catch {
    throw new TgError({ message: `Could not download ${url} to send to Telegram`, kind: 'transient' });
  }
  if (!r.ok) throw new TgError({ message: `Could not download ${url} (HTTP ${r.status})`, kind: 'transient' });
  const buf = await r.arrayBuffer();
  if (buf.byteLength > max) throw new TgError({ message: `${url} is too big for Telegram`, kind: 'permanent' });
  return new Blob([buf], { type: r.headers.get('content-type') || 'application/octet-stream' });
}

function fileName(url) {
  return url.split(/[?#]/)[0].split('/').pop() || 'file';
}

export function dryRunTgClient() {
  let n = 100;
  const fake = async () => ({ message_id: ++n });
  return { dryRun: true, sendPhoto: fake, sendVideo: fake, sendAlbum: async (items) => items.map(() => ({ message_id: ++n })), sendText: fake };
}

// Posts one queue item to the channel. Returns { message_id, caption_error }.
// Once the media is up it never throws, so a retry can't post the media twice.
export async function sendToTelegram(post, tg) {
  const caption = post.caption || '';
  const fits = caption.length <= TG_CAPTION_MAX;
  const cap = fits && caption ? caption : undefined;
  let first;
  if (post.media.length > 1) {
    const r = await tg.sendAlbum(post.media, cap);
    first = Array.isArray(r) ? r[0] : r;
  } else {
    const m = post.media[0];
    first = m.kind === 'image' ? await tg.sendPhoto(m, cap) : await tg.sendVideo(m, cap);
  }
  let captionError = null;
  if (caption && !fits) {
    try { await tg.sendText(caption); } catch (e) { captionError = e.message; }
  }
  return { message_id: first?.message_id ?? null, caption_error: captionError };
}
