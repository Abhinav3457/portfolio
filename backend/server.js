'use strict';

const express = require('express');
const path = require('path');
const cors = require('cors');

// ─────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────
const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const FRONTEND_PATH = path.join(__dirname, '../frontend');
const LEETCODE_USERNAME = process.env.LEETCODE_USERNAME || 'Abhinnav91';

// Hosts the site-check and Lighthouse endpoints may query. Without this list
// those endpoints would fetch any URL a visitor passes in (SSRF), including
// internal addresses on the hosting provider's network.
const ALLOWED_CHECK_HOSTS = new Set(
  (process.env.ALLOWED_CHECK_HOSTS ||
    'devtool-sxvb.onrender.com,devmind-s3v2.onrender.com,stock-valuation-1.onrender.com')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
);

// Comma-separated list of origins allowed to call the API cross-origin.
// Unset = allow all (the frontend is served from this same server anyway).
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const TTL = {
  siteCheck: 60 * 1000, // 1 minute
  leetcode: 6 * 60 * 60 * 1000, // 6 hours
  lighthouse: 24 * 60 * 60 * 1000 // 24 hours
};

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

/**
 * Small TTL cache that also de-duplicates concurrent requests for the same key
 * and can fall back to stale data when the upstream fails.
 */
function createCache(ttlMs, maxEntries = 100) {
  const store = new Map(); // key -> { data, ts }
  const inflight = new Map(); // key -> Promise

  async function get(key, loader) {
    const hit = store.get(key);
    const now = Date.now();
    if (hit && now - hit.ts < ttlMs) return { data: hit.data, cached: true };

    if (inflight.has(key)) return inflight.get(key);

    const p = (async () => {
      try {
        const data = await loader();
        if (store.size >= maxEntries && !store.has(key)) {
          store.delete(store.keys().next().value); // evict oldest
        }
        store.set(key, { data, ts: Date.now() });
        return { data, cached: false };
      } catch (err) {
        if (hit) return { data: hit.data, cached: true, stale: true };
        throw err;
      } finally {
        inflight.delete(key);
      }
    })();

    inflight.set(key, p);
    return p;
  }

  return { get };
}

/** fetch() with a hard timeout. */
async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Parse and validate a user-supplied URL against the host allowlist. */
function parseAllowedUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) {
    return { error: 'Missing or invalid url query parameter' };
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { error: 'Invalid URL' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { error: 'Only http(s) URLs are supported' };
  }
  if (u.username || u.password) {
    return { error: 'Credentials in URL are not allowed' };
  }
  if (!ALLOWED_CHECK_HOSTS.has(u.hostname.toLowerCase())) {
    return { error: 'Host not allowed', status: 403 };
  }
  u.hash = '';
  // Normalize so "https://x.com" and "https://x.com/" share a cache entry.
  const normalized = u.toString().replace(/\/+$/, '');
  return { url: normalized };
}

function formatUptime(totalSeconds) {
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

/** Wrap async route handlers so rejections reach the error middleware (Express 5 does this too, but explicit is clearer). */
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Very small fixed-window rate limiter keyed by client IP. */
function rateLimit({ windowMs, max }) {
  const hits = new Map(); // ip -> { count, reset }
  setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of hits) if (entry.reset <= now) hits.delete(ip);
  }, windowMs).unref();

  return (req, res, next) => {
    const now = Date.now();
    const ip = req.ip || 'unknown';
    let entry = hits.get(ip);
    if (!entry || entry.reset <= now) {
      entry = { count: 0, reset: now + windowMs };
      hits.set(ip, entry);
    }
    entry.count++;
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - entry.count)));
    if (entry.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.reset - now) / 1000)));
      return res.status(429).json({ error: 'Too many requests, please slow down' });
    }
    next();
  };
}

// ─────────────────────────────────────────────────────────────
// App
// ─────────────────────────────────────────────────────────────
const app = express();
const SERVER_START_TIME = Date.now();

app.disable('x-powered-by');
// Behind Render/Vercel/etc. there is one proxy hop; needed for a correct req.ip.
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));

// Basic security headers (no extra dependency needed).
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (IS_PROD) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
});

