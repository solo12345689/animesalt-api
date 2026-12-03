import { ProxyAgent, fetch as undiciFetch } from 'undici';

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

const MAX_POOL_SIZE = 5;
const POOL_TTL_MS = 15 * 60 * 1000;
const TARGET_CHECK_URL = 'https://animesalt.cx/';

interface ProxyEntry {
  url: string;
  agent: ProxyAgent;
}

let proxyPool: ProxyEntry[] = [];
let activeProxyIndex = 0;
let poolExpiresAt = 0;
let refreshPromise: Promise<ProxyEntry[]> | null = null;
let forceProxyMode = process.env.USE_FREE_PROXIES === 'true';

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface HttpResponse {
  status: number;
  ok: boolean;
  text: string;
  json<T = any>(): T;
}

export interface HttpRequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  params?: Record<string, string>;
  form?: Record<string, string | string[]>;
  timeoutMs?: number;
  retries?: number;
}

function originOf(url: string): string {
  return new URL(url).origin;
}

function buildUrl(rawUrl: string, params?: Record<string, string>): string {
  if (!params) return rawUrl;
  const u = new URL(rawUrl);
  for (const [k, v] of Object.entries(params)) {
    u.searchParams.set(k, v);
  }
  return u.toString();
}

function buildFormBody(form: Record<string, string | string[]>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) {
    if (Array.isArray(v)) {
      for (const item of v) sp.append(k, item);
    } else {
      sp.append(k, v);
    }
  }
  return sp.toString();
}

async function fetchCandidateProxyUrls(): Promise<string[]> {
  const candidates = new Set<string>();

  const sources = [
    async () => {
      const r = await fetch(
        'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=5000&ssl=yes&anonymity=elite,anonymous',
        { signal: AbortSignal.timeout(8000) },
      );
      if (!r.ok) return;
      const text = await r.text();
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(trimmed)) {
          candidates.add(`http://${trimmed}`);
        }
      }
    },
    async () => {
      const r = await fetch(
        'https://proxylist.geonode.com/api/proxy-list?limit=40&page=1&sort_by=lastChecked&sort_type=desc&protocols=http%2Chttps',
        { signal: AbortSignal.timeout(8000) },
      );
      if (!r.ok) return;
      const json = (await r.json()) as any;
      for (const item of json?.data || []) {
        if (item?.ip && item?.port) {
          candidates.add(`http://${item.ip}:${item.port}`);
        }
      }
    },
    async () => {
      const r = await fetch('https://www.proxy-list.download/api/v1/get?type=https', {
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) return;
      const text = await r.text();
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(trimmed)) {
          candidates.add(`http://${trimmed}`);
        }
      }
    },
  ];

  await Promise.allSettled(sources.map((fn) => fn()));
  return Array.from(candidates);
}

async function testProxy(proxyUrl: string): Promise<ProxyEntry | null> {
  const agent = new ProxyAgent(proxyUrl);
  try {
    const res = await undiciFetch(TARGET_CHECK_URL, {
      dispatcher: agent,
      headers: {
        'User-Agent': DEFAULT_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(4000),
    });
    if (res.status === 200) {
      return { url: proxyUrl, agent };
    }
  } catch {
    /* dead or blocked proxy */
  }
  agent.close().catch(() => {});
  return null;
}

export async function refreshProxyPool(force = false): Promise<ProxyEntry[]> {
  if (!force && proxyPool.length > 0 && Date.now() < poolExpiresAt) {
    return proxyPool;
  }
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    const candidates = await fetchCandidateProxyUrls();
    const working: ProxyEntry[] = [];
    const batchSize = 30;

    for (let i = 0; i < Math.min(candidates.length, 90) && working.length < MAX_POOL_SIZE; i += batchSize) {
      const batch = candidates.slice(i, i + batchSize);
      const results = await Promise.allSettled(batch.map((u) => testProxy(u)));
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value && working.length < MAX_POOL_SIZE) {
          working.push(r.value);
        }
      }
    }

    for (const old of proxyPool) {
      old.agent.close().catch(() => {});
    }
    proxyPool = working;
    activeProxyIndex = 0;
    poolExpiresAt = Date.now() + POOL_TTL_MS;
    console.log(`[proxy-pool] Loaded ${working.length}/${MAX_POOL_SIZE} working proxies:`, working.map((p) => p.url));
    return proxyPool;
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

