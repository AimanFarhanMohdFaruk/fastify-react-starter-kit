import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { composeWebApp } from '../../app/config'
import { buildApiApp } from '../harness/app'
import { createSessionUser } from '../harness/auth'
import { truncateAppTables } from '../harness/db'

describe('request security', () => {
  beforeEach(async () => {
    await truncateAppTables()
  })

  test('cross-site Origin on a signed-in write is 403', async (t) => {
    const { headers } = await createSessionUser({ email: 'csrf@example.com' })
    const cookie = headers.get('cookie')
    assert.ok(cookie)

    const app = await buildApiApp()
    t.after(() => app.close())

    const res = await app.inject({
      method: 'POST',
      url: '/api/posts',
      headers: {
        cookie,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      payload: { title: 'nope', body: '' },
    })
    assert.equal(res.statusCode, 403)
  })

  test('same-origin write succeeds', async (t) => {
    const { headers } = await createSessionUser({ email: 'csrf-ok@example.com' })
    const cookie = headers.get('cookie')
    assert.ok(cookie)

    const app = await buildApiApp()
    t.after(() => app.close())

    const res = await app.inject({
      method: 'POST',
      url: '/api/posts',
      headers: {
        cookie,
        origin: process.env.APP_URL,
        'content-type': 'application/json',
      },
      payload: { title: 'ok', body: '' },
    })
    assert.equal(res.statusCode, 201, res.body)
  })

  test('security headers are set', async (t) => {
    const app = await buildApiApp()
    t.after(() => app.close())
    const res = await app.inject({ method: 'GET', url: '/api/posts' })
    assert.equal(res.headers['x-content-type-options'], 'nosniff')
    assert.equal(res.headers['x-frame-options'], 'DENY')
    assert.match(String(res.headers['content-security-policy']), /frame-ancestors 'none'/)
  })

  test('untrusted peer cannot spoof X-Forwarded-For', async (t) => {
    const app = await composeWebApp({
      logger: false,
      trustProxy: false,
      rateLimit: { max: 2, timeWindow: '1 minute' },
    })
    t.after(() => app.close())

    const first = await app.inject({
      method: 'GET',
      url: '/api/posts',
      headers: { 'x-forwarded-for': '203.0.113.10' },
      remoteAddress: '198.51.100.20',
    })
    const second = await app.inject({
      method: 'GET',
      url: '/api/posts',
      headers: { 'x-forwarded-for': '203.0.113.11' },
      remoteAddress: '198.51.100.20',
    })
    const third = await app.inject({
      method: 'GET',
      url: '/api/posts',
      headers: { 'x-forwarded-for': '203.0.113.12' },
      remoteAddress: '198.51.100.20',
    })
    assert.equal(first.statusCode, 401)
    assert.equal(second.statusCode, 401)
    assert.equal(third.statusCode, 429)
  })
})
