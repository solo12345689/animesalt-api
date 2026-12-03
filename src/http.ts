const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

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

export async function fetchHttp(rawUrl: string, options: HttpRequestOptions = {}): Promise<HttpResponse> {
  const targetUrl = buildUrl(rawUrl, options.params);
  const relayBase = (process.env.FETCH_PROXY_URL || '').trim();
  const url = relayBase ? `${relayBase}${encodeURIComponent(targetUrl)}` : targetUrl;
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

  const maxRetries = options.retries ?? 1;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20000);
    try {
      const res = await fetch(url, {
        method: options.method || 'GET',
        headers,
        body,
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
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError;
}
