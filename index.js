/**
 * sentry-sails hook
 *
 * @description :: A Sails hook for Sentry error tracking and performance monitoring.
 * @docs        :: https://docs.sailscasts.com/sentry-sails
 */
const Sentry = require('@sentry/node')
const { captureServerError, captureLog } = require('./lib/capture')

module.exports = function defineSentryHook(sails) {
  return {
    defaults: {
      sentry: {
        captureLogErrors: false,
        tracesSampleRate: 1.0,
        profilesSampleRate: 1.0,
        environment: process.env.NODE_ENV || 'development',
        release: process.env.SENTRY_RELEASE,
        sendDefaultPii: true
      }
    },

    configure: function () {
      // Initialize Sentry early, BEFORE Express is loaded by the http hook
      const config = sails.config.sentry
      const dsn = config.dsn || process.env.SENTRY_DSN

      if (!dsn) {
        sails.log.warn(
          'sentry-sails: No DSN configured. Sentry will not capture errors.'
        )
        sails.log.warn(
          'sentry-sails: Set SENTRY_DSN environment variable or configure dsn in config/sentry.js'
        )
        return
      }

      Sentry.init({
        dsn,
        environment: config.environment,
        tracesSampleRate: config.tracesSampleRate,
        profilesSampleRate: config.profilesSampleRate,
        sendDefaultPii: config.sendDefaultPii,
        ...config
      })

      sails.sentry = Sentry
      sails.log.info('sentry-sails: Initialized successfully')
    },

    initialize: function (done) {
      const dsn = sails.config.sentry.dsn || process.env.SENTRY_DSN

      if (!dsn) {
        return done()
      }

      // Attach the Express error handler after the app is ready
      sails.after('hook:http:loaded', () => {
        Sentry.setupExpressErrorHandler(sails.hooks.http.app)
        sails.log.verbose('sentry-sails: Express error handler attached')
      })

      // True while a response whose error was already reported is being sent
      let responding = false

      // Sails answers route and action errors itself, through
      // `res.serverError()`, so they never reach the Express error handler.
      // Every `res.serverError` is bound from `sails.middleware.responses`,
      // which exists once all hooks have loaded.
      sails.after('middleware:registered', () => {
        const responses = sails.middleware.responses
        const serverError = responses && responses.serverError
        if (typeof serverError !== 'function') return

        responses.serverError = function (data) {
          if (data === undefined) return serverError.apply(this, arguments)

          captureServerError(sails, data, this && this.req)
          responding = true
          try {
            return serverError.apply(this, arguments)
          } finally {
            responding = false
          }
        }
      })

      if (sails.config.sentry.captureLogErrors) {
        const logError = sails.log.error
        sails.log.error = function (...args) {
          // The response logs the error that was just reported
          if (!responding) captureLog(sails, args)
          return logError.apply(this, args)
        }
      }

      return done()
    }
  }
}
