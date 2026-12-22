// Small shared helpers for the serverless checks.

// fetch() with a hard timeout. Serverless functions have a short wall-clock
// budget, so one slow or hung store must not be allowed to stall a whole run.
// Behaves like fetch(): returns the Response, or throws on timeout/network error
// (an aborted request throws, which callers already treat as "couldn't read").
export async function fetchWithTimeout(url, opts = {}, ms = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Run an async fn over items with at most `limit` in flight at once — faster
// than one-at-a-time, gentler on the target site than firing everything at
// once (which can trip rate limits / Cloudflare). Results keep input order.
export async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = Math.min(limit, items.length) || 0;
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}