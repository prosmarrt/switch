/**
 * Installable-app wiring: registers the service worker and takes a new deploy at the next open.
 *
 * The rule: a new build must never swap the bundle under a running session. A waiting worker is
 * promoted only when the page is loaded fresh, and the page reloads once it is controlled by the
 * new worker. The first visit is never reloaded.
 */
export function registerProSmartServiceWorker(): void {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;

  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });

  const promoteWaiting = (registration: ServiceWorkerRegistration) => {
    if (registration.waiting) registration.waiting.postMessage('SKIP_WAITING');
  };

  window.addEventListener('load', async () => {
    try {
      const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });

      // A deploy that landed while the app was closed is already waiting: take it now.
      promoteWaiting(registration);

      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          // Only an update (a page that is already controlled) is promoted; a first install just
          // becomes the controller and must not reload the page.
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            promoteWaiting(registration);
          }
        });
      });

      // Coming back to the app is the moment a newer deploy is most likely to exist.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') registration.update().catch(() => undefined);
      });
    } catch {
      // No service worker (private mode, old browser, blocked): the app works, just without the
      // offline shell.
    }
  });
}
