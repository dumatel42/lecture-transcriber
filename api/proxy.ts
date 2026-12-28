export const config = {
  runtime: 'edge',
  regions: ['fra1'], // Frankfurt, Germany (EU Central - 100% authorized for Google Gemini)
};

// Whitelist allowed target hosts to prevent open proxy abuse
const ALLOWED_HOSTS = [
  'generativelanguage.googleapis.com'
];

function isAllowedHost(host: string): boolean {
  const h = host.toLowerCase();
  return ALLOWED_HOSTS.includes(h) || h.endsWith('.googleapis.com');
}

function isAllowedOrigin(req: Request, reqOrigin: string): boolean {
  const headerOrigin = req.headers.get('origin') || '';
  const referer = req.headers.get('referer') || '';
  const candidate = headerOrigin || referer;
  if (!candidate) return true; // Direct same-origin or server checks without Origin/Referer header
  try {
    const host = new URL(candidate).host.toLowerCase();
    const selfHost = new URL(reqOrigin).host.toLowerCase();
    if (host === selfHost) return true;
    if (host === 'lecture-transcriber-eta.vercel.app') return true;
    if (host.startsWith('lecture-transcriber-') && host.endsWith('.vercel.app')) return true;
    if (host.startsWith('localhost:') || host.startsWith('127.0.0.1:')) return true;
    return false;
  } catch {
    return false;
  }
}

function getServerKeyPool(): string[] {
  const raw = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_1,
    process.env.GEMINI_API_KEY_2,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
  return Array.from(new Set(raw));
}

function stripKeyParam(urlStr: string, secrets: string[]): string {
  let cleaned = urlStr;
  try {
    const u = new URL(urlStr);
    u.searchParams.delete('key');
    cleaned = u.toString();
  } catch {
    // fallback to simple replacement below
  }
  for (const s of secrets) {
    if (s) cleaned = cleaned.split(s).join('[REDACTED]');
  }
  return cleaned;
}

export default async function handler(req: Request): Promise<Response> {
  // 1. Handle CORS Preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': req.headers.get('origin') || '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Expose-Headers': '*',
        'Access-Control-Max-Age': '86400',
      }
    });
  }

  try {
    const reqUrl = new URL(req.url);
    const serverKeys = getServerKeyPool();

    // Health check endpoint (never exposes any key value!)
    if (reqUrl.searchParams.get('health') === '1') {
      return new Response(
        JSON.stringify({ ok: true, serverKeyConfigured: serverKeys.length > 0 }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store'
          }
        }
      );
    }

    const useServerKey = reqUrl.searchParams.get('serverKey') === '1';
    if (useServerKey && !isAllowedOrigin(req, reqUrl.origin)) {
      return new Response(JSON.stringify({ error: 'Origin not allowed.' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const targetUrlParam = reqUrl.searchParams.get('url');

    if (!targetUrlParam) {
      return new Response(JSON.stringify({ error: 'Missing "url" parameter for proxy gateway.' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    let parsedTarget: URL;
    try {
      parsedTarget = new URL(targetUrlParam);
    } catch {
      return new Response(JSON.stringify({ error: 'Invalid "url" parameter provided.' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (!isAllowedHost(parsedTarget.host)) {
      return new Response(JSON.stringify({ error: `Host ${parsedTarget.host} is not allowed.` }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // Inject server-side key strictly inside the Edge runtime (never returned to client)
    if (useServerKey) {
      if (serverKeys.length === 0) {
        return new Response(JSON.stringify({ error: 'Server API key is not configured.' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      parsedTarget.searchParams.set('key', serverKeys[0]);
    }

    // 2. Prepare headers for forwarding to Google
    const forwardHeaders = new Headers();
    req.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      // Skip hop-by-hop and client geo headers to protect European routing
      if ([
        'host', 'connection', 'content-length', 'transfer-encoding',
        'x-forwarded-for', 'x-real-ip', 'x-vercel-ip-country',
        'x-vercel-ip-country-region', 'x-vercel-ip-city', 'x-vercel-ip-timezone',
        'x-vercel-ip-as-number', 'x-vercel-ip-continent'
      ].includes(lower)) {
        return;
      }
      forwardHeaders.set(key, val);
    });

    // Explicitly set host to target Google API host
    forwardHeaders.set('host', parsedTarget.host);

    // 3. Forward request to Google
    const method = req.method.toUpperCase();
    const hasBody = !['GET', 'HEAD'].includes(method);

    const fetchInit: any = {
      method,
      headers: forwardHeaders,
      body: hasBody ? req.body : undefined,
      redirect: 'follow',
      duplex: 'half'
    };

    const googleResp = await fetch(parsedTarget.toString(), fetchInit);

    // 4. Build response headers to return to client
    const responseHeaders = new Headers();
    googleResp.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (['content-encoding', 'transfer-encoding', 'connection'].includes(lower)) {
        return;
      }
      responseHeaders.set(key, val);
    });

    // Strip any echoed key from resumable upload URL; let browser upload raw bytes directly to Google's opaque upload_id URL
    const uploadUrlHeader = googleResp.headers.get('x-goog-upload-url');
    if (uploadUrlHeader && useServerKey) {
      responseHeaders.set('x-goog-upload-url', stripKeyParam(uploadUrlHeader, serverKeys));
    }

    const allowOrigin = req.headers.get('origin') || reqUrl.origin;
    responseHeaders.set('Access-Control-Allow-Origin', allowOrigin);
    responseHeaders.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD');
    responseHeaders.set('Access-Control-Allow-Headers', '*');
    responseHeaders.set('Access-Control-Expose-Headers', 'x-goog-upload-url, x-goog-upload-status, x-goog-upload-chunk-granularity, x-goog-upload-size-received');

    // Never leak server key inside non-OK error text
    if (useServerKey && !googleResp.ok) {
      const rawErr = await googleResp.text();
      return new Response(stripKeyParam(rawErr, serverKeys), {
        status: googleResp.status,
        statusText: googleResp.statusText,
        headers: responseHeaders
      });
    }

    // 5. Return streamed response to client
    return new Response(googleResp.body, {
      status: googleResp.status,
      statusText: googleResp.statusText,
      headers: responseHeaders
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ error: 'Proxy Gateway Error', message: err.message }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' }
    });
  }
}