function getActiveProxy(): ProxyEntry | null {
  if (proxyPool.length === 0 || Date.now() >= poolExpiresAt) return null;
  return proxyPool[activeProxyIndex % proxyPool.length];
}

function rotateProxy(): ProxyEntry | null {
  if (proxyPool.length <= 1) return getActiveProxy();
  activeProxyIndex = (activeProxyIndex + 1) % proxyPool.length;
  return proxyPool[activeProxyIndex];
}

async function doRequest(
  url: string,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  body: string | undefined,
  timeoutMs: number,
  dispatcher?: ProxyAgent,
): Promise<HttpResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await undiciFetch(url, {
      method,
      headers,
      body,
      dispatcher,
      signal: controller.signal,
      redirect: 'follow',
    });
    const text = await res.text();
    return {
      status: res.status,
      ok: res.ok,
      text,
      json<T = any>() {
        return JSON.parse(text) as T;
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchHttp(rawUrl: string, options: HttpRequestOptions = {}): Promise<HttpResponse> {
  const targetUrl = buildUrl(rawUrl, options.params);
  const relayBase = (process.env.FETCH_PROXY_URL || '').trim();
  const method = options.method || 'GET';

  const headers: Record<string, string> = {
    'User-Agent': DEFAULT_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: originOf(targetUrl) + '/',
    ...options.headers,
  };

  let body: string | undefined;
  if (options.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
    body = buildFormBody(options.form);
  }

  const timeoutMs = options.timeoutMs ?? 20000;

  // 1. If not in proxy-pool mode yet, try direct (or FETCH_PROXY_URL if set)
  if (!forceProxyMode) {
    const directUrl = relayBase ? `${relayBase}${encodeURIComponent(targetUrl)}` : targetUrl;
    try {
      const directRes = await doRequest(directUrl, method, headers, body, timeoutMs);
      if (directRes.status !== 403 && directRes.status !== 429) {
        return directRes;
      }
      // Blocked (403/429) -> switch to 5-IP free proxy pool
      forceProxyMode = true;
    } catch {
      if (!relayBase) {
        // Direct network error -> try proxy pool
      }
    }
  }

  // 2. Use 1 active proxy from the 5-proxy pool, rotating on failure or 403
  let pool = await refreshProxyPool(false);
  if (pool.length === 0) {
    // Retry direct if no working proxies were found
    const fallbackUrl = relayBase ? `${relayBase}${encodeURIComponent(targetUrl)}` : targetUrl;
    return await doRequest(fallbackUrl, method, headers, body, timeoutMs);
  }

  const attempts = Math.min(pool.length, MAX_POOL_SIZE);
  let lastResponse: HttpResponse | null = null;
  let lastError: unknown;

  for (let i = 0; i < attempts; i++) {
    const proxy = getActiveProxy();
    if (!proxy) break;
    try {
      const res = await doRequest(targetUrl, method, headers, body, Math.min(timeoutMs, 10000), proxy.agent);
      if (res.status !== 403 && res.status !== 429) {
        return res;
      }
      lastResponse = res;
      rotateProxy();
    } catch (err) {
      lastError = err;
      rotateProxy();
    }
  }

  // All 5 proxies failed/blocked -> refresh pool once and try the first new proxy
  pool = await refreshProxyPool(true);
  if (pool.length > 0) {
    const proxy = getActiveProxy()!;
    try {
      return await doRequest(targetUrl, method, headers, body, Math.min(timeoutMs, 10000), proxy.agent);
    } catch (err) {
      lastError = err;
    }
  }

  if (lastResponse) return lastResponse;
  throw lastError || new HttpError(502, 'All proxies failed');
}
