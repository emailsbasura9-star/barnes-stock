// Stores a browser's Web Push subscription so restock alerts can be sent to it.
// Subscriptions are kept (deduped by endpoint) in the "watch" blob store.
import { getStore } from "@netlify/blobs";

export default async (req) => {
  let sub = {};
  try { sub = await req.json(); } catch (e) {}
  if (!sub || !sub.endpoint) {
    return new Response(JSON.stringify({ ok: false, error: "bad subscription" }), { status: 400, headers: { "content-type": "application/json" } });
  }
  const store = getStore("watch");
  let subs;
  try { subs = (await store.get("push-subs", { type: "json", consistency: "strong" })) || []; } catch (e) { subs = []; }
  const next = subs.filter((s) => s.endpoint !== sub.endpoint);
  next.push(sub);
  await store.setJSON("push-subs", next);
  return new Response(JSON.stringify({ ok: true, count: next.length }), { headers: { "content-type": "application/json" } });
};
