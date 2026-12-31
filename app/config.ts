/**
 * Web app composition — plugins + /api routes + optional Vite.
 * cmd/web and the /api test harness share this module.
 */
import { randomBytes } from 'node:crypto'
import { Transform } from 'node:stream'
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify'
import cookie from '@fastify/cookie'
import multipart from '@fastify/multipart'
import FastifyVite from '@fastify/vite'
import { registerAuthRoutes } from './controllers/auth'
import { registerDocumentRoutes } from './controllers/documents'
import { registerPostRoutes } from './controllers/posts'
import { registerWorkRoutes } from './controllers/work'
import { AppError } from './errors'
import { DOCUMENT_MAX_BYTES } from './services/upload-document'

export type ComposeWebAppOptions = {
  logger?: FastifyServerOptions['logger']
  rateLimit?: { max: number; timeWindow: string }
  /**
   * Proxies whose `X-Forwarded-*` headers are trusted. Defaults to `TRUST_PROXY`
   * (comma-separated IPs/CIDRs), else loopback and private networks.
   */
  trustProxy?: string | string[] | false
  /** Per-user caps on signed-in writes. */
  userRateLimit?: { max: number; timeWindow: string }
  /** Omit for /api-only (tests). */
  vite?: { root: string; dev: boolean }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Loopback, RFC 1918, and IPv6 unique-local — Docker / private reverse proxies. */
const DEFAULT_TRUST_PROXY = [
  '127.0.0.1',
  '::1',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  'fc00::/7',
]

export function resolveTrustProxy(
  value: ComposeWebAppOptions['trustProxy'] = process.env.TRUST_PROXY,
): string | string[] | false {
  if (value === false) return false
  if (Array.isArray(value)) return value
  const raw = value?.trim()
  if (!raw) return DEFAULT_TRUST_PROXY
  if (raw === 'false' || raw === '0') return false
  return raw.split(',').map((part) => part.trim()).filter(Boolean)
}

function allowedOrigins(): Set<string> {
  const origins = new Set<string>()
  for (const value of [
    process.env.APP_URL,
    process.env.BETTER_AUTH_URL,
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ]) {
    const trimmed = value?.trim()
    if (!trimmed) continue
    try {
      origins.add(new URL(trimmed).origin)
    } catch {
      // ignore malformed env
    }
  }
  return origins
}

function requestOrigin(req: FastifyRequest): string | null {
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin !== 'null') return origin
  const referer = req.headers.referer
  if (typeof referer === 'string') {
    try {
      return new URL(referer).origin
    } catch {
      return null
    }
  }
  return null
}

/**
 * Cookie-authenticated writes must come from this app. Browsers send Origin on
 * cross-site POST; a missing Origin is allowed so non-browser clients (inject,
 * curl with a copied cookie) still work.
 */
export async function rejectCrossSiteWrite(
  req: FastifyRequest,
  reply: FastifyReply,
) {
  if (SAFE_METHODS.has(req.method)) return
  const origin = requestOrigin(req)
  if (!origin) return
  if (allowedOrigins().has(origin)) return
  return reply.code(403).send({ error: 'Forbidden' })
}

function contentSecurityPolicy(nonce: string, dev: boolean): string {
  const scriptSrc = dev
    ? `'self' 'nonce-${nonce}' 'unsafe-eval'`
    : `'self' 'nonce-${nonce}'`
  const connectSrc = dev ? `'self' ws: wss:` : `'self'`
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    // Theme + SSR inject style tags without a nonce.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src ${connectSrc}`,
    "frame-src https://player.vimeo.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ')
}

function applySecurityHeaders(
  reply: FastifyReply,
  nonce: string,
  dev: boolean,
) {
  reply.header('X-Content-Type-Options', 'nosniff')
  reply.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  reply.header('X-Frame-Options', 'DENY')
  reply.header(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=()',
  )
  reply.header('Content-Security-Policy', contentSecurityPolicy(nonce, dev))
  if (process.env.APP_URL?.startsWith('https://')) {
    reply.header(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains',
    )
  }
}