// Lightweight request logging for API calls.
app.use('/api', (req, res, next) => {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${ms.toFixed(1)}ms`);
  });
  next();
});

app.use(
  '/api',
  cors({
    origin: ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS : true,
    methods: ['GET']
  })
);
app.use('/api', rateLimit({ windowMs: 60 * 1000, max: 60 }));
app.use(express.json({ limit: '10kb' }));

// Static frontend. Assets get a short browser cache; HTML is always revalidated
// so new deploys show up immediately.
app.use(
  express.static(FRONTEND_PATH, {
    maxAge: IS_PROD ? '7d' : 0,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    }
  })
);

// ─────────────────────────────────────────────────────────────
// API routes
// ─────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  const now = Date.now();
  const uptimeMs = now - SERVER_START_TIME;
  res.set('Cache-Control', 'no-store').json({
    status: 'ok',
    timestamp: now,
    uptime: uptimeMs,
    uptimeHuman: formatUptime(Math.floor(uptimeMs / 1000)),
    startTime: SERVER_START_TIME
  });
});

// Check whether one of the project demo sites is reachable.
const siteCache = createCache(TTL.siteCheck);

app.get(
  '/api/check-site',
  asyncHandler(async (req, res) => {
    const parsed = parseAllowedUrl(req.query.url);
    if (parsed.error) return res.status(parsed.status || 400).json({ error: parsed.error });
    const url = parsed.url;

    const { data, cached } = await siteCache.get(url, async () => {
      const start = Date.now();
      try {
        let response = await fetchWithTimeout(
          url,
          { method: 'HEAD', redirect: 'manual', headers: { 'User-Agent': 'Portfolio-Health-Checker/1.1' } },
          10000
        );
        // Some servers reject HEAD; retry with GET before declaring an error.
        if (response.status === 405 || response.status === 501) {
          response = await fetchWithTimeout(
            url,
            { method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'Portfolio-Health-Checker/1.1' } },
            10000
          );
          response.body?.cancel().catch(() => {});
        }
        const ok = response.status >= 200 && response.status < 400;
        return {
          url,
          status: ok ? 'online' : 'error',
          statusCode: response.status,
          responseTime: Date.now() - start
        };
      } catch (error) {
        return {
          url,
          status: 'offline',
          statusCode: null,
          responseTime: Date.now() - start,
          error: error.name === 'AbortError' ? 'timeout' : 'unreachable'
        };
      }
    });

    res.set('Cache-Control', 'public, max-age=30').json({ ...data, cached });
  })
);

// LeetCode solved-problem counts.
const leetcodeCache = createCache(TTL.leetcode, 1);

app.get(
  '/api/leetcode',
  asyncHandler(async (req, res) => {
    try {
      const { data, stale } = await leetcodeCache.get('stats', async () => {
        const response = await fetchWithTimeout(
          'https://leetcode.com/graphql',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Referer: 'https://leetcode.com',
              'User-Agent': 'Mozilla/5.0 (Portfolio-Stats/1.1)'
            },
            body: JSON.stringify({
              query: `query userProfileQuestions($username: String!) {
                matchedUser(username: $username) {
                  submitStatsGlobal { acSubmissionNum { difficulty count } }
                }
              }`,
              variables: { username: LEETCODE_USERNAME }
            })
          },
          10000
        );

        if (!response.ok) throw new Error(`LeetCode returned ${response.status}`);
        const json = await response.json();
        const nums = json?.data?.matchedUser?.submitStatsGlobal?.acSubmissionNum;
        if (!Array.isArray(nums)) throw new Error('Unexpected LeetCode response shape');

        const stats = { total: 0, easy: 0, medium: 0, hard: 0 };
        const keys = { All: 'total', Easy: 'easy', Medium: 'medium', Hard: 'hard' };
        for (const item of nums) {
          const k = keys[item.difficulty];
          if (k) stats[k] = Number(item.count) || 0;
        }
        return stats;
      });

      if (stale) res.set('X-Data-Stale', 'true');
      res.set('Cache-Control', 'public, max-age=3600').json(data);
    } catch (error) {
      console.error('Error fetching LeetCode stats:', error.message);
      res.status(502).json({ error: 'Failed to fetch LeetCode stats' });
    }
  })
);

// Lighthouse performance score via Google PageSpeed Insights v5.
const lighthouseCache = createCache(TTL.lighthouse, 50);
const VALID_STRATEGIES = new Set(['desktop', 'mobile']);

app.get(
  '/api/lighthouse',
  asyncHandler(async (req, res) => {
    const parsed = parseAllowedUrl(req.query.url);
    if (parsed.error) return res.status(parsed.status || 400).json({ error: parsed.error });

    const strategy = String(req.query.strategy || 'desktop').toLowerCase();
    if (!VALID_STRATEGIES.has(strategy)) {
      return res.status(400).json({ error: 'strategy must be "desktop" or "mobile"' });
    }

    const url = parsed.url;
    try {
      const { data, stale } = await lighthouseCache.get(`${url}::${strategy}`, async () => {
        const params = new URLSearchParams({ url, strategy, category: 'performance' });
        if (process.env.PAGESPEED_API_KEY) params.set('key', process.env.PAGESPEED_API_KEY);

        const response = await fetchWithTimeout(
          `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${params}`,
          { headers: { 'User-Agent': 'Portfolio-Lighthouse-Checker/1.1' } },
          60000
        );

        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          console.error('PageSpeed API error:', response.status, errText.slice(0, 500));
          throw new Error(`PageSpeed API returned ${response.status}`);
        }

        const json = await response.json();
        const perf = json?.lighthouseResult?.categories?.performance;
        if (!perf || typeof perf.score !== 'number') throw new Error('No performance score in response');

        const audits = json.lighthouseResult.audits || {};
        return {
          url,
          strategy,
          score: Math.round(perf.score * 100),
          metrics: {
            lcp: audits['largest-contentful-paint']?.displayValue || null,
            fid: audits['max-potential-fid']?.displayValue || null,
            cls: audits['cumulative-layout-shift']?.displayValue || null,
            tbt: audits['total-blocking-time']?.displayValue || null,
            si: audits['speed-index']?.displayValue || null
          },
          fetchedAt: Date.now()
        };
      });

      if (stale) res.set('X-Data-Stale', 'true');
      res.set('Cache-Control', 'public, max-age=3600').json(data);
    } catch (error) {
      console.error('Lighthouse fetch error:', error.message);
      res.status(502).json({ error: 'Failed to fetch Lighthouse score' });
    }
  })
);

// Unknown API route → JSON 404 (instead of falling through to HTML).
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Everything else → the single-page frontend.
app.get('/{*splat}', (req, res) => {
  res.sendFile(path.join(FRONTEND_PATH, 'index.html'));
});

// Central error handler: log details, never leak internals to clients.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  if (res.headersSent) return;
  const status = err.status || err.statusCode || 500;
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : err.message });
});

// ─────────────────────────────────────────────────────────────
// Start / shutdown
// ─────────────────────────────────────────────────────────────
const server = app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

function shutdown(signal) {
  console.log(`${signal} received, shutting down...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});
