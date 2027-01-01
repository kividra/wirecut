import crypto from 'node:crypto'
import dns from 'node:dns/promises'
import net from 'node:net'
import { SESSION_TTL_SECONDS } from '../shared/constants.ts'

export const SESSION_COOKIE_NAME = 'sf_session'

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let num = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet < 0 || octet > 255) return null
    num = (num << 8) | octet
  }
  return num >>> 0
}

function isPrivateIpv4(ip: string): boolean {
  const num = ipv4ToInt(ip)
  if (num === null) return true
  const a = (num >>> 24) & 0xff
  const b = (num >>> 16) & 0xff
  const c = (num >>> 8) & 0xff

  if (a === 0) return true // 0.0.0.0/8 (this network)
  if (a === 10) return true // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // 192.0.0.0/24 & 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '')
  const family = net.isIP(ip)
  if (family === 4) {
    return isPrivateIpv4(ip)
  }
  if (family === 6) {
    // Strip zone index if present (e.g., fe80::1%eth0)
    const clean = ip.split('%')[0]
    if (clean === '::' || clean === '::1') return true
    // IPv4-mapped IPv6 addresses (e.g., ::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (clean.startsWith('::ffff:')) {
      const rest = clean.slice('::ffff:'.length)
      if (net.isIP(rest) === 4) {
        return isPrivateIpv4(rest)
      }
      const hexParts = rest.split(':')
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16)
        const lo = parseInt(hexParts[1], 16)
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const mappedV4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
          return isPrivateIpv4(mappedV4)
        }
      }
      return true
    }
    // Unique local addresses fc00::/7 (fc.. or fd..)
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true
    // Link-local fe80::/10 (fe8., fe9., fea., feb.)
    if (/^fe[89ab]/.test(clean)) return true
    // Multicast ff00::/8
    if (clean.startsWith('ff')) return true
    return false
  }
  return true
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
])

