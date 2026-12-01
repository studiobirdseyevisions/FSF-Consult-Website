// Publishes one post to its channels (Instagram, Telegram). Instagram works as a small state machine that can stop and carry on in the next run:
//   (carousel children) -> container -> wait until FINISHED -> media_publish -> permalink.
// Before publishing it always checks the container status, so a post is never published twice.
import { IgError } from './instagram.mjs';
import { TgError, sendToTelegram, tgLink } from './telegram.mjs';
import { LATE_WINDOW_MS, MAX_ATTEMPTS, BACKOFF_MIN, VIDEO_STUCK_MS, STATUS_WAIT_MS, STATUS_POLL_MS } from './config.mjs';
import { formatEat } from './time.mjs';

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Waiting extends Error {}

export function addEvent(post, at, event) {
  post.history = post.history || [];
  post.history.push({ at: new Date(at).toISOString(), event });
  if (post.history.length > 40) post.history.splice(0, post.history.length - 40);
}

function containerParams(post) {
  const m = post.media[0];
  switch (post.type) {
    case 'image':
      return { image_url: m.url, caption: post.caption || undefined, alt_text: m.alt || undefined };
    case 'reel':
      return {
        media_type: 'REELS', video_url: m.url, caption: post.caption || undefined,
        share_to_feed: post.share_to_feed === false ? 'false' : 'true', cover_url: post.cover_url || undefined,
      };
    case 'story':
      return m.kind === 'video' ? { media_type: 'STORIES', video_url: m.url } : { media_type: 'STORIES', image_url: m.url };
    default:
      throw new IgError({ message: `Unknown post type ${post.type}`, kind: 'permanent' });
  }
}

// Polls a container until it settles or the wait runs out. Returns the status_code.
async function waitForContainer(id, ctx, createdAt) {
  const deadline = ctx.now() + (ctx.waitMs ?? STATUS_WAIT_MS);
  for (;;) {
    const s = await ctx.ig.containerStatus(id);
    const code = s.status_code;
    if (code === 'ERROR') throw new IgError({ message: `Instagram could not process the media: ${s.status || 'no detail'}`, kind: 'permanent' });
    if (code === 'EXPIRED') return 'EXPIRED';
    if (code === 'FINISHED' || code === 'PUBLISHED') return code;
    if (createdAt && ctx.now() - Date.parse(createdAt) > VIDEO_STUCK_MS) {
      throw new IgError({ message: 'Instagram was still processing the video after 1 hour', kind: 'permanent' });
    }
    if (ctx.now() + (ctx.pollMs ?? STATUS_POLL_MS) > deadline) throw new Waiting();
    await (ctx.sleep || defaultSleep)(ctx.pollMs ?? STATUS_POLL_MS);
  }
}

function clearContainers(post) {
  post.container_id = null;
  post.container_created_at = null;
  post.child_ids = [];
  post.children_created_at = null;
}

async function ensureContainer(post, ctx) {
  if (post.container_id) return;
  const at = () => new Date(ctx.now()).toISOString();
  if (post.type === 'carousel') {
    post.child_ids = post.child_ids || [];
    for (let i = post.child_ids.length; i < post.media.length; i++) {
      const m = post.media[i];
      const params = m.kind === 'image'
        ? { image_url: m.url, is_carousel_item: 'true', alt_text: m.alt || undefined }
        : { video_url: m.url, media_type: 'VIDEO', is_carousel_item: 'true' };
      const r = await ctx.ig.createContainer(params);
      if (!post.children_created_at) post.children_created_at = at();
      post.child_ids.push(r.id);
      await ctx.persist(post);
    }
    for (let i = 0; i < post.child_ids.length; i++) {
      if (post.media[i].kind !== 'video') continue;
      const code = await waitForContainer(post.child_ids[i], ctx, post.children_created_at);
      if (code === 'EXPIRED') {
        clearContainers(post);
        throw new IgError({ message: 'Carousel items expired before publishing; they will be created again', kind: 'transient' });
      }
    }
    const r = await ctx.ig.createContainer({ media_type: 'CAROUSEL', children: post.child_ids.join(','), caption: post.caption || undefined });
    post.container_id = r.id;
  } else {
    const r = await ctx.ig.createContainer(containerParams(post));
    post.container_id = r.id;
  }
  post.container_created_at = at();
  addEvent(post, ctx.now(), 'media sent to Instagram');
  await ctx.persist(post);
}

async function markIgDone(post, ctx, mediaId) {
  post.media_id = mediaId || null;
  post.ig_published_at = new Date(ctx.now()).toISOString();
  if (mediaId) {
    try {
      const info = await ctx.ig.mediaInfo(mediaId);
      post.permalink = info.permalink || null;
    } catch { /* the post is live; the link is a nice-to-have */ }
  }
  addEvent(post, ctx.now(), post.permalink ? `Instagram: published ${post.permalink}` : 'Instagram: published');
  await ctx.persist(post);
}

export function channelsOf(post) {
  return Array.isArray(post.channels) && post.channels.length ? post.channels : ['instagram'];
}

export function needsInstagram(post) {
  return channelsOf(post).includes('instagram') && !post.ig_published_at;
}

export function needsTelegram(post) {
  return channelsOf(post).includes('telegram') && !post.tg?.message_id;
}

