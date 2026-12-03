import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import * as cheerio from 'cheerio';
import { fetchHttp, HttpError } from './http.ts';
import { resolveMegaplayStream } from './megaplay.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const BASE_URL = 'https://animesalt.cx/';
const AJAX_URL = 'https://animesalt.cx/wp-admin/admin-ajax.php';

const app = express();
app.set('trust proxy', 1);
app.use(cors({ origin: '*', credentials: true }));

// Bounded in-memory TTL cache (300s default)
const responseCache = new Map<string, { data: any; expiresAt: number }>();
const CACHE_TTL_MS = 300 * 1000;
const MAX_CACHE_ENTRIES = 500;

function getCached<T>(key: string): T | undefined {
  const entry = responseCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    responseCache.delete(key);
    return undefined;
  }
  return entry.data as T;
}

function setCached(key: string, data: any, ttlMs = CACHE_TTL_MS): void {
  if (responseCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = responseCache.keys().next().value;
    if (firstKey !== undefined) responseCache.delete(firstKey);
  }
  responseCache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

async function cachedHandler(
  cacheKey: string,
  fn: () => Promise<any>,
  res: Response,
  next: NextFunction,
) {
  try {
    const hit = getCached(cacheKey);
    if (hit !== undefined) {
      return res.json(hit);
    }
    const result = await fn();
    setCached(cacheKey, result);
    return res.json(result);
  } catch (err) {
    next(err);
  }
}

function normalizeUrl(url?: string): string {
  if (!url) return '';
  if (url.startsWith('//')) return `https:${url}`;
  if (url.startsWith('/')) return `${BASE_URL.replace(/\/$/, '')}${url}`;
  return url;
}

function extractSlugFromUrl(link: string): string {
  if (!link) return '';
  const clean = link.replace(/\/+$/, '');
  const parts = clean.split('/').filter(Boolean);
  return parts[parts.length - 1] || '';
}

function parseTorofilmCard($: cheerio.CheerioAPI, el: cheerio.Cheerio<any>, includeEpisode = true) {
  let title = el.find('.entry-title').first().text().trim() || el.find('h2, h3').first().text().trim();
  if (!title) {
    title = (el.find('img').first().attr('alt') || '').replace(/^Image\s+/i, '').trim();
  }
  const poster = normalizeUrl(
    el.find('img').first().attr('data-src') || el.find('img').first().attr('src') || '',
  );
  const link = normalizeUrl(
    el.find('a.lnk-blk').first().attr('href') ||
      el.find('a[href*="/series/"], a[href*="/movies/"], a[href*="/episode/"]').first().attr('href') ||
      el.find('a').first().attr('href') ||
      '',
  );
  const seasonText = el.find('.post-ql').first().text().trim();
  const yearOrEp = el.find('.year').first().text().trim();
  const slug = extractSlugFromUrl(link);

  const item: any = {
    title_en: title,
    title_jp: title,
    slug,
    link,
    poster,
  };
  if (includeEpisode && (seasonText || yearOrEp)) {
    item.episode = [seasonText, yearOrEp].filter(Boolean).join(' ');
  }
  return item;
}

function parseTorofilmCardList($: cheerio.CheerioAPI, elements: cheerio.Cheerio<any>, includeEpisode = true) {
  const items: any[] = [];
  const seen = new Set<string>();
  elements.each((_, el) => {
    const item = parseTorofilmCard($, $(el), includeEpisode);
    if (item.title_en && item.slug && !seen.has(item.slug)) {
      seen.add(item.slug);
      items.push(item);
    }
  });
  return items;
}

function parseTopPicks($: cheerio.CheerioAPI, elements: cheerio.Cheerio<any>) {
  const items: any[] = [];
  elements.each((idx, el) => {
    if (items.length >= 10) return false;
    const $el = $(el);
    const link = normalizeUrl($el.find('a.item__card').first().attr('href') || $el.find('a').first().attr('href') || '');
    const poster = normalizeUrl($el.find('img').first().attr('data-src') || $el.find('img').first().attr('src') || '');
    let title = ($el.find('img').first().attr('alt') || '').replace(/^Image\s+/i, '').trim();
    if (!title) title = $el.find('.entry-title, h3').first().text().trim();
    const slug = extractSlugFromUrl(link);
    if (title && slug) {
      items.push({
        rank: String(idx + 1),
        title_en: title,
        title_jp: title,
        slug,
        link,
        poster,
      });
    }
  });
  return items;
}

function parseMaxPages($: cheerio.CheerioAPI): number {
  let maxPages = 1;
  $('.page-numbers, .nav-links a, .pagination a').each((_, el) => {
    const num = parseInt($(el).text().trim(), 10);
    if (!Number.isNaN(num) && num > maxPages) maxPages = num;
  });
  return maxPages;
}

const DEFAULT_GENRES = [
  'action', 'action-adventure', 'adventure', 'animation', 'comedy', 'crime',
  'drama', 'ecchi', 'family', 'fantasy', 'gore', 'harem', 'historical',
  'horror', 'isekai', 'martial-arts', 'mecha', 'military', 'mystery',
  'psychological', 'romance', 'samurai', 'school', 'sci-fi', 'seinen',
  'shoujo', 'shounen', 'slice-of-life', 'sports', 'super-power',
  'supernatural', 'thriller',
].map((slug) => ({
  name: slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
  slug,
}));

// Recommendations cache populated during /api/anime/:slug
const recommendationsByPostId = new Map<string, any[]>();

// Root dashboard
app.get('/', (_req: Request, res: Response) => {
  const dashboardPath = path.join(ROOT_DIR, 'dashboard.html');
  if (fs.existsSync(dashboardPath)) {
    return res.type('html').send(fs.readFileSync(dashboardPath, 'utf8'));
  }
  return res.status(404).type('html').send('<h1>Dashboard file not found</h1>');
});

app.head('/', (_req: Request, res: Response) => {
  res.status(200).end();
});

// 1. Home Feed
app.get('/api/home', (_req, res, next) =>
  cachedHandler('home', async () => {
    const r = await fetchHttp(BASE_URL);
    if (r.status !== 200) throw new HttpError(r.status, 'Failed to fetch homepage');

    const $ = cheerio.load(r.text);

    const latest_episodes = parseTorofilmCardList(
      $,
      $('#widget_list_episodes-5 .swiper-slide, .widget_list_episodes .swiper-slide'),
      true,
    );
    const top_airing = parseTorofilmCardList(
      $,
      $('#widget_list_movies_series-13 .swiper-slide, #widget_list_movies_series-13 li'),
      false,
    );
    const newArrivals = parseTorofilmCardList(
      $,
      $('#widget_list_movies_series-2 .swiper-slide, #widget_list_movies_series-2 li'),
      false,
    );
    const completed_series = parseTorofilmCardList(
      $,
      $('#widget_list_movies_series-8 .swiper-slide, #widget_list_movies_series-8 li'),
      false,
    );
    const latest_movies = parseTorofilmCardList(
      $,
      $('#widget_list_movies_series-4 .swiper-slide, #widget_list_movies_series-4 li'),
      false,
    );
    const upcoming = parseTorofilmCardList(
      $,
      $('#widget_list_movies_series-11 .swiper-slide, #widget_list_movies_series-11 li'),
      false,
    );

    const popularShows = parseTopPicks($, $('#torofilm_wdgt_popular-3 .top-picks__item'));
    const popularFallback = popularShows.length ? popularShows : newArrivals.slice(0, 10);

    const spotlights = newArrivals.slice(0, 8).map((item) => ({
      ...item,
      banner: item.poster,
    }));

    return {
      genres: DEFAULT_GENRES,
      spotlights,
      latest_episodes,
      top_airing: top_airing.length ? top_airing.slice(0, 10) : newArrivals.slice(0, 10),
      most_popular: popularFallback,
      completed_series,
      latest_movies,
      upcoming,
      popular_today: popularFallback,
      popular_weekly: popularFallback,
      popular_monthly: popularFallback,
    };
  }, res, next),
);

// 2. A-Z List
async function fetchAzList(letter: string, page: number) {
  let cleanLetter = letter.toLowerCase();
  if (cleanLetter === 'all') cleanLetter = 'a';
  else if (cleanLetter === 'other') cleanLetter = '0-9';

  const url =
    page > 1
      ? `${BASE_URL}letter/${encodeURIComponent(cleanLetter)}/page/${page}/`
      : `${BASE_URL}letter/${encodeURIComponent(cleanLetter)}/`;

  const r = await fetchHttp(url);
  if (r.status === 404) {
    return { letter, results: [], max_pages: 1, current_page: page };
  }
  if (r.status !== 200) throw new HttpError(r.status, 'Failed to fetch A-Z page');

  const $ = cheerio.load(r.text);
  const results = parseTorofilmCardList($, $('article.post'), false);
  const maxPages = parseMaxPages($);

  return {
    letter,
    results,
    max_pages: maxPages,
    current_page: page,
  };
}

app.get('/api/az-list', (req, res, next) => {
  const letter = String(req.query.letter || '');
  if (!letter) return res.status(422).json({ detail: "Query parameter 'letter' is required" });
  const page = parseInt(String(req.query.page || '1'), 10) || 1;
  return cachedHandler(`az:${letter}:${page}`, () => fetchAzList(letter, page), res, next);
});

// 3. Languages
app.get('/api/languages', (_req, res) => {
  res.json([
    { name: 'Hindi', slug: 'hindi' },
    { name: 'Tamil', slug: 'tamil' },
    { name: 'Telugu', slug: 'telugu' },
    { name: 'English', slug: 'english' },
    { name: 'Japanese', slug: 'japanese' },
    { name: 'Bengali', slug: 'bengali' },
    { name: 'Malayalam', slug: 'malayalam' },
    { name: 'Kannada', slug: 'kannada' },
  ]);
});

app.get('/api/language/:slug', (req, res, next) => {
  const slug = req.params.slug;
  const page = parseInt(String(req.query.page || '1'), 10) || 1;
  return cachedHandler(`lang:${slug}:${page}`, async () => {
    const candidates = [
      page > 1 ? `${BASE_URL}category/language/${slug}/page/${page}/` : `${BASE_URL}category/language/${slug}/`,
      page > 1 ? `${BASE_URL}category/${slug}/page/${page}/` : `${BASE_URL}category/${slug}/`,
    ];

    let html = '';
    for (const url of candidates) {
      const r = await fetchHttp(url);
      if (r.status === 200) {
        html = r.text;
        break;
      }
    }

    if (!html) {
      return { language: slug, results: [], max_pages: 1, current_page: page };
    }

    const $ = cheerio.load(html);
    const results = parseTorofilmCardList($, $('article.post'));
    const maxPages = parseMaxPages($);

    return {
      language: slug,
      results,
      max_pages: maxPages,
      current_page: page,
    };
  }, res, next);
});

// 4. Anime Details
async function fetchAnimePage(slug: string): Promise<{ html: string; url: string; type: 'series' | 'movie' }> {
  const seriesUrl = `${BASE_URL}series/${slug}/`;
  const r1 = await fetchHttp(seriesUrl);
  if (r1.status === 200) return { html: r1.text, url: seriesUrl, type: 'series' };

  const movieUrl = `${BASE_URL}movies/${slug}/`;
  const r2 = await fetchHttp(movieUrl);
  if (r2.status === 200) return { html: r2.text, url: movieUrl, type: 'movie' };

  throw new HttpError(r2.status === 404 ? 404 : r1.status, `Anime '${slug}' not found`);
}

app.get('/api/anime/:slug', (req, res, next) => {
  const slug = req.params.slug;
  return cachedHandler(`detail:${slug}`, async () => {
    const { html, url, type } = await fetchAnimePage(slug);
    const $ = cheerio.load(html);

    const title = $('h1.entry-title').first().text().trim() || $('h1').first().text().trim();
    let poster = '';
    $('img').each((_, img) => {
      if (poster) return;
      const candidate = $(img).attr('data-src') || $(img).attr('src') || '';
      if (!candidate || candidate.startsWith('data:')) return;
      if (candidate.includes('image.tmdb.org') || candidate.includes('cdn.myanimelist.net')) {
        poster = normalizeUrl(candidate);
      }
    });
    if (!poster) {
      const thumb =
        $('article.post.single img, .post-thumbnail img').first().attr('data-src') ||
        $('article.post.single img, .post-thumbnail img').first().attr('src') ||
        '';
      if (thumb && !thumb.startsWith('data:')) {
        poster = normalizeUrl(thumb);
      }
    }
    const synopsis = $('.description').first().text().trim();

    const bodyClass = $('body').attr('class') || '';
    const postId = bodyClass.match(/postid-(\d+)/)?.[1] || slug;

    const genres = $('.genres a').map((_, el) => $(el).text().trim()).get().filter(Boolean);
    const languages = $('.loadactor a').map((_, el) => $(el).text().trim()).get().filter(Boolean);
    const duration = $('.duration .overviewCss').first().text().trim();
    const year = $('.year .overviewCss').first().text().trim();

    const metadata: Record<string, string> = {};
    if (genres.length) metadata.Genres = genres.join(', ');
    if (languages.length) metadata.Languages = languages.join(', ');
    if (duration) metadata.Duration = duration;
    if (year) metadata.Year = year;
    metadata.Type = type === 'movie' ? 'Movie' : 'TV';

    const seasonMap = new Map<number, string>();
    $('a[data-season], button[data-season]').each((_, el) => {
      const n = parseInt($(el).attr('data-season') || '', 10);
      if (!Number.isNaN(n) && !seasonMap.has(n)) {
        const label = $(el).text().trim() || `Season ${n}`;
        seasonMap.set(n, label);
      }
    });
    if (seasonMap.size === 0) {
      const currentSeason = parseInt($('.aa-drp.choose-season dt.n_s').first().text().trim(), 10);
      const n = !Number.isNaN(currentSeason) ? currentSeason : 1;
      seasonMap.set(n, `Season ${n}`);
    }
    const seasons = Array.from(seasonMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([num, label]) => ({
        season_id: `${postId}:${num}`,
        season_name: label,
      }));

    const recommended = parseTorofilmCardList($, $('.owl-carousel .post'), false);
    if (postId) {
      recommendationsByPostId.set(postId, recommended);
    }

    return {
      title_en: title,
      title_jp: title,
      slug,
      url,
      postId,
      synopsis,
      poster,
      metadata,
      seasons,
    };
  }, res, next);
});

// 5. Recommendations
app.get('/api/anime/:post_id/recommendations', (req, res) => {
  const postId = req.params.post_id.split(':')[0];
  return res.json({
    recommendations: recommendationsByPostId.get(postId) || [],
  });
});

// 6. Episodes List
app.get('/api/anime/:slug/episodes', (req, res, next) => {
  const slug = req.params.slug;
  const rawPostId = String(req.query.postId || '');
  if (!rawPostId) return res.status(422).json({ detail: "Query parameter 'postId' is required" });
  const page = parseInt(String(req.query.page || '1'), 10) || 1;
  const order = String(req.query.order || 'asc').toLowerCase();

  return cachedHandler(`ep:${slug}:${rawPostId}:${page}:${order}`, async () => {
    const [postPart, seasonPart] = rawPostId.split(':');
    const season = seasonPart || '1';
    let postId = postPart;

    if (!/^\d+$/.test(postId)) {
      const detail = await fetchAnimePage(slug);
      postId = detail.html.match(/postid-(\d+)/)?.[1] || '';
      if (detail.type === 'movie' || !postId) {
        return {
          episodes: [{ id: slug, number: 1, title: 'Full Movie', duration: '', released: '', url: detail.url, slug, thumbnail: '' }],
          max_pages: 1,
        };
      }
    }

    const r = await fetchHttp(AJAX_URL, {
      params: {
        action: 'action_select_season',
        season,
        post: postId,
      },
      headers: {
        Referer: `${BASE_URL}series/${slug}/`,
        'X-Requested-With': 'XMLHttpRequest',
      },
    });

    if (r.status !== 200) throw new HttpError(r.status, 'Failed to fetch episodes');

    const $ = cheerio.load(r.text);
    const episodes: any[] = [];
    $('li').each((idx, el) => {
      const $el = $(el);
      const title = $el.find('.entry-title').first().text().trim();
      const link = normalizeUrl($el.find('a.lnk-blk').first().attr('href') || '');
      const thumbnail = normalizeUrl($el.find('img').first().attr('data-src') || $el.find('img').first().attr('src') || '');
      const numText = $el.find('.num-epi').first().text().trim();
      const epMatch = numText.match(/(\d+)[xX](\d+)/) || numText.match(/[sS](\d+)[eE](\d+)/);
      const epNum = epMatch ? parseInt(epMatch[2], 10) : idx + 1;
      const epSlug = extractSlugFromUrl(link);

      if (title && epSlug) {
        episodes.push({
          id: epSlug,
          number: epNum,
          title,
          duration: '',
          released: '',
          url: link,
          slug: epSlug,
          thumbnail,
        });
      }
    });

    if (episodes.length === 0) {
      // Fallback for movies
      episodes.push({
        id: slug,
        number: 1,
        title: 'Full Movie',
        duration: '',
        released: '',
        url: `${BASE_URL}movies/${slug}/`,
        slug,
        thumbnail: '',
      });
    }

    if (order === 'desc') {
      episodes.reverse();
    }

    return {
      episodes,
      max_pages: 1,
    };
  }, res, next);
});

// Helper: decode AnimeSalt player.php?data=<base64> wrapper
function decodePlyrWrapper(playerUrl: string): Array<{ name: string; url: string }> {
  try {
    const u = new URL(playerUrl);
    const data = u.searchParams.get('data');
    if (!data) return [];
    const parsed = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item?.link)
      .map((item) => ({
        name: String(item.language || 'Player').trim(),
        url: String(item.link).trim(),
      }));
  } catch {
    return [];
  }
}

