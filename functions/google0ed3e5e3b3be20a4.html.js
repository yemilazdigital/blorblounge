export function onRequestGet({ request, env }) {
  // Pages redirects .html assets to the extensionless URL by default.
  const asset = new URL('/google0ed3e5e3b3be20a4', request.url);
  return env.ASSETS.fetch(asset);
}
