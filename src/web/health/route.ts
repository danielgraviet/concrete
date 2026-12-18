/** `/health` status page routing without a router dependency. */

const HEALTH_ROUTE = /^\/health\/?$/;

export function isHealthRoute(pathname: string): boolean {
  return HEALTH_ROUTE.test(pathname);
}
