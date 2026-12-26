const { IncomingMessage } = require('http')
const util = require('util')
const Sentry = require('@sentry/node')

/**
 * Report a value passed to `res.serverError()`. Sentry ignores an object it has
 * already captured, so an error the app captured itself is not sent twice.
 */
function captureServerError(sails, data, req) {
  try {
    Sentry.withScope((scope) => {
      // Socket and virtual requests are unknown to Sentry's HTTP integration
      if (req && !(req instanceof IncomingMessage)) {
        const [path, query] = String(req.url).split('?')
        scope.setTransactionName(`${req.method} ${path}`)
        scope.setSDKProcessingMetadata({
          normalizedRequest: {
            method: req.method,
            url: req.url,
            query_string: query,
            data: undefined
          }
        })
      }
      Sentry.captureException(data, {
        mechanism: { type: 'sails', handled: false }
      })
    })
  } catch (error) {
    // Never let reporting get in the way of the response
    sails.log.verbose('sentry-sails: Could not report an error:', error)
  }
}

/**
 * Report the arguments of a `sails.log.error()` call: errors as exceptions,
 * anything else as a message.
 */
function captureLog(sails, args) {
  try {
    const errors = args.filter((arg) => util.types.isNativeError(arg))
    const message = util.format(...args.filter((arg) => !errors.includes(arg)))
    for (const error of errors) {
      Sentry.captureException(error, { extra: { log: message } })
    }
    if (!errors.length && message.trim()) {
      Sentry.captureMessage(message, 'error')
    }
  } catch (error) {
    sails.log.verbose('sentry-sails: Could not report a log:', error)
  }
}

module.exports = { captureServerError, captureLog }
