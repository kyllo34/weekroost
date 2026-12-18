/**
 * Weekroost service worker (M4 Phase 2, PLAN §8) — the browser-side half of
 * web push delivery. Plain JS, no build step, served from /sw.js; registered
 * ONLY by the inbox widget when the push flag is on (the client never even
 * loads this file otherwise — see src/components/push-subscribe.tsx).
 *
 * Contract with the server transport (src/notifications/push.ts): every push
 * payload is JSON { title, body, tag, url }. The worker renders it as a
 * notification; clicking it focuses an open app window or opens a new one at
 * the payload's url (the inbox route for reminders).
 */

self.addEventListener("install", () => {
  // Take over immediately so a fresh deploy's worker serves pushes right away.
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = { title: "Weekroost", body: "", tag: "", url: "/" };
  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        payload = {
          title: String(parsed.title ?? payload.title),
          body: String(parsed.body ?? ""),
          tag: String(parsed.tag ?? ""),
          url: String(parsed.url ?? "/"),
        };
      }
    }
  } catch {
    // Non-JSON push data: fall back to the generic header above.
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      tag: payload.tag || undefined,
      icon: "/icon.png",
      badge: "/icon.png",
      data: { url: payload.url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";

  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      // Reuse an open window when there is one (no duplicate tabs), else open.
      for (const client of clientList) {
        if ("focus" in client) {
          await client.focus();
          if ("navigate" in client) await client.navigate(url);
          return;
        }
      }
      if (self.clients.openWindow) await self.clients.openWindow(url);
    })(),
  );
});