// Helper: resolve ZephyrFlick / Zypter direct stream URL
async function resolveZypterStream(embedUrl: string): Promise<{ server: string; url: string; type: string; referer: string } | null> {
  try {
    const dataMatch = embedUrl.match(/\/video\/([a-zA-Z0-9_-]+)/) || embedUrl.match(/\/([a-zA-Z0-9_-]+)\/?$/);
    const dataId = dataMatch?.[1];
    if (!dataId) return null;

    const u = new URL(embedUrl);
    const baseUrl = `${u.protocol}//${u.host}`;
    const apiUrl = `${baseUrl}/player/index.php?data=${dataId}&do=getVideo`;

    const r = await fetchHttp(apiUrl, {
      method: 'POST',
      headers: {
        Accept: '*/*',
        Origin: baseUrl,
        Referer: embedUrl,
        'X-Requested-With': 'XMLHttpRequest',
      },
      form: { hash: dataId, r: baseUrl },
      timeoutMs: 10000,
    });

    if (r.status === 200) {
      const json = r.json<any>();
      const streamUrl = json?.securedLink || json?.videoSource;
      if (streamUrl) {
        return {
          server: 'ZephyrFlick',
          url: streamUrl,
          type: streamUrl.includes('.m3u8') ? 'hls' : 'mp4',
          referer: baseUrl,
        };
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

// Helper: resolve AbyssPlayer / dub-player direct stream URLs
const ABYSS_UA =
  'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36';

async function resolveAbyssStreams(
  embedUrl: string,
  labelPrefix = '',
): Promise<Array<{ server: string; url: string; type: string; referer: string }>> {
  const out: Array<{ server: string; url: string; type: string; referer: string }> = [];
  try {
    let pageUrl = normalizeUrl(embedUrl);
    if (!pageUrl) return out;

    // Fetch CUID cookie in parallel
    const cuidPromise = fetch('https://meatusbyway.cfd/cuid/?f=https%3A%2F%2Fwatchanimeworld.one', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Origin: 'https://watchanimeworld.one',
        Referer: 'https://watchanimeworld.one/',
        'User-Agent': ABYSS_UA,
      },
      body: '{}',
      signal: AbortSignal.timeout(5000),
    })
      .then((r) => r.json() as Promise<any>)
      .then((d) => (d?.key ? `a97fa794a0f9=${d.key}` : ''))
      .catch(() => '');

    const langs: Array<{ name: string; short: string; slug: string }> = [];
    if (pageUrl.includes('player.abyssplayer.com') || pageUrl.includes('abyssplayer')) {
      const slug = pageUrl.split('/').filter(Boolean).pop() || '';
      if (slug) langs.push({ name: labelPrefix || 'Abyss', short: 'AB', slug });
    } else {
      const pageRes = await fetchHttp(pageUrl, {
        headers: {
          'User-Agent': ABYSS_UA,
          Referer: BASE_URL,
          Origin: BASE_URL.replace(/\/$/, ''),
        },
        timeoutMs: 8000,
      });
      const cfgMatch = pageRes.text.match(/var CONFIG = (\{[\s\S]*?\});/);
      if (cfgMatch) {
        try {
          const cfg = JSON.parse(cfgMatch[1]);
          const ready: Record<string, string> = cfg.ready || {};
          const langMap: Record<string, { name?: string; short?: string }> = cfg.lang || {};
          for (const code of Object.keys(ready)) {
            const info = langMap[code] || {};
            langs.push({
              name: info.name || code,
              short: info.short || code.slice(0, 2).toUpperCase(),
              slug: ready[code],
            });
          }
        } catch {
          /* ignore */
        }
      }
    }

    if (!langs.length) return out;
    const cuidCookie = await cuidPromise;

    const results = await Promise.allSettled(
      langs.map(async (lang) => {
        const playerUrl = `https://player.abyssplayer.com/${lang.slug}`;
        const pRes = await fetchHttp(playerUrl, {
          headers: {
            'User-Agent': ABYSS_UA,
            Referer: BASE_URL,
            ...(cuidCookie ? { Cookie: cuidCookie } : {}),
          },
          timeoutMs: 8000,
        });
        const datasMatch = pRes.text.match(/const\s+datas\s*=\s*["']([A-Za-z0-9+/=]+)["']/);
        if (!datasMatch?.[1]) return [];

        const payloads = [
          { text: datasMatch[1] },
          { data: datasMatch[1] },
          { datas: datasMatch[1] },
          { url: playerUrl },
        ];
        const data = await Promise.any(
          payloads.map(async (payload) => {
            const decRes = await fetch('https://enc-dec.app/api/dec-abyss', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'User-Agent': ABYSS_UA,
                Referer: 'https://enc-dec.app/',
              },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(10000),
            });
            if (!decRes.ok) throw new Error(`HTTP ${decRes.status}`);
            const json = (await decRes.json()) as any;
            if (!json || (!json.result && !json.sources && !Array.isArray(json))) {
              throw new Error('empty');
            }
            return json;
          }),
        ).catch(() => null);
        if (!data) return [];
        const sources: any[] = [];
        if (data?.result && Array.isArray(data.result.sources)) sources.push(...data.result.sources);
        else if (Array.isArray(data?.sources)) sources.push(...data.sources);
        else if (Array.isArray(data)) sources.push(...data);

        return sources
          .filter((s) => s?.url && s.status !== false)
          .map((s) => {
            const cleanPrefix = (labelPrefix || 'Abyss').replace(/^Server\s+\d+\s*\(([^)]+)\)$/i, '$1');
            const langLabel = s.language || s.lang || (cleanPrefix !== 'Abyss' ? cleanPrefix : lang.name);
            return {
              server: `${langLabel}${s.type ? ` · ${s.type}` : ''}`,
              url: String(s.url),
              type: String(s.url).includes('.m3u8') ? 'hls' : 'mp4',
              referer: 'https://playhydrax.com/',
            };
          });
      }),
    );

    for (const r of results) {
      if (r.status === 'fulfilled') out.push(...r.value);
    }
  } catch {
    /* ignore */
  }
  return out;
}

// 7. Watch Servers + Direct Stream Resolution (proxy links only, no iframes)
app.get('/api/watch/:episode_slug', async (req, res, next) => {
  const episodeSlug = req.params.episode_slug;
  try {
    const cacheKey = `watch:${episodeSlug}`;
    let data = getCached<any>(cacheKey);
    if (data === undefined) {
      const candidates = [
        `${BASE_URL}episode/${episodeSlug}/`,
        `${BASE_URL}movies/${episodeSlug}/`,
        `${BASE_URL}series/${episodeSlug}/`,
      ];

      let html = '';
      let pageUrl = candidates[0];
      for (const u of candidates) {
        const r = await fetchHttp(u);
        if (r.status === 200) {
          html = r.text;
          pageUrl = u;
          break;
        }
      }

      if (!html) throw new HttpError(404, `Episode '${episodeSlug}' not found`);

      const $ = cheerio.load(html);
      const rawEmbeds: Array<{ name: string; url: string }> = [];

      $('div[id^="options-"]').each((_, el) => {
        const $opt = $(el);
        const optionId = $opt.attr('id') || '';
        const iframe = $opt.find('iframe').first();
        const rawSrc = iframe.attr('src') || iframe.attr('data-src') || '';
        if (!rawSrc) return;

        const iframeUrl = normalizeUrl(rawSrc);
        const optNum = parseInt(optionId.replace('options-', ''), 10);
        const fallbackNum = Number.isNaN(optNum) ? 1 : optNum + 1;
        const tabName = $(`a[href="#${optionId}"] .server`).first().text().trim() || `Server ${fallbackNum}`;

        if (iframeUrl.includes('player.php?data=')) {
          const tracks = decodePlyrWrapper(iframeUrl);
          if (tracks.length > 0) {
            for (const t of tracks) {
              rawEmbeds.push({ name: `${tabName} (${t.name})`, url: t.url });
            }
            return;
          }
        }

        rawEmbeds.push({ name: tabName, url: iframeUrl });
      });

      const directStreams: any[] = [];
      const resolveTasks = rawEmbeds.map(async (s) => {
        if (s.url.includes('zephyr') || s.url.includes('ravok')) {
          const z = await resolveZypterStream(s.url);
          return z ? [z] : [];
        }
        if (s.url.includes('abyssplayer') || s.url.includes('abysssplayer') || s.url.includes('dub-player')) {
          return await resolveAbyssStreams(s.url, s.name);
        }
        if (s.url.includes('megaplay.buzz') || s.url.includes('vidwish.live') || s.url.includes('vidtube.site')) {
          const mp = await resolveMegaplayStream(s.url, s.name);
          return mp ? [mp] : [];
        }
        return [];
      });

      if (resolveTasks.length > 0) {
        const resolved = await Promise.allSettled(resolveTasks);
        for (const item of resolved) {
          if (item.status === 'fulfilled' && Array.isArray(item.value)) {
            for (const st of item.value) {
              if (st?.url && !directStreams.some((x) => x.url === st.url)) {
                directStreams.push(st);
              }
            }
          }
        }
      }

      data = {
        episode_slug: episodeSlug,
        url: pageUrl,
        directStreams,
      };
      setCached(cacheKey, data);
    }

    const proxyBase = `${req.protocol}://${req.get('host')}/api/proxy`;
    const proxiedServers = (data.directStreams || []).map((st: any) => {
      const refParam = st.referer ? `&referer=${encodeURIComponent(st.referer)}` : '';
      const proxyUrl = `${proxyBase}?url=${encodeURIComponent(st.url)}${refParam}`;
      return {
        name: st.server || 'Direct',
        url: proxyUrl,
        type: st.type || 'hls',
      };
    });

    return res.json({
      episode_slug: data.episode_slug,
      url: data.url,
      servers: proxiedServers,
      streams: proxiedServers,
    });
  } catch (err) {
    next(err);
  }
});

// Helper: generic embed extractor (Zypter/ZephyrFlick, player.php, or inline m3u8/mp4)
async function extractVideoFromEmbed(embedUrl: string) {
  if (embedUrl.includes('player.php?data=')) {
    const tracks = decodePlyrWrapper(embedUrl);
    return {
      embed_url: embedUrl,
      streams: tracks.map((t) => ({ server: t.name, url: t.url, type: 'iframe', referer: BASE_URL })),
    };
  }

  if (embedUrl.includes('zephyr') || embedUrl.includes('ravok')) {
    const zypter = await resolveZypterStream(embedUrl);
    if (zypter) {
      return { embed_url: embedUrl, streams: [zypter] };
    }
  }

  if (embedUrl.includes('abyssplayer') || embedUrl.includes('abysssplayer') || embedUrl.includes('dub-player')) {
    const abyss = await resolveAbyssStreams(embedUrl);
    if (abyss.length > 0) {
      return { embed_url: embedUrl, streams: abyss };
    }
  }

  if (embedUrl.includes('megaplay.buzz') || embedUrl.includes('vidwish.live') || embedUrl.includes('vidtube.site')) {
    const mp = await resolveMegaplayStream(embedUrl);
    if (mp) {
      return { embed_url: embedUrl, streams: [mp] };
    }
  }

  // Generic HTML fallback for .m3u8 / .mp4 sources
  const u = new URL(embedUrl);
  const origin = `${u.protocol}//${u.host}`;
  const r = await fetchHttp(embedUrl, {
    headers: { Referer: BASE_URL, Origin: origin },
    timeoutMs: 12000,
  });

  const streams: Array<{ server: string; url: string; type: string; referer: string }> = [];
  const seen = new Set<string>();
  const matches = r.text.matchAll(/(https?:\/\/[^\s"'<>\\]+\.(?:m3u8|mp4)[^\s"'<>\\]*)/gi);
  for (const m of matches) {
    const link = m[1];
    if (!seen.has(link)) {
      seen.add(link);
      streams.push({
        server: u.hostname,
        url: link,
        type: link.includes('.m3u8') ? 'hls' : 'mp4',
        referer: origin + '/',
      });
    }
  }

  return { embed_url: embedUrl, streams };
}

// 7b. Extract direct video URL from an embed/iframe URL
app.get('/api/extract', (req, res, next) => {
  const targetUrl = String(req.query.url || '').trim();
  if (!targetUrl) return res.status(422).json({ detail: "Query parameter 'url' is required" });
  return cachedHandler(`extract:${targetUrl}`, () => extractVideoFromEmbed(targetUrl), res, next);
});

// 7c. Stream / M3U8 CORS Proxy
async function handleProxy(req: Request, res: Response, next: NextFunction) {
  const targetUrl = String(req.query.url || '').trim();
  if (!targetUrl) return res.status(422).json({ detail: "Query parameter 'url' is required" });

  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return res.status(400).json({ detail: 'Invalid target URL' });
  }

  if (!['http:', 'https:'].includes(parsedTarget.protocol)) {
    return res.status(400).json({ detail: 'Only http/https URLs are supported' });
  }

  const referer = String(req.query.referer || `${parsedTarget.origin}/`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);

  try {
    const fetchHeaders: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
      Accept: '*/*',
      Referer: referer,
    };
    if (req.headers.range) {
      fetchHeaders.Range = String(req.headers.range);
    }

    const upstream = await fetch(targetUrl, {
      headers: fetchHeaders,
      signal: controller.signal,
      redirect: 'follow',
    });

    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');

    const isM3u8 =
      contentType.toLowerCase().includes('mpegurl') ||
      targetUrl.toLowerCase().includes('.m3u8');

    if (isM3u8) {
      const playlistText = await upstream.text();
      const baseForRel = new URL(upstream.url || targetUrl);
      const proxyPrefix = `${req.protocol}://${req.get('host')}${req.path}`;
      const refParam = `&referer=${encodeURIComponent(referer)}`;

      const rewritten = playlistText
        .split('\n')
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          if (trimmed.startsWith('#')) {
            return line.replace(/URI="([^"]+)"/gi, (_m, uri) => {
              const abs = new URL(uri, baseForRel).toString();
              return `URI="${proxyPrefix}?url=${encodeURIComponent(abs)}${refParam}"`;
            });
          }
          const abs = new URL(trimmed, baseForRel).toString();
          return `${proxyPrefix}?url=${encodeURIComponent(abs)}${refParam}`;
        })
        .join('\n');

      res.status(upstream.status).type('application/vnd.apple.mpegurl').send(rewritten);
      return;
    }

    res.status(upstream.status);
    res.setHeader('Content-Type', contentType);
    const contentRange = upstream.headers.get('content-range');
    const contentLength = upstream.headers.get('content-length');
    const acceptRanges = upstream.headers.get('accept-ranges');
    if (contentRange) res.setHeader('Content-Range', contentRange);
    if (contentLength) res.setHeader('Content-Length', contentLength);
    if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);

    if (upstream.body) {
      Readable.fromWeb(upstream.body as any).pipe(res);
    } else {
      res.end();
    }
  } catch (err) {
    next(err);
  } finally {
    clearTimeout(timer);
  }
}

