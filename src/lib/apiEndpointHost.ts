/**
 * The one apiEndpoint host check (B-2026-12-03-26), shared by the CMC module and every bridge that takes an
 * apiEndpoint from a request: it used to be copied in bridge-mira, bridge-tempdrop and here.
 *
 * SECURITY — fails CLOSED. A bridge's only identity check on such a request is that `access-info` answers, and the
 * user acted upon is whoever that endpoint reports, so any host accepted lets a server of an attacker's answer as
 * anyone. One bridge instance serves one HDS platform: with no pattern set it cannot know which, and accepts nothing.
 */
import { pryv } from 'hds-lib';

/**
 * A host pattern from config (`service:apiEndpointHostPattern`), anchored at the end if it is not already, so
 * `\.api\.datasafe\.dev` cannot also match `api.datasafe.dev.evil.com`. Null or empty: null (accepts nothing).
 */
export function apiEndpointHostPattern (pattern: string | null | undefined): RegExp | null {
  if (pattern == null || pattern === '') return null;
  return new RegExp(pattern.endsWith('$') ? pattern : `${pattern}$`);
}

/**
 * May `apiEndpoint` be called as an account's endpoint on this platform? Canonical endpoints only: the host checked is
 * the host `pryv.Connection` calls (an endpoint the two parsers read differently is refused), https (http on
 * 127.0.0.1 / localhost only, for tests), no password, query or fragment, at most 1024 characters, and an account root
 * (`/` or `/<username>/`): below it an account serves content of its own.
 */
export function apiEndpointHostAllowed (apiEndpoint: unknown, pattern: RegExp | null): boolean {
  if (pattern == null || typeof apiEndpoint !== 'string') return false;
  try {
    if (apiEndpoint.length > 1024 || apiEndpoint.split('://').length !== 2) return false;
    const { endpoint } = pryv.utils.extractTokenAndAPIEndpoint(apiEndpoint);
    const given = new URL(apiEndpoint);
    const used = new URL(endpoint);
    if (used.href !== endpoint || used.search !== '' || used.hash !== '') return false;
    if (given.protocol !== used.protocol || given.host !== used.host || given.password !== '') return false;
    if (used.protocol !== 'https:' && !(used.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(used.hostname))) return false;
    if (!/^\/([a-z0-9-]+\/)?$/i.test(used.pathname)) return false;
    return pattern.test(used.hostname);
  } catch {
    return false;
  }
}
