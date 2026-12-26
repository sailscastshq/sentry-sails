const assert = require('node:assert/strict')
const { IncomingMessage } = require('node:http')
const { test, beforeEach } = require('node:test')
const defineSentryHook = require('..')

let events
beforeEach(() => (events = []))

/**
 * Load the hook the way Sails does: `sails.middleware` only exists once every
 * hook has loaded. Events are collected in `beforeSend` instead of being sent.
 */
function load({ config, serverError = () => 'sent' } = {}) {
  const listeners = {}
  const logged = []
  const sails = {
    config: {},
    log: {
      info() {},
      verbose() {},
      warn() {},
      error: (...args) => logged.push(args)
    },
    after: (event, fn) => (listeners[event] = fn)
  }
  const hook = defineSentryHook(sails)
  sails.config.sentry = {
    ...hook.defaults.sentry,
    dsn: 'http://key@localhost/1',
    tracesSampleRate: 0,
    beforeSend: (event) => {
      events.push(event)
      return null
    },
    ...config
  }
  hook.configure()
  hook.initialize(() => {})
  sails.middleware = { responses: { serverError } }
  listeners['middleware:registered']()

  const respond = (data, req = new IncomingMessage()) =>
    sails.middleware.responses.serverError.call({ req, res: {} }, data)
  return { sails, logged, respond }
}

/** What was reported, sorted: Sentry processes events asynchronously. */
async function reported(sails) {
  await sails.sentry.flush(1000)
  return events
    .map((event) => event.exception?.values.at(-1).value ?? event.message)
    .sort()
}

test('reports errors passed to res.serverError and still responds', async () => {
  const calls = []
  const { sails, respond } = load({
    serverError(...args) {
      calls.push([this.req, args])
      return 'sent'
    }
  })
  const req = new IncomingMessage()
  const error = new Error('boom')

  assert.equal(respond(error, req), 'sent')
  assert.deepEqual(calls, [[req, [error]]])
  assert.deepEqual(await reported(sails), ['boom'])
  assert.deepEqual(events[0].exception.values[0].mechanism, {
    type: 'sails',
    handled: false
  })
})

test('reports values that are not errors, but not a missing one', async () => {
  const { sails, respond } = load()
  respond('text')
  respond({ problem: 'object' })
  respond(undefined)
  assert.deepEqual(await reported(sails), [
    'Object captured as exception with keys: problem',
    'text'
  ])
})

test('does not report an error the app already captured', async () => {
  const { sails, respond } = load()
  const error = new Error('once')
  sails.sentry.captureException(error)
  respond(error)
  assert.deepEqual(await reported(sails), ['once'])
})

test('responds even when reporting fails', (t) => {
  const { sails, respond } = load()
  t.mock.method(sails.sentry, 'withScope', () => {
    throw new Error('reporting failed')
  })
  assert.equal(respond(new Error('boom')), 'sent')
})

test('names the route of socket and virtual requests', async () => {
  const { sails, respond } = load()
  respond(new Error('boom'), { method: 'GET', url: '/users?page=2' })
  await reported(sails)
  assert.equal(events[0].transaction, 'GET /users')
  assert.equal(events[0].request.method, 'GET')
  assert.equal(events[0].request.url, '/users?page=2')
  assert.equal(events[0].request.query_string, 'page=2')
})

test('does not report sails.log.error by default', async () => {
  const { sails, logged } = load()
  sails.log.error(new Error('logged'))
  assert.equal(logged.length, 1)
  assert.deepEqual(await reported(sails), [])
})

test('captureLogErrors reports sails.log.error', async () => {
  const { sails, logged } = load({ config: { captureLogErrors: true } })
  sails.log.error('Saving failed:', new Error('db down'))
  sails.log.error('Only %s', 'text')
  sails.log.error()
  assert.equal(logged.length, 3)
  assert.deepEqual(await reported(sails), ['Only text', 'db down'])
  const { extra } = events.find((event) => event.exception)
  assert.equal(extra.log, 'Saving failed:')
})

test('captureLogErrors does not report what the response logs again', async () => {
  let sails
  const app = load({
    config: { captureLogErrors: true },
    serverError: (data) => sails.log.error('Sending 500:', data)
  })
  sails = app.sails
  app.respond('text')
  sails.log.error('afterwards')
  assert.equal(app.logged.length, 2)
  assert.deepEqual(await reported(sails), ['afterwards', 'text'])
})