app.get('/api/proxy', handleProxy);
app.get('/m3u8-proxy', handleProxy);

// 8. Instant Search
app.get('/api/search/instant', (req, res, next) => {
  const query = String(req.query.query || '');
  if (!query) return res.status(422).json({ detail: "Query parameter 'query' is required" });

  return cachedHandler(`search:instant:${query}`, async () => {
    const r = await fetchHttp(`${BASE_URL}?s=${encodeURIComponent(query)}`);
    if (r.status !== 200) throw new HttpError(r.status, 'Failed to run instant search');

    const $ = cheerio.load(r.text);
    const results = parseTorofilmCardList($, $('article.post'), false);
    return {
      results,
      total: results.length,
    };
  }, res, next);
});

// 9. Advanced Search (supports genre[] & keyword q)
function toStringArray(val: unknown): string[] {
  if (!val) return [];
  if (Array.isArray(val)) return val.map(String).filter(Boolean);
  return String(val) ? [String(val)] : [];
}

app.get('/api/search/advanced', (req, res, next) => {
  const q = String(req.query.q || '');
  const genres = toStringArray(req.query['genre[]'] ?? req.query.genre);
  const page = parseInt(String(req.query.page || '1'), 10) || 1;

  const key = JSON.stringify({ q, genres, page });
  return cachedHandler(`search:adv:${key}`, async () => {
    let url = '';
    if (genres.length > 0 && !q) {
      const g = encodeURIComponent(genres[0]);
      url = page > 1 ? `${BASE_URL}category/genre/${g}/page/${page}/` : `${BASE_URL}category/genre/${g}/`;
    } else if (q) {
      url = page > 1 ? `${BASE_URL}page/${page}/?s=${encodeURIComponent(q)}` : `${BASE_URL}?s=${encodeURIComponent(q)}`;
    } else {
      url = page > 1 ? `${BASE_URL}series/page/${page}/` : `${BASE_URL}series/`;
    }

    const r = await fetchHttp(url);
    if (r.status === 404) {
      return { results: [], max_pages: 1, current_page: page };
    }
    if (r.status !== 200) throw new HttpError(r.status, 'Failed to fetch advanced search');

    const $ = cheerio.load(r.text);
    const results = parseTorofilmCardList($, $('article.post'));
    const maxPages = parseMaxPages($);

    return {
      results,
      max_pages: maxPages,
      current_page: page,
    };
  }, res, next);
});

// 10. Random Anime
app.get('/api/random', async (_req, res, next) => {
  try {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const selectedLetter = letters[Math.floor(Math.random() * letters.length)];
    let data = await fetchAzList(selectedLetter, 1);
    let results = data.results || [];
    if (results.length === 0) {
      data = await fetchAzList('A', 1);
      results = data.results || [];
    }
    if (results.length === 0) {
      throw new HttpError(504, 'No anime found in A-Z listings');
    }
    const randomItem = results[Math.floor(Math.random() * results.length)];
    return res.json({
      title: randomItem.title_en || randomItem.title_jp,
      slug: randomItem.slug,
      poster: randomItem.poster,
    });
  } catch (err) {
    next(err);
  }
});

// Error handler preserving HttpError status codes
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ detail: err.message });
  }
  return res.status(500).json({ detail: err?.message || 'Internal Server Error' });
});

const port = parseInt(process.env.PORT || '8000', 10);
app.listen(port, '0.0.0.0', () => {
  console.log(`API running at http://0.0.0.0:${port}`);
});
