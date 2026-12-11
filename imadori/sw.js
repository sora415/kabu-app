/* イマドリのService Worker（通知の受け取り専用・scopeは /imadori/ だけ） */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = {}; }
  const title = data.title || "📸 イマドリの時間！";
  const options = {
    body: data.body || "いまから2分。今の自分を撮ろう",
    icon: "icons/icon-192.png",
    badge: "icons/icon-192.png",
    tag: data.tag || "imadori-moment",
    renotify: true,
    vibrate: [90, 50, 90, 50, 180],
    data: { url: (data.url || "/imadori/") + "#shoot" },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/imadori/#shoot";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (c.url.includes("/imadori/") && "focus" in c) {
          c.navigate && c.navigate(url);
          return c.focus();
        }
      }
      return self.clients.openWindow ? self.clients.openWindow(url) : null;
    })
  );
});