// Returns 'done' | 'waiting'; throws IgError.
async function instagramStep(post, ctx) {
  if (!ctx.ig) throw new IgError({ message: "Instagram isn't connected yet (IG_ACCESS_TOKEN / IG_USER_ID)", kind: 'permanent' });
  await ensureContainer(post, ctx);
  const code = await waitForContainer(post.container_id, ctx, post.container_created_at);
  if (code === 'EXPIRED') {
    clearContainers(post);
    throw new IgError({ message: 'Instagram container expired (24 h); it will be created again', kind: 'transient' });
  }
  if (code === 'PUBLISHED') {
    await markIgDone(post, ctx, post.media_id);
    return 'done';
  }
  let res;
  try {
    res = await ctx.ig.publish(post.container_id);
  } catch (e) {
    if (e instanceof IgError && e.ambiguous) {
      const s = await ctx.ig.containerStatus(post.container_id).catch(() => null);
      if (s?.status_code === 'PUBLISHED') {
        await markIgDone(post, ctx, null);
        return 'done';
      }
    }
    throw e;
  }
  await markIgDone(post, ctx, res.id);
  return 'done';
}

async function telegramStep(post, ctx) {
  if (!ctx.tg) throw new TgError({ message: "Telegram isn't set up yet (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)", kind: 'permanent' });
  let r;
  try {
    r = await sendToTelegram(post, ctx.tg);
  } catch (e) {
    if (e instanceof TgError && e.ambiguous) {
      // No answer from Telegram: it may have posted. Don't risk a double post; let the user check.
      throw new TgError({ message: `${e.message}; it may have posted. Check the channel, then press Retry only if it's missing`, kind: 'permanent' });
    }
    throw e;
  }
  post.tg = { message_id: r.message_id, link: tgLink(ctx.tgChatId, r.message_id), sent_at: new Date(ctx.now()).toISOString(), note: r.caption_error ? `caption message failed: ${r.caption_error}` : null };
  addEvent(post, ctx.now(), `Telegram: posted${post.tg.link ? ' ' + post.tg.link : ''}${r.caption_error ? ' (caption message failed: ' + r.caption_error + ')' : ''}`);
  await ctx.persist(post);
}

// Returns 'published' | 'waiting' | 'retry' | 'failed' | 'auth'.
// Each channel is done at most once: a channel that already worked is never posted again.
export async function processPost(post, ctx) {
  const now = ctx.now();
  const started = Boolean(post.container_id || post.ig_published_at || post.tg?.message_id);
  if (!post.force && !started && now - Date.parse(post.publish_at) > LATE_WINDOW_MS) {
    post.status = 'failed';
    post.last_error = `Missed window: more than 6 hours late (due ${formatEat(post.publish_at)}), so it was not posted. Use "Publish now" or change the time.`;
    addEvent(post, now, 'not posted: more than 6 h late');
    return 'failed';
  }
  post.status = 'publishing';
  const errors = [];
  let waiting = false;

  // Telegram first: it is quick and should go out on time even while Instagram processes a video.
  if (needsTelegram(post)) {
    try { await telegramStep(post, ctx); } catch (err) {
      errors.push(['Telegram', err instanceof TgError ? err : new TgError({ message: `Unexpected error: ${err?.message || err}`, kind: 'transient' })]);
    }
  }
  if (needsInstagram(post)) {
    try {
      if ((await instagramStep(post, ctx)) === 'waiting') waiting = true;
    } catch (err) {
      if (err instanceof Waiting) waiting = true;
      else {
        const e = err instanceof IgError ? err : new IgError({ message: `Unexpected error: ${err?.message || err}`, kind: 'transient' });
        if (e.kind === 'auth') {
          post.status = 'queued';
          post.last_error = `Instagram rejected the access token: ${e.message}`;
          addEvent(post, ctx.now(), 'held: access token problem');
          return 'auth';
        }
        errors.push(['Instagram', e]);
      }
    }
  }

  if (!errors.length) {
    if (waiting) {
      post.last_error = null;
      addEvent(post, ctx.now(), 'Instagram is still processing the video; checking again next run');
      return 'waiting';
    }
    post.status = 'published';
    post.published_at = new Date(ctx.now()).toISOString();
    post.last_error = null;
    post.next_attempt_at = null;
    if (channelsOf(post).length > 1) addEvent(post, ctx.now(), 'published on all channels');
    return 'published';
  }

  const multi = channelsOf(post).length > 1;
  const message = errors.map(([ch, e]) => (multi ? `${ch}: ${e.message}` : e.message)).join(' · ');
  post.attempts = (post.attempts || 0) + 1;
  post.last_error = message;
  if (errors.every(([, e]) => e.kind === 'transient') && post.attempts < MAX_ATTEMPTS) {
    const wait = BACKOFF_MIN[Math.min(post.attempts - 1, BACKOFF_MIN.length - 1)];
    post.status = 'queued';
    post.next_attempt_at = new Date(ctx.now() + wait * 60000).toISOString();
    addEvent(post, ctx.now(), `try ${post.attempts} failed (${message}); next try in ${wait} min`);
    return 'retry';
  }
  post.status = 'failed';
  post.next_attempt_at = null;
  addEvent(post, ctx.now(), `failed: ${message}`);
  return 'failed';
}

// Resets a post for another go (status page "Retry" / "Publish now").
// Channels that already worked stay done.
export function resetForRetry(post) {
  if (!post.ig_published_at) clearContainers(post);
  post.attempts = 0;
  post.next_attempt_at = null;
  post.last_error = null;
  post.status = 'queued';
}
