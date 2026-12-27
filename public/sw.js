// One-time cleanup for service workers created by earlier PWA builds.
// The application no longer uses an offline cache, so keeping an old worker
// would allow an installed browser app to serve obsolete JavaScript forever.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    self.registration.unregister().then(() =>
      self.clients.matchAll({ type: "window" }).then((clients) =>
        Promise.all(clients.map((client) => client.navigate(client.url))),
      ),
    ),
  );
});
