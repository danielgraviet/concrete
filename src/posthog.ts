import posthog from 'posthog-js';

const token = import.meta.env?.VITE_POSTHOG_PROJECT_TOKEN?.trim();
const host = import.meta.env?.VITE_POSTHOG_HOST?.trim();

/**
 * One-time PostHog init for the renderer (desktop + web). Call sites import the
 * default `posthog` instance from here. Missing config never breaks the app:
 * production stays a no-op, development fails loudly.
 */
export function initPostHog(): void {
  if (!token) {
    if (import.meta.env?.DEV) {
      throw new Error(
        'VITE_POSTHOG_PROJECT_TOKEN variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once VITE_POSTHOG_PROJECT_TOKEN is configured',
      );
    }
    return;
  }
  if (!host) {
    if (import.meta.env?.DEV) {
      throw new Error(
        'VITE_POSTHOG_HOST variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once VITE_POSTHOG_HOST is configured',
      );
    }
    return;
  }
  posthog.init(token, {
    api_host: host,
    defaults: '2026-08-30',
    // Global error tracking: wraps window.onerror and window.onunhandledrejection
    // and sends uncaught errors as $exception events.
    capture_exceptions: true,
    // PostHog Logs: only lines sent through posthog.logger are exported (console capture stays off).
    logs: {
      serviceName: 'concrete-renderer',
      environment: import.meta.env?.MODE,
    },
  });
  posthog.logger.info('renderer started', {
    target: import.meta.env?.VITE_TARGET === 'web' ? 'web' : 'desktop',
  });
}

export default posthog;