export function assertSafeOutboundUrlSync(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('Invalid URL.')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Blocked outbound URL scheme "${parsed.protocol}" (only http/https allowed).`
    )
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) {
    throw new Error('Outbound URL is missing a hostname.')
  }

  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`Blocked outbound request to internal host "${host}".`)
  }

  if (net.isIP(host) !== 0 && isPrivateOrReservedIp(host)) {
    throw new Error(`Blocked outbound request to private/reserved IP "${host}".`)
  }

  return parsed
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  opts: { skipDnsLookup?: boolean } = {}
): Promise<URL> {
  const parsed = assertSafeOutboundUrlSync(rawUrl)
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')

  if (opts.skipDnsLookup || net.isIP(host) !== 0) {
    return parsed
  }

  let addresses: Array<{ address: string; family: number }>
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true })
  } catch {
    // Allow DNS errors to surface naturally from fetch or reject cleanly
    return parsed
  }

  for (const entry of addresses) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error(
        `Blocked outbound request: "${host}" resolved to private/reserved IP "${entry.address}".`
      )
    }
  }

  return parsed
}

// ---------------------------------------------------------------------------
// Optional zero-dependency HMAC session auth (active when WIRECUT_PASSWORD is set)
// ---------------------------------------------------------------------------

export function getConfiguredPassword(): string {
  return (
    process.env.WIRECUT_PASSWORD ??
    process.env.SIGNALFEED_PASSWORD ??
    ''
  ).trim()
}

export function isAuthEnabled(): boolean {
  return getConfiguredPassword().length > 0
}

function sha256Buffer(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest()
}

function deriveSigningKey(password: string): Buffer {
  return crypto
    .createHmac('sha256', 'signalfeed-session-key-v1')
    .update(password, 'utf8')
    .digest()
}

export function verifyPassword(input: string): boolean {
  const expected = getConfiguredPassword()
  if (!expected) return true
  const a = sha256Buffer(input)
  const b = sha256Buffer(expected)
  return crypto.timingSafeEqual(a, b)
}

const FEED_TOKEN_HEX_LENGTH = 32

export function createSessionToken(ttlSeconds = SESSION_TTL_SECONDS): string {
  const password = getConfiguredPassword()
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds
  const payload = String(exp)
  const sig = crypto
    .createHmac('sha256', deriveSigningKey(password))
    .update(payload)
    .digest('hex')
  return `${payload}.${sig}`
}

export function verifySessionToken(token: string | undefined | null): boolean {
  if (!isAuthEnabled()) return true
  if (!token) return false
  const dotIdx = token.indexOf('.')
  if (dotIdx <= 0) return false
  const payload = token.slice(0, dotIdx)
  const sig = token.slice(dotIdx + 1)
  const exp = Number(payload)
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
    return false
  }

  const expectedSig = crypto
    .createHmac('sha256', deriveSigningKey(getConfiguredPassword()))
    .update(payload)
    .digest('hex')

  if (sig.length !== expectedSig.length) return false
  return crypto.timingSafeEqual(Buffer.from(sig, 'utf8'), Buffer.from(expectedSig, 'utf8'))
}

export function getFeedToken(): string {
  const password = getConfiguredPassword()
  if (!password) return ''
  return crypto
    .createHmac('sha256', deriveSigningKey(password))
    .update('signalfeed-rss-feed-token-v1')
    .digest('hex')
    .slice(0, FEED_TOKEN_HEX_LENGTH)
}

export function verifyFeedToken(token: string | undefined | null): boolean {
  if (!isAuthEnabled()) return true
  if (!token) return false
  const expected = getFeedToken()
  if (!expected || token.length !== expected.length) return false
  return crypto.timingSafeEqual(
    Buffer.from(token, 'utf8'),
    Buffer.from(expected, 'utf8')
  )
}

export function parseCookieHeader(
  cookieHeader: string | undefined | null
): Record<string, string> {
  const result: Record<string, string> = {}
  if (!cookieHeader) return result
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=')
    if (eqIdx <= 0) continue
    const key = part.slice(0, eqIdx).trim()
    const val = part.slice(eqIdx + 1).trim()
    if (key) {
      try {
        result[key] = decodeURIComponent(val)
      } catch {
        result[key] = val
      }
    }
  }
  return result
}

export function extractClientIp(headers: {
  xForwardedFor?: string | null
  xRealIp?: string | null
  remoteAddress?: string | null
  trustProxy?: boolean
}): string {
  const trustProxy =
    headers.trustProxy ?? process.env.WIRECUT_TRUST_PROXY === 'true'
  if (trustProxy) {
    const parts = (headers.xForwardedFor ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (parts.length > 0) return parts[parts.length - 1]
    const realIp = headers.xRealIp?.trim()
    if (realIp) return realIp
  }
  const remote = headers.remoteAddress?.trim()
  if (remote) return remote
  return 'local'
}

const DEFAULT_LOGIN_MAX_FAILURES = 5
const DEFAULT_LOGIN_WINDOW_MS = 15 * 60 * 1000
const DEFAULT_LOGIN_MAX_TRACKED_KEYS = 5000

export class LoginRateLimiter {
  private readonly maxFailures: number
  private readonly windowMs: number
  private readonly maxTrackedKeys: number
  private readonly attempts = new Map<string, number[]>()

  constructor(opts?: {
    maxFailures?: number
    windowMs?: number
    maxTrackedKeys?: number
  }) {
    this.maxFailures = opts?.maxFailures ?? DEFAULT_LOGIN_MAX_FAILURES
    this.windowMs = opts?.windowMs ?? DEFAULT_LOGIN_WINDOW_MS
    this.maxTrackedKeys = opts?.maxTrackedKeys ?? DEFAULT_LOGIN_MAX_TRACKED_KEYS
  }

  private prune(key: string, now: number): number[] {
    const cutoff = now - this.windowMs
    const existing = this.attempts.get(key)
    if (!existing) return []
    const recent = existing.filter((ts) => ts > cutoff)
    if (recent.length === 0) {
      this.attempts.delete(key)
    } else if (recent.length !== existing.length) {
      this.attempts.set(key, recent)
    }
    return recent
  }

  public check(
    key: string,
    now = Date.now()
  ): { allowed: boolean; retryAfterSec: number } {
    const recent = this.prune(key, now)
    if (recent.length >= this.maxFailures) {
      const oldest = recent[0]
      const retryAfterSec = Math.max(
        1,
        Math.ceil((oldest + this.windowMs - now) / 1000)
      )
      return { allowed: false, retryAfterSec }
    }
    return { allowed: true, retryAfterSec: 0 }
  }

  public recordFailure(key: string, now = Date.now()): void {
    const recent = this.prune(key, now)
    recent.push(now)
    if (!this.attempts.has(key) && this.attempts.size >= this.maxTrackedKeys) {
      const firstKey = this.attempts.keys().next().value
      if (firstKey !== undefined) this.attempts.delete(firstKey)
    }
    this.attempts.set(key, recent)
  }

  public reset(key: string): void {
    this.attempts.delete(key)
  }
}

