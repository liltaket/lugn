/**
 * Maps an address to a closed category, an optional site key and, for YouTube,
 * a page kind. The address is parsed here and then dropped: only these fixed
 * labels ever leave this module, never a host name, path or query.
 */
export type Category =
  | 'video'
  | 'music'
  | 'assistant'
  | 'mail'
  | 'learning'
  | 'docs'
  | 'code'
  | 'social'
  | 'search'
  | 'news'
  | 'shopping'
  | 'other';

export type PageKind =
  | 'watch'
  | 'shorts'
  | 'home'
  | 'results'
  | 'channel'
  | 'playlist'
  | 'live'
  | 'other';

export type SiteClass = {
  category: Category;
  /** `^[a-z][a-z0-9_]{0,23}$` or null for a site that is not in the table. */
  site: string | null;
  page: PageKind | null;
};

type Entry = { host: string; category: Category; site: string };

/** Longest matching host suffix wins, so `music.youtube.com` beats `youtube.com`. */
const ENTRIES: readonly Entry[] = [
  { host: 'youtube.com', category: 'video', site: 'youtube' },
  { host: 'youtu.be', category: 'video', site: 'youtube' },
  { host: 'music.youtube.com', category: 'music', site: 'youtube_music' },
  { host: 'twitch.tv', category: 'video', site: 'twitch' },
  { host: 'kick.com', category: 'video', site: 'kick' },
  { host: 'netflix.com', category: 'video', site: 'netflix' },
  { host: 'vimeo.com', category: 'video', site: 'vimeo' },
  { host: 'svtplay.se', category: 'video', site: 'svtplay' },
  { host: 'tv4play.se', category: 'video', site: 'tv4play' },
  { host: 'viaplay.se', category: 'video', site: 'viaplay' },
  { host: 'disneyplus.com', category: 'video', site: 'disneyplus' },
  { host: 'max.com', category: 'video', site: 'max' },
  { host: 'hbomax.com', category: 'video', site: 'max' },
  { host: 'primevideo.com', category: 'video', site: 'primevideo' },
  { host: 'dailymotion.com', category: 'video', site: 'dailymotion' },
  { host: 'spotify.com', category: 'music', site: 'spotify' },
  { host: 'soundcloud.com', category: 'music', site: 'soundcloud' },
  { host: 'tidal.com', category: 'music', site: 'tidal' },
  { host: 'deezer.com', category: 'music', site: 'deezer' },
  { host: 'chatgpt.com', category: 'assistant', site: 'chatgpt' },
  { host: 'chat.openai.com', category: 'assistant', site: 'chatgpt' },
  { host: 'claude.ai', category: 'assistant', site: 'claude' },
  { host: 'gemini.google.com', category: 'assistant', site: 'gemini' },
  { host: 'copilot.microsoft.com', category: 'assistant', site: 'copilot' },
  { host: 'perplexity.ai', category: 'assistant', site: 'perplexity' },
  { host: 'mail.google.com', category: 'mail', site: 'gmail' },
  { host: 'outlook.live.com', category: 'mail', site: 'outlook' },
  { host: 'outlook.office.com', category: 'mail', site: 'outlook' },
  { host: 'outlook.office365.com', category: 'mail', site: 'outlook' },
  { host: 'mail.proton.me', category: 'mail', site: 'proton_mail' },
  { host: 'fastmail.com', category: 'mail', site: 'fastmail' },
  { host: 'instructure.com', category: 'learning', site: 'canvas' },
  { host: 'kth.se', category: 'learning', site: 'kth' },
  { host: 'docs.google.com', category: 'docs', site: 'google_docs' },
  { host: 'drive.google.com', category: 'docs', site: 'google_drive' },
  { host: 'notion.so', category: 'docs', site: 'notion' },
  { host: 'overleaf.com', category: 'docs', site: 'overleaf' },
  { host: 'github.com', category: 'code', site: 'github' },
  { host: 'gitlab.com', category: 'code', site: 'gitlab' },
  { host: 'stackoverflow.com', category: 'code', site: 'stackoverflow' },
  { host: 'reddit.com', category: 'social', site: 'reddit' },
  { host: 'x.com', category: 'social', site: 'x' },
  { host: 'twitter.com', category: 'social', site: 'x' },
  { host: 'instagram.com', category: 'social', site: 'instagram' },
  { host: 'facebook.com', category: 'social', site: 'facebook' },
  { host: 'discord.com', category: 'social', site: 'discord' },
  { host: 'bsky.app', category: 'social', site: 'bluesky' },
  { host: 'linkedin.com', category: 'social', site: 'linkedin' },
  { host: 'google.com', category: 'search', site: 'google' },
  { host: 'duckduckgo.com', category: 'search', site: 'duckduckgo' },
  { host: 'bing.com', category: 'search', site: 'bing' },
  { host: 'kagi.com', category: 'search', site: 'kagi' },
  { host: 'news.ycombinator.com', category: 'news', site: 'hacker_news' },
  { host: 'svt.se', category: 'news', site: 'svt' },
  { host: 'amazon.com', category: 'shopping', site: 'amazon' },
  { host: 'amazon.se', category: 'shopping', site: 'amazon' },
  { host: 'ebay.com', category: 'shopping', site: 'ebay' },
];

const OTHER: SiteClass = { category: 'other', site: null, page: null };

function matches(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

/** Classifies an address. Anything that is not http(s) or not in the table is `other`. */
export function classifyUrl(address: string | undefined | null): SiteClass {
  if (!address) return OTHER;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return OTHER;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return OTHER;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.local'))
    return { category: 'code', site: null, page: null };
  // A Canvas installation is usually `canvas.<school>.<tld>`.
  if (host.startsWith('canvas.') && host.split('.').length >= 3)
    return { category: 'learning', site: 'canvas', page: null };
  let best: Entry | undefined;
  for (const entry of ENTRIES)
    if (
      matches(host, entry.host) &&
      (!best || entry.host.length > best.host.length)
    )
      best = entry;
  if (!best) return OTHER;
  // Only a search results page is "search"; the rest of google.com is not.
  if (best.site === 'google' && !url.pathname.startsWith('/search'))
    return OTHER;
  return {
    category: best.category,
    site: best.site,
    page: best.site === 'youtube' ? youtubePage(url) : null,
  };
}

/** The kind of YouTube page. Only the first path segment and `v=` are looked at. */
export function youtubePage(url: URL): PageKind {
  if (url.hostname.toLowerCase() === 'youtu.be') return 'watch';
  const path = url.pathname;
  if (path === '/watch') return url.searchParams.has('v') ? 'watch' : 'other';
  if (path === '/' || path === '') return 'home';
  const first = path.split('/')[1] ?? '';
  switch (first) {
    case 'shorts':
      return 'shorts';
    case 'results':
      return 'results';
    case 'playlist':
      return 'playlist';
    case 'live':
      return 'live';
    case 'feed':
    case 'gaming':
    case 'hashtag':
      return 'home';
    case 'channel':
    case 'c':
    case 'user':
      return 'channel';
    default:
      return first.startsWith('@') ? 'channel' : 'other';
  }
}

/** Categories that mean the person is working or communicating, not watching. */
export const WORK_CATEGORIES: ReadonlySet<Category> = new Set<Category>([
  'assistant',
  'mail',
  'learning',
  'docs',
  'code',
]);