/** Stamp `nonce` onto every `<script>` tag, including tags split across chunks. */
function nonceHtmlStream(nonce: string) {
  let pending = ''
  const attr = ` nonce="${nonce}"`
  return new Transform({
    transform(chunk, _enc, cb) {
      pending += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      const keep = 16
      if (pending.length <= keep) {
        cb()
        return
      }
      const emit = pending.slice(0, -keep)
      pending = pending.slice(-keep)
      cb(null, emit.replace(/<script(?=[\s>])/gi, `<script${attr}`))
    },
    flush(cb) {
      cb(null, pending.replace(/<script(?=[\s>])/gi, `<script${attr}`))
    },
  })
}

export async function composeWebApp(
  opts: ComposeWebAppOptions = {},
): Promise<FastifyInstance> {
  const trustProxy = resolveTrustProxy(opts.trustProxy)
  const app = Fastify({
    logger: opts.logger ?? false,
    trustProxy,
    // Drop clients that never finish a body (tiny-chunk / slowloris).
    requestTimeout: 30_000,
    connectionTimeout: 10_000,
  })

  app.decorateRequest('cspNonce', '')

  app.addHook('onRequest', async (req, reply) => {
    req.cspNonce = randomBytes(16).toString('base64url')
    applySecurityHeaders(reply, req.cspNonce, Boolean(opts.vite?.dev))
    await rejectCrossSiteWrite(req, reply)
  })

  app.addHook('onSend', async (req, reply, payload) => {
    const type = String(reply.getHeader('content-type') ?? '')
    if (!type.includes('text/html') || payload == null) return payload
    if (typeof payload === 'string') {
      return payload.replace(
        /<script(?=[\s>])/gi,
        `<script nonce="${req.cspNonce}"`,
      )
    }
    if (Buffer.isBuffer(payload)) {
      return payload
        .toString('utf8')
        .replace(/<script(?=[\s>])/gi, `<script nonce="${req.cspNonce}"`)
    }
    if (typeof (payload as NodeJS.ReadableStream).pipe === 'function') {
      return (payload as NodeJS.ReadableStream).pipe(
        nonceHtmlStream(req.cspNonce),
      )
    }
    return payload
  })

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      const body: { error: string; kind?: string } = { error: err.message }
      if (err.kind !== undefined) body.kind = err.kind
      return reply.code(err.statusCode).send(body)
    }
    const status = (err as { statusCode?: number }).statusCode
    if (status === 429) {
      return reply.code(429).send({ error: 'Too many requests' })
    }
    req.log.error({ err }, 'unhandled error')
    return reply.code(500).send({ error: 'Internal Server Error' })
  })

  await app.register(cookie)
  await app.register(multipart, {
    limits: {
      files: 1,
      fileSize: DOCUMENT_MAX_BYTES,
    },
  })
  await app.register(import('@fastify/rate-limit'), {
    max: opts.rateLimit?.max ?? 10_000,
    timeWindow: opts.rateLimit?.timeWindow ?? '1 minute',
  })

  app.decorate(
    'userWriteLimit',
    opts.userRateLimit ?? { max: 60, timeWindow: '1 minute' },
  )

  await registerAuthRoutes(app)
  await registerPostRoutes(app)
  await registerWorkRoutes(app)
  await registerDocumentRoutes(app)

  if (opts.vite) {
    await app.register(FastifyVite, {
      root: opts.vite.root,
      dev: opts.vite.dev,
      renderer: '@fastify/react',
    })
    await app.vite.ready()
  }

  return app
}

declare module 'fastify' {
  interface FastifyRequest {
    cspNonce: string
  }
  interface FastifyInstance {
    userWriteLimit: { max: number; timeWindow: string }
  }
}
