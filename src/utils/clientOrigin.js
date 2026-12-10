export function normalizeClientOrigin(value) {
  const input = value.trim();
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(input);
  const parsedUrl = new URL(hasScheme ? input : `https://${input}`);

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`CLIENT_URL entries must use http or https: "${input}"`);
  }

  return parsedUrl.origin;
}
