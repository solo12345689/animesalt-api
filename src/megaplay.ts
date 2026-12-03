import crypto from 'node:crypto';
import * as vm from 'node:vm';
import { fetchHttp } from './http.ts';

function decodeScriptString(value: string): string {
  return value.replace(
    /\\u([\dA-Fa-f]{4})|\\x([\dA-Fa-f]{2})|\\([\\'"bnfrtv0])/g,
    (_, unicode, hex, escaped) => {
      if (unicode) return String.fromCharCode(Number.parseInt(unicode, 16));
      if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
      return (
        ({ b: '\b', n: '\n', f: '\f', r: '\r', t: '\t', v: '\v', 0: '\0' } as Record<string, string>)[
          escaped
        ] ?? escaped
      );
    },
  );
}

function getScriptStrings(script: string): string[] {
  const strings: string[] = [];
  let index = 0;
  let previous = '';
  while (index < script.length) {
    const char = script[index];
    if (char === '/' && script[index + 1] === '/') {
      index = script.indexOf('\n', index + 2);
      if (index < 0) break;
      continue;
    }
    if (char === '/' && script[index + 1] === '*') {
      index = script.indexOf('*/', index + 2);
      if (index < 0) break;
      index += 2;
      continue;
    }
    if (char === '/' && /[=(:,[!&|?{};]/.test(previous)) {
      index++;
      let inClass = false;
      while (index < script.length) {
        if (script[index] === '\\') {
          index += 2;
          continue;
        }
        if (script[index] === '[') inClass = true;
        if (script[index] === ']') inClass = false;
        if (script[index] === '/' && !inClass) {
          index++;
          while (/[a-z]/i.test(script[index] ?? '')) index++;
          break;
        }
        index++;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      let value = '';
      index++;
      while (index < script.length && script[index] !== quote) {
        if (script[index] === '\\' && index + 1 < script.length) value += script[index++];
        value += script[index++];
      }
      strings.push(decodeScriptString(value));
      index++;
      continue;
    }
    if (char === '`') {
      index++;
      while (index < script.length && script[index] !== '`') index += script[index] === '\\' ? 2 : 1;
      index++;
      continue;
    }
    if (!/\s/.test(char)) previous = char;
    index++;
  }
  return [...new Set(strings)];
}

function decryptMegaPlaySource(value: string | undefined | null, script: string): string | null {
  if (!value) return null;
  const encrypted = Buffer.from(value, 'base64url');
  if (!encrypted.length || encrypted.length % 16) return null;
  const values = getScriptStrings(script).filter(
    (item) => Buffer.byteLength(item) > 0 && Buffer.byteLength(item) <= 32,
  );
  const ivs = values.filter((item) => Buffer.byteLength(item) === 16);
  for (const keyValue of values) {
    const key = Buffer.alloc(32);
    Buffer.from(keyValue).copy(key);
    for (const ivValue of ivs) {
      try {
        const decipher = crypto.createDecipheriv('aes-256-cbc', key, Buffer.from(ivValue));
        const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
        const data = JSON.parse(decrypted.toString('utf8'));
        const source = data?.file ?? data?.url ?? data?.sources?.file ?? data?.sources?.[0]?.file;
        if (typeof source === 'string' && source) return source;
      } catch {
        // try next key/IV
      }
    }
  }
  return null;
}

function getMegaPlaySigningKey(script: string): string | null {
  const objectName = script.match(/\blet\s+([A-Za-z_$][\w$]*)\s*;\s*!\s*function\s*\(\)\s*\{/i)?.[1];
  const entry = script.match(/\bconst\s+[A-Za-z_$][\w$]*\s*=\s*new URLSearchParams\b/);
  if (!objectName || !entry) return null;

  const encoderIndex = script.indexOf('new TextEncoder();return');
  if (encoderIndex < 0) return null;

  const keyVar = script
    .slice(encoderIndex, encoderIndex + 1600)
    .match(/new TextEncoder\(\);return[\s\S]{0,1200}?\]\(([A-Za-z_$][\w$]*)\),\{/i)?.[1];
  if (!keyVar) return null;

  const keyExpression = script.match(
    new RegExp(`(?:const|let|var)\\s+${keyVar}\\s*=\\s*(${objectName}\\.[A-Za-z_$][\\w$]*\\(\\d+\\))`),
  )?.[1];
  if (!keyExpression) return null;

  try {
    const context: any = { console, decodeURI, encodeURI, Math, String, Array, Object, RegExp, Error, SyntaxError };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(`${script.slice(0, entry.index)};globalThis.__megaPlaySigningKey=${keyExpression};`, context, {
      timeout: 5000,
    });
    return typeof context.__megaPlaySigningKey === 'string' ? context.__megaPlaySigningKey : null;
  } catch {
    return null;
  }
}

function signMegaPlayUrl(value: string | null, signingKey: string | null): string | null {
  if (!value || !signingKey || /[?&]token=/i.test(value)) return value;
  const match = String(value).match(/\/([a-f0-9]{32})\/([a-f0-9]{32})\//i);
  if (!match) return value;

  const pathKey = `${match[1].toLowerCase()}/${match[2].toLowerCase()}`;
  const payload = `${Math.floor(Date.now() / 1000) + 90}|${pathKey}`;
  const signature = crypto.createHmac('sha256', signingKey).update(payload).digest('base64url');
  const token = `${Buffer.from(payload).toString('base64url')}.${signature}`;
  const endpoint = new URL(value);
  endpoint.searchParams.set('token', token);
  return endpoint.href;
}

export async function resolveMegaplayStream(
  embedUrl: string,
  label = 'MegaPlay',
): Promise<{ server: string; url: string; type: string; referer: string } | null> {
  try {
    const normalized = embedUrl
      .replace('vidwish.live', 'megaplay.buzz')
      .replace('megacloud.bloggy.click', 'megaplay.buzz');
    const host = new URL(normalized).host;
    const referer = `https://${host}/`;

    const pageRes = await fetchHttp(normalized, { headers: { Referer: referer }, timeoutMs: 10000 });
    if (pageRes.status !== 200) return null;

    const id = pageRes.text.match(/<title>File ([0-9]+)/)?.[1];
    if (!id) return null;

    const srcRes = await fetchHttp(`https://${host}/stream/getSources?id=${id}`, {
      headers: { Referer: referer, 'X-Requested-With': 'XMLHttpRequest' },
      timeoutMs: 10000,
    });
    if (srcRes.status !== 200) return null;

    const data = srcRes.json<any>();
    let m3u8: string | null | undefined = data?.sources?.file;

    if (!m3u8 && data?.enc) {
      const origin = `https://${host}/`;
      const scriptUrls = [...pageRes.text.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map(
        (m) => new URL(m[1], origin).href,
      );
      const contents = await Promise.all(
        scriptUrls.map((u) =>
          fetchHttp(u, { headers: { Referer: referer }, timeoutMs: 8000 })
            .then((r) => (r.status === 200 ? r.text : null))
            .catch(() => null),
        ),
      );
      const script =
        contents.find((v): v is string => typeof v === 'string' && /getSources/i.test(v) && /AES-CBC/i.test(v)) ??
        null;
      const signingScript =
        contents.find(
          (v): v is string => typeof v === 'string' && v.includes('[a-f0-9]{32}') && v.includes('token='),
        ) ?? null;

      if (script) {
        const decrypted = decryptMegaPlaySource(data.enc, script);
        if (decrypted) {
          const signingKey = signingScript ? getMegaPlaySigningKey(signingScript) : null;
          m3u8 = signMegaPlayUrl(decrypted, signingKey) ?? decrypted;
        }
      }
    }

    if (!m3u8) return null;
    const trackLabel = normalized.endsWith('/dub') ? `${label} (Dub)` : normalized.endsWith('/sub') ? `${label} (Sub)` : label;
    return {
      server: trackLabel,
      url: m3u8,
      type: m3u8.includes('.m3u8') ? 'hls' : 'mp4',
      referer,
    };
  } catch {
    return null;
  }
}
