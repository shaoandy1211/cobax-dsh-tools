/**
 * Quota reader entrypoint for plugins.
 *
 * Imports the bridge module with a fresh module instance on every call
 * (query-string cache bust) so a long-running Host process that cached an older
 * bridge generation still sees newly added exports and fixes.
 */
export async function accountUsage() {
  const bridge = await import(new URL('./bridge.mjs?quota=' + Date.now(), import.meta.url).href);
  return bridge.accountUsage();
}

export async function version() {
  const bridge = await import(new URL('./bridge.mjs?version=' + Date.now(), import.meta.url).href);
  return bridge.version;
}
