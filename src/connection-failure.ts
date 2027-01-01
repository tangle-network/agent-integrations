import { CredentialsExpired, ProviderConfigError, ProviderRateLimited, ProviderRequestError } from './connectors/types.js'
import type { IntegrationConnectionTestStatus } from './core-types.js'

/** What a failed provider call says about the connection it used. */
export function classifyConnectionFailure(raw: unknown): IntegrationConnectionTestStatus {
  if (raw instanceof ProviderRateLimited) return 'rate_limited'
  if (raw instanceof CredentialsExpired) return 'reconnect_required'
  if (raw instanceof ProviderConfigError) return 'provider_failure'
  // The provider refused the request, not the credential, even on a 401.
  if (raw instanceof ProviderRequestError) return 'provider_failure'
  const message = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : ''
  if (/\b429\b|rate.?limit|too many requests|\bthrottl|(?:quota|daily limit).*(?:exceed|exhaust)/i.test(message)) return 'rate_limited'
  if (/rejected credentials|credentials?.*(?:expired|invalid|revoked)|(?:access|refresh|oauth|bearer)?\s*token.*(?:expired|invalid|revoked)|invalid[_\s-]?grant|\bunauthori[sz]ed\b|authentication failed|\bhttp\s*401\b|\(401\)/i.test(message)) return 'reconnect_required'
  if (/network|fetch failed|\bECONN[A-Z]+\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bETIMEDOUT\b|socket hang up|timed?\s*out|abort(?:ed)?/i.test(message)) return 'network'
  return 'provider_failure'
}
