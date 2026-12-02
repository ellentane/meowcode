// Fetching a vendor's public docs page as text (the guide stages read these).
// a public page: a generic client name, nothing about who asks
export const DOC_HEADERS = { "user-agent": "Mozilla/5.0 (compatible; docs-reader)", accept: "text/markdown, text/plain" };

export async function getDoc(url, fetchImpl = fetch) {
  const r = await fetchImpl(url, { headers: DOC_HEADERS, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return await r.text();
}
