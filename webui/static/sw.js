// The service worker, which lets the app work offline.
//
// It keeps a complete copy of one release, and serves every page from it, so that
// files from different releases are never mixed.  A new release is downloaded in
// the background, and used from the next time the page loads; see updates.js.

// Every file's SHA-256 hash, by name.  cmd/build-site fills this in for releases.
// While it is empty, everything comes from the network, which suits development.
const FILES = {};
const RELEASE = '';

// Other sites can share our origin, and so our caches.
const PREFIX = 'websketch ' + self.registration.scope + ' ';
const CACHE = PREFIX + RELEASE;

self.addEventListener('install', ev => {
  ev.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Checking the hashes means that this fails, to be tried again later, if any
    // server on the way still has a file from another release.
    await cache.addAll(Object.entries(FILES).map(
        ([name, hash]) => new Request(name, {cache: 'reload', integrity: 'sha256-' + hash})));
  })());
});

self.addEventListener('activate', ev => {
  ev.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith(PREFIX) && name !== CACHE) {
        await caches.delete(name);
      }
    }
  })());
});

self.addEventListener('message', ev => {
  if (ev.data === 'activate') {
    self.skipWaiting();
  }
});

// fileFor returns the name of the file at a URL, or undefined.
function fileFor(url) {
  const {origin, pathname} = new URL(url);
  const base = new URL(self.registration.scope);
  if (origin !== base.origin || !pathname.startsWith(base.pathname)) {
    return undefined;
  }
  const name = pathname.slice(base.pathname.length) || 'index.html';
  return [name, name + '.html'].find(each => Object.hasOwn(FILES, each));
}

self.addEventListener('fetch', ev => {
  const name = ev.request.method === 'GET' ? fileFor(ev.request.url) : undefined;
  if (name) {
    ev.respondWith((async () => {
      const cache = await caches.open(CACHE);
      // The browser may have cleared the cache.
      return await cache.match(name) || fetch(ev.request);
    })());
  }
});
