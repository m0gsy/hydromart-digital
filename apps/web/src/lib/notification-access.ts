import { webTwin } from './deep-link';
import { notificationHref } from './notification-link';
import { notificationHome } from './roles';
import { canOpenRoute, twinFor } from './route-access';

/*
 * Flow 6a: where a notification may take THIS reader. Its own module because `canOpenRoute`
 * carries the console nav tables: the staff feeds import it, and the shell components that
 * are on every page (native-bridge, push-foreground) load it only when a push is tapped, so
 * the customer's pages do not pay for it (the Lighthouse transfer ceiling caught that).
 */

/** The same screen on the other console, for a reader who may open it there: finance decides refunds under /hq. */
function consoleTwin(path: string, role: string): string | null {
  const twins = [twinFor(path, 'hq'), twinFor(path, 'dashboard')];
  return twins.find((twin) => twin !== path && canOpenRoute(twin, role)) ?? null;
}

/**
 * A feed row's link for this reader. A depot feed carries every alert of the depot, and a row
 * linking to a screen this role is refused is an affordance that lies: it opens the other console's
 * twin of that screen, or stays plain text.
 */
export function feedHref(
  destination: string | null | undefined,
  role: string | null | undefined,
  desk = false,
): string | null {
  const href = notificationHref(destination, desk);
  return href && role && !canOpenRoute(href, role) ? consoleTwin(href, role) : href;
}

/** `path` with one more query parameter, whatever query it already carries. */
function withParam(path: string, key: string, value: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}`;
}

/**
 * Where a tapped push lands for this reader, the tray and the in-app toast alike. A depot
 * alert reaches every account that may decide it or must know of it, not only the roles that
 * may open its screen, and a tap must never end on a page that refuses the reader. In order:
 *
 * 1. the screen the notification names, when this reader may open it here;
 * 2. its twin on the other console (a manager's phone approval opens the depot console's
 *    approvals for a franchise owner or HR, who hold the capability but not the manager's
 *    phone console; a depot's refunds open under /hq for finance);
 *    A path of '/' is a screen this app build does not carry (`resolveDeepLink`): no notification
 *    points at the home screen, so it goes straight to step 3;
 * 3. the reader's own notification list, with the notification opened on top (`?n=<id>`): the
 *    full text, the time, and what it is about. Never a bare list the person has to search.
 */
export function pushTarget(
  path: string,
  role: string | null | undefined,
  notificationId?: string | null,
): string {
  const missingHere = path === '/' && !!notificationId;
  if (!role || (!missingHere && canOpenRoute(path, role))) return path;
  const twin = webTwin(path);
  if (twin !== path && canOpenRoute(twin, role)) return twin;
  const other = consoleTwin(path, role);
  if (other) return other;
  const home = notificationHome(role);
  return notificationId ? withParam(home, 'n', notificationId) : home;
}
