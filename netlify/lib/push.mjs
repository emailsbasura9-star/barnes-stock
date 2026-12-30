// Web Push sender. Fires a phone/desktop notification to every stored
// subscription when something restocks. Fully guarded: if the web-push library
// isn't installed, the VAPID key isn't set, or there are no subscribers, it just
// no-ops — so it can never break the stock check itself.

export const VAPID_PUBLIC =
  "BPpCxFekqdI6n1AYnnRF8lYXvM077WqcyphOPF6V3E6lT-jSqZA07_oqnyXoqwWIUBQfmblZf1SetX9aQuu9P0A";

export async function sendPush(restocks, store) {
  const priv = process.env.VAPID_PRIVATE_KEY;
  if (!priv || !restocks || !restocks.length || !store) return;

  let webpush;
  try { webpush = (await import("web-push")).default; } catch (e) { return; }  // library not installed → skip

  let subs;
  try { subs = (await store.get("push-subs", { type: "json", consistency: "strong" })) || []; } catch (e) { return; }
  if (!subs.length) return;

  try { webpush.setVapidDetails(process.env.VAPID_SUBJECT || "mailto:mfaigenbaum@gmail.com", VAPID_PUBLIC, priv); }
  catch (e) { return; }

  const title = restocks.length === 1
    ? restocks[0].label + " — back in stock"
    : restocks.length + " items back in stock";
  const body = restocks.map((r) => r.label + " (" + r.size + ")").slice(0, 5).join(", ");
  const payload = JSON.stringify({ title, body, url: (restocks[0] && restocks[0].url) || "/" });

  const dead = [];
  await Promise.all(subs.map((s) =>
    webpush.sendNotification(s, payload).catch((err) => {
      const sc = err && err.statusCode;
      if (sc === 404 || sc === 410) dead.push(s.endpoint);   // subscription gone
    })
  ));
  if (dead.length) {
    try { await store.setJSON("push-subs", subs.filter((s) => !dead.includes(s.endpoint))); } catch (e) {}
  }
}
