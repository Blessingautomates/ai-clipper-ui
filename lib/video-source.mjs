const youtubeDomains = ['youtube.com', 'youtube-nocookie.com', 'youtu.be'];
const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtube-nocookie.com', 'www.youtube-nocookie.com', 'youtu.be']);
const videoId = /^[A-Za-z0-9_-]{11}$/;

export function normalizeVideoUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('Please provide a valid video URL.');
  const source = value.trim();
  const url = URL.parse(source);
  if (!url || !/^https?:\/\//i.test(source) || url.username || url.password) {
    throw new Error('Please provide a valid HTTP or HTTPS video URL.');
  }
  const host = url.hostname.replace(/\.$/, '');
  if (!youtubeDomains.some((domain) => host === domain || host.endsWith(`.${domain}`))) return source;

  let id;
  if (host === 'youtu.be') id = url.pathname.match(/^\/([A-Za-z0-9_-]{11})\/?$/)?.[1];
  else if (url.pathname === '/watch') id = url.searchParams.get('v');
  else id = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})\/?$/)?.[1];
  if (!youtubeHosts.has(host) || url.port || !videoId.test(id ?? '')) {
    throw new Error('Use a link to a single YouTube video. Channel and playlist links are unsupported.');
  }
  return `https://www.youtube.com/watch?v=${id}`;
}
