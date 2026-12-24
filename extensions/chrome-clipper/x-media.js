// Only the transfer tab queries X, after the user opts in. No page credentials.
function xMp4Url(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === "https://video.twimg.com" && !url.username && !url.password &&
      /\.mp4$/i.test(url.pathname);
  } catch {
    return false;
  }
}

async function readPublicPost(id, signal) {
  // Public embed parameter derived solely from the decimal post ID (react-tweet).
  // Retain the original string for matching since IDs exceed Number.MAX_SAFE_INTEGER.
  const token = (Number(id) / 1e15 * Math.PI).toString(36).replace(/[.0]/g, "");
  const query = new URLSearchParams({ id, lang: "en", token });
  const res = await fetch("https://cdn.syndication.twimg.com/tweet-result?" + query, {
    credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", signal,
  });
  if (!res.ok) return null;
  const post = await res.json();
  if (post?.__typename !== "Tweet" || post.id_str !== id || post.user?.protected ||
      post.isStaleEdit || post.possibly_sensitive || !Array.isArray(post.mediaDetails)) return null;
  return post.mediaDetails.filter(m => m?.type === "video" || m?.type === "animated_gif");
}

function publicMp4s(video, media) {
  // Do not mistake another video, a quote or a recycled timeline card for this player.
  const matches = video.thumb
    ? media.filter(m => m.media_url_https?.includes("_thumb/" + video.thumb + "/"))
    : video.playerCount === 1 ? media : [];
  if (matches.length !== 1) return [];
  const item = matches[0];
  const status = item.ext_media_availability?.status;
  if ((status && status !== "Available") || item.allow_download === false ||
      item.additional_media_info?.allow_download === false ||
      item.features?.all?.can_download === false || !Array.isArray(item.video_info?.variants)) return [];
  const variants = item.video_info.variants
    .filter(v => v?.content_type === "video/mp4" && xMp4Url(v.url))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  return [...new Set(variants.map(v => v.url))];
}

async function resolveXVideos(videos) {
  const pending = videos.filter(v => !v.src && v.lookup && /^\d{1,20}$/.test(v.id));
  const ids = [...new Set(pending.map(v => v.id))];
  const signal = AbortSignal.timeout(8000);
  async function resolveNext() {
    while (ids.length && !signal.aborted) {
      const id = ids.shift();
      try {
        const media = await readPublicPost(id, signal);
        if (!media) continue;
        for (const video of pending) {
          if (video.id !== id) continue;
          const variants = publicMp4s(video, media);
          if (variants.length) {
            video.variants = variants;
            video.src = variants[0];
          }
        }
      } catch {
        // A network error or unexpected embed response must not block other posts.
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(ids.length, 3)}, resolveNext));
}
