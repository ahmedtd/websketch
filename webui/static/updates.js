// Installs the service worker (sw.js), and notices new releases.

// watchForUpdates calls onReady when a new release will be used the next time the
// page loads.  Call it once everything has loaded, since from then on, files may
// come from the new release.
export async function watchForUpdates(onReady) {
  if (!navigator.serviceWorker) {
    return;
  }
  const registration = await navigator.serviceWorker.register('sw.js');
  const check = worker => {
    // The first one ever isn't an update, and starts by itself.
    if (worker && worker.state === 'installed' && registration.active) {
      worker.postMessage('activate');
      onReady();
    }
  };
  const watch = worker => {
    if (worker) {
      worker.addEventListener('statechange', () => check(worker));
    }
  };
  registration.addEventListener('updatefound', () => watch(registration.installing));
  watch(registration.installing);
  check(registration.waiting);

  // An installed app can stay open for days.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      registration.update().catch(() => {});  // Probably offline.
    }
  });
}
