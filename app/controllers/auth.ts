import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { auth, isUserBanned, type SessionUser } from '../models/auth'

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by `requireSession` preHandler. */
    user?: SessionUser
  }
}

/** Convert Fastify request to Fetch API Request for Better Auth. */
export async function toAuthRequest(req: FastifyRequest) {
  const host = req.headers.host ?? 'localhost:3000'
  const url = new URL(req.url, `http://${host}`)
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) value.forEach((v) => headers.append(key, v))
    else headers.set(key, value)
  }
  const method = req.method.toUpperCase()
  const init: RequestInit = { method, headers }
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})
    if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  }
  return new Request(url, init)
}

export async function getSessionUser(req: FastifyRequest) {
  const session = await auth.api.getSession({ headers: fromFastifyHeaders(req) })
  const user = session?.user ?? null
  if (!user) return null
  // Defense in depth — treat an active ban as no session for SSR + /api.
  if (isUserBanned(user)) return null
  return user
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Route preHandler — 401 if no session; sets `req.user`. */
export async function requireSession(req: FastifyRequest, reply: FastifyReply) {
  const user = await getSessionUser(req)
  if (!user) return reply.code(401).send({ error: 'Unauthorized' })
  req.user = user

  if (SAFE_METHODS.has(req.method)) return
  const limit = req.server.userWriteLimit
  const check = req.server.createRateLimit({
    max: limit.max,
    timeWindow: limit.timeWindow,
    keyGenerator: () => `user:${user.id}`,
  })
  const result = await check(req)
  if ('isExceeded' in result && result.isExceeded) {
    return reply.code(429).send({ error: 'Too many requests' })
  }
}

/**
 * Read `req.user` after `requireSession`.
 * Throws if the preHandler was omitted, or if a disconnect skipped the 401
 * (Fastify auth-bypass class fixed in 5.12.9 — still fail closed here).
 */
export function sessionUser(req: FastifyRequest): SessionUser {
  if (!req.user || isUserBanned(req.user)) {
    throw new Error('sessionUser: requireSession preHandler missing')
  }
  return req.user
}

function fromFastifyHeaders(req: FastifyRequest) {
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) value.forEach((v) => headers.append(key, v))
    else headers.set(key, value)
  }
  return headers
}

export async function registerAuthRoutes(app: FastifyInstance) {
  app.route({
    method: ['GET', 'POST'],
    url: '/api/auth/*',
    config: {
      // Tighter than the global web limit — auth endpoints are brute-force targets.
      rateLimit: {
        max: 30,
        timeWindow: '1 minute',
      },
    },
    async handler(req, reply) {
      const request = await toAuthRequest(req)
      const response = await auth.handler(request)
      reply.status(response.status)
      response.headers.forEach((value, key) => {
        reply.header(key, value)
      })
      const text = await response.text()
      return reply.send(text || null)
    },
  })
}
