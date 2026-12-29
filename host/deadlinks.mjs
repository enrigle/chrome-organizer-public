// Dead-link check without a model.
//   dead   = certainly gone: 404/410 from a public site, or the (sub)domain no longer exists.
//   review = cannot tell: a login-only site answered 401/403/404, or we were sent to a sign-in page.
//   keep   = anything else (works, bot wall, rate limit, 5xx, timeout, TLS error).
const LOGIN_SITES = ['github.com', 'gitlab.com', 'bitbucket.org', 'atlassian.net', 'sharepoint.com', 'google.com',
  'googleusercontent.com', 'office.com', 'live.com', 'salesforce.com', 'force.com', 'slack.com', 'notion.so',
  'figma.com', 'invisionapp.com', 'smartsheet.com', 'asana.com', 'trello.com', 'dropbox.com', 'box.com',
  'linkedin.com', 'zoom.us'];
const SIGN_IN = /(^|[./-])(login|signin|sign-in|sso|auth|accounts?)([./?-]|$)/i;
const hostOf = url => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } };
const loginSite = host => LOGIN_SITES.some(s => host === s || host.endsWith(`.${s}`));

/** outcome = { url, status, finalUrl } from a response, or { url, error } from a failed fetch. */
export function classify({ url, status, finalUrl, error }) {
  if (error) return error.cause?.code === 'ENOTFOUND' ? 'dead' : 'keep';
  if (finalUrl && finalUrl !== url && SIGN_IN.test(new URL(finalUrl).hostname + new URL(finalUrl).pathname)) return 'review';
  if (loginSite(hostOf(url)) && [401, 403, 404].includes(status)) return 'review';
  return status === 404 || status === 410 ? 'dead' : 'keep';
}

/** Check every url, `concurrency` at a time. Body is never read. Returns Map<url, verdict>.
 *  Throws if `signal` aborts (Stop). */
export async function checkAll(urls, { concurrency = 10, timeoutMs = 8000, fetch = globalThis.fetch,
  signal, onResult = () => {} } = {}) {
  const verdicts = new Map();
  const queue = [...urls];
  const worker = async () => {
    for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
      signal?.throwIfAborted();
      let outcome;
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        // A browser-like request: some sites answer bots with 403/404.
        const res = await fetch(url, { redirect: 'follow', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
            accept: 'text/html,*/*' } });
        await res.body?.cancel?.().catch(() => {});
        outcome = { url, status: res.status, finalUrl: res.url };
      } catch (error) {
        signal?.throwIfAborted();
        outcome = { url, error };
      }
      const verdict = classify(outcome);
      verdicts.set(url, verdict);
      onResult(url, verdict);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
  signal?.throwIfAborted();
  return verdicts;
}
