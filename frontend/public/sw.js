// Minimal Service Worker for Convault PWA & Web Share Target.
// Security rule: NEVER cache API responses, attachments, or HTML offline — all user records stay strictly
// under server session control so sign-out or revocation takes effect immediately.

const SHARE_TTL_MS = 5 * 60 * 1000;
const pendingShares = new Map();

function removeExpiredShares() {
  const now = Date.now();
  for (const [id, share] of pendingShares) {
    if (now - share.createdAt >= SHARE_TTL_MS) pendingShares.delete(id);
  }
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "POST") return;
  const u = new URL(req.url);
  if (!u.pathname.endsWith("/share-target")) return;

  event.respondWith(
    (async () => {
      const scopePath = new URL(self.registration.scope).pathname.replace(/\/$/, "");
      let destination = `${scopePath}/#/share`;
      try {
        const form = await req.formData();
        const title = String(form.get("title") || "").trim();
        const text = String(form.get("text") || "").trim();
        const sharedUrl = String(form.get("url") || "").trim();
        const rawFiles = form.getAll("files");
        const files = rawFiles.filter((f) => f && typeof f === "object" && typeof f.arrayBuffer === "function");
        const id = crypto.randomUUID();
        removeExpiredShares();
        pendingShares.set(id, { title, text, url: sharedUrl, files, createdAt: Date.now() });
        destination += `?share_id=${id}`;
      } catch {
        // Open the manual form if this particular submission could not be read.
      }
      return Response.redirect(destination, 303);
    })(),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data) return;
  if (data.type === "CLEAR_SHARE") {
    pendingShares.clear();
    return;
  }
  const port = event.ports[0];
  if (data.type !== "CONSUME_SHARE" || !port) return;
  removeExpiredShares();
  // A page loaded before a worker update sends only the message type.
  const id = "shareId" in data
    ? data.shareId
    : new URLSearchParams(event.source?.url?.split("#/share?")[1]).get("share_id");
  const share = pendingShares.get(id);
  port.postMessage({ share: share ?? null });
  pendingShares.delete(id);
});
