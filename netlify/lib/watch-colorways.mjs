// Given a pasted product URL, returns its sibling colorways (when detectable)
// so the page can let you pick which colors to track before picking sizes.
import { colorways } from "../lib/watchlist.mjs";

export default async (req) => {
  let body = {};
  try { body = await req.json(); } catch (e) {}
  const result = await colorways(body.url);
  return new Response(JSON.stringify(result), { headers: { "content-type": "application/json" } });
};
