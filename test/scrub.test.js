const assert = require('node:assert/strict')
const { test } = require('node:test')
const Sentry = require('@sentry/node')
const defineSentryHook = require('..')
const scrubBeforeSend = require('../lib/scrub')

const scrub = (event, config = {}) => scrubBeforeSend(config).beforeSend(event)
const scrubBody = (data) => scrub({ request: { data } }).request.data

test('removes cookies and redacts credential headers', () => {
  const { request } = scrub({
    request: {
      cookies: { 'sails.sid': 'secret' },
      headers: {
        cookie: 'sails.sid=secret',
        authorization: 'Bearer secret',
        'x-csrf-token': 'secret',
        'x-api-key': 'secret',
        'user-agent': 'ua'
      }
    }
  })
  assert.deepEqual(request, {
    headers: {
      cookie: '[redacted]',
      authorization: '[redacted]',
      'x-csrf-token': '[redacted]',
      'x-api-key': '[redacted]',
      'user-agent': 'ua'
    }
  })
})

test('redacts request bodies', () => {
  assert.equal(
    scrubBody('{"email":"a@b.c","user":{"password":"secret"},"code":123456}'),
    '{"email":"a@b.c","user":{"password":"[redacted]"},"code":"[redacted]"}'
  )
  assert.equal(
    scrubBody('email=a%40b.c&user%5Bpassword%5D=secret'),
    'email=a%40b.c&user%5Bpassword%5D=[redacted]'
  )
})

test('redacts bodies that cannot be parsed', () => {
  // Cut off by Sentry's body size limit
  assert.equal(scrubBody('{"password":"secret","q":"a=b...'), '[redacted]')
  assert.equal(
    scrubBody(
      '--x\r\nContent-Disposition: form-data; name="password"\r\n\r\ns'
    ),
    '[redacted]'
  )
})

test('redacts parameters in URLs and other text', () => {
  const event = scrub({
    request: {
      url: 'http://localhost/reset?token=secret&page=2',
      query_string: 'token=secret&page=2',
      headers: { referer: 'http://localhost/?access_token=secret' }
    },
    breadcrumbs: [{ data: { url: '/callback?code=secret&state=1' } }],
    spans: [{ data: { 'http.query': '?token=secret' } }]
  })
  assert.ok(!JSON.stringify(event).includes('secret'))
  assert.equal(
    event.request.url,
    'http://localhost/reset?token=[redacted]&page=2'
  )
  assert.equal(
    event.breadcrumbs[0].data.url,
    '/callback?code=[redacted]&state=1'
  )

  const { request } = scrub({
    request: {
      query_string: [
        ['token', 'secret'],
        ['page', '2']
      ]
    }
  })
  assert.deepEqual(request.query_string, [
    ['token', '[redacted]'],
    ['page', '2']
  ])
})

test('redacts tokenPaths, including in the trace header', () => {
  for (const path of ['magic-link', '/magic-link/:token']) {
    const event = scrub(
      {
        transaction: 'GET /magic-link/:token',
        request: { url: 'http://localhost/magic-link/secret?page=2' },
        sdkProcessingMetadata: {
          dynamicSamplingContext: { transaction: 'GET /magic-link/secret' }
        }
      },
      { tokenPaths: [path] }
    )
    assert.equal(event.transaction, 'GET /magic-link/:token')
    assert.equal(
      event.request.url,
      'http://localhost/magic-link/[redacted]?page=2'
    )
    assert.equal(
      event.sdkProcessingMetadata.dynamicSamplingContext.transaction,
      'GET /magic-link/[redacted]'
    )
  }
})

test('redacts by name', () => {
  const names = (keys) => Object.fromEntries(keys.map((key) => [key, 'value']))
  const secret = names([
    'password',
    'newPassword2',
    'password_confirmation',
    'accessToken',
    'refresh-token',
    'clientSecret',
    'apiKey',
    'APIKey',
    'privateKey',
    'sessionCookie',
    'connect.sid',
    'otp',
    'verificationCode'
  ])
  for (const [key, value] of Object.entries(scrub({ extra: secret }).extra)) {
    assert.equal(value, '[redacted]', key)
  }

  const extra = {
    ...names([
      'author',
      'secretary',
      'tokenCount',
      'code',
      'country_code',
      'http.response.status_code',
      'cookiePolicy',
      'inside',
      'keyboard'
    ]),
    'usage.input_tokens': 12,
    hasPassword: true,
    resetToken: null
  }
  const modules = { cookie: '0.7.1', 'csrf-token': '1.0.0' }
  assert.deepEqual(scrub({ extra, modules }), { extra, modules })
})

test('copies the event, and copes with cycles, depth and class instances', () => {
  class Span {
    get url() {
      throw new Error('getter')
    }
  }
  const extra = { password: 'secret', span: new Span() }
  extra.self = extra
  const scrubbed = scrub({ extra }).extra
  assert.equal(extra.password, 'secret')
  assert.equal(scrubbed.password, '[redacted]')
  assert.equal(scrubbed.self, scrubbed)
  assert.equal(scrubbed.span, extra.span)

  const nested = `${'['.repeat(5000)}"secret"${']'.repeat(5000)}`
  assert.ok(!scrubBody(nested).includes('secret'))
})

test('runs the callbacks of the app on the scrubbed event', async () => {
  const hint = {}
  const seen = []
  const results = [null, Promise.resolve(null)]
  const own = (...args) => {
    seen.push(args)
    return results[seen.length - 1]
  }
  const callbacks = scrubBeforeSend({
    beforeSend: own,
    beforeSendTransaction: own
  })
  const event = { extra: { password: 'secret' } }
  assert.equal(callbacks.beforeSend(event, hint), null)
  assert.equal(callbacks.beforeSendTransaction(event, hint), results[1])
  for (const [scrubbed, passedHint] of seen) {
    assert.deepEqual(scrubbed, { extra: { password: '[redacted]' } })
    assert.equal(passedHint, hint)
  }
})

test('is on by default and can be turned off', (t) => {
  const init = t.mock.method(Sentry, 'init', () => {})
  const configure = (config) => {
    const sails = { config: {}, log: { info() {}, warn() {} } }
    const hook = defineSentryHook(sails)
    sails.config.sentry = { ...hook.defaults.sentry, dsn: 'dsn', ...config }
    hook.configure()
    return init.mock.calls.at(-1).arguments[0]
  }
  const event = { extra: { password: 'secret' } }
  assert.equal(configure().beforeSend(event).extra.password, '[redacted]')
  assert.equal(configure({ scrubSecrets: false }).beforeSend, undefined)
})
