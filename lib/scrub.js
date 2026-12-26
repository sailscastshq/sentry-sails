const REDACTED = '[redacted]'
const MAX_DEPTH = 50

// Matched against snake_cased names, so `accessToken`, `access-token` and
// `user[access_token]` all count, while `tokenCount` and `author` do not
const SECRET_NAME =
  /passw(or)?d|passphrase|passcode|((^|_)(sid|pin|otp|pwd|jwt|cvv|cvc)|tokens?|secret|credentials?|cookies?|authorization|signature|csrf|xsrf|(api|private|access|secret|signing|encryption)_?key|(verification|auth|authorization|access|security|reset|login|invite|otp)_?code)\d*$/

// Parts of an event that are not app data. `modules` maps package names, like
// `cookie`, to versions.
const SKIPPED = ['modules', 'sdk', 'debug_meta']

function isSecretName(name) {
  return SECRET_NAME.test(
    name
      .replace(/([a-z\d])([A-Z])/g, '$1_$2')
      .replace(/[^a-z\d]+/gi, '_')
      .replace(/_$/, '')
      .toLowerCase()
  )
}

// `code` is a credential in a request (OAuth, one-time codes), but usually an
// error code everywhere else
function isSecretParam(name) {
  try {
    name = decodeURIComponent(name)
  } catch {
    // Keep the name as it is
  }
  return name.toLowerCase() === 'code' || isSecretName(name)
}

// Flags and counts, like `hasPassword: true` or `max_tokens: 100`, are not
// secrets, but a numeric one-time code is
function isSecret(name, value) {
  if (value === null || value === undefined || value === '') return false
  if (typeof value === 'boolean') return false
  if (typeof value === 'number' && /tokens$/i.test(name)) return false
  return isSecretName(name)
}

/**
 * Match the path segment that follows any of the given paths.
 */
function tokenPathPattern(tokenPaths) {
  const paths = []
    .concat(tokenPaths || [])
    // Accept '/magic-link/:token' as well as 'magic-link'
    .map((path) => path.replace(/\/:[^/]*$/, '').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  // `(?!:)` keeps route patterns, like the `/magic-link/:token` transaction
  return paths.length
    ? new RegExp(`(/(?:${paths.join('|')})/)(?!:)[^/?#\\s"']+`, 'g')
    : null
}

/**
 * Build a function that returns a copy of a Sentry event without cookies,
 * credentials and tokens.
 */
function createScrubber(tokenPaths) {
  const tokenPath = tokenPathPattern(tokenPaths)

  function scrubText(text) {
    if (tokenPath) text = text.replace(tokenPath, `$1${REDACTED}`)
    return text.replace(
      /(^|[?&#])([^=&?#\s"']+)=[^&#\s"']+/g,
      (pair, start, name) =>
        isSecretParam(name) ? `${start}${name}=${REDACTED}` : pair
    )
  }

  function scrub(value, secret = isSecret, depth = 0, seen = new Map()) {
    if (typeof value === 'string') return scrubText(value)
    if (!value || typeof value !== 'object') return value
    if (seen.has(value)) return seen.get(value)
    if (depth > MAX_DEPTH) return REDACTED

    if (Array.isArray(value)) {
      const copy = []
      seen.set(value, copy)
      for (const item of value) copy.push(scrub(item, secret, depth + 1, seen))
      return copy
    }

    // Leave class instances alone, the SDK may still need them
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value

    const copy = {}
    seen.set(value, copy)
    for (const [key, item] of Object.entries(value)) {
      copy[key] = secret(key, item)
        ? REDACTED
        : scrub(item, secret, depth + 1, seen)
    }
    return copy
  }

  function scrubParams(params) {
    return scrub(
      params,
      (name, value) =>
        isSecret(name, value) || (Boolean(value) && isSecretParam(name))
    )
  }

  // A body is what Express parsed, or raw text that Sentry may have cut off
  function scrubBody(body) {
    if (typeof body !== 'string') return scrubParams(body)
    try {
      return JSON.stringify(scrubParams(JSON.parse(body)))
    } catch {
      // Only a URL-encoded form can still be told apart
      const isForm = body.includes('=') && !/[\s"<{]/.test(body)
      return isForm ? scrubText(body) : REDACTED
    }
  }

  function scrubQuery(query) {
    if (!Array.isArray(query)) return scrubParams(query)
    return query.map(([name, value]) => [
      name,
      isSecretParam(name) ? REDACTED : scrub(value)
    ])
  }

  return function scrubEvent(event) {
    const { request, sdkProcessingMetadata, ...rest } = event
    const skipped = {}
    for (const key of SKIPPED) {
      if (key in rest) skipped[key] = rest[key]
      delete rest[key]
    }

    const scrubbed = { ...scrub(rest), ...skipped }

    if (request) {
      const { cookies, data, query_string: query, ...others } = request
      scrubbed.request = scrub(others)
      if (data) scrubbed.request.data = scrubBody(data)
      if (query) scrubbed.request.query_string = scrubQuery(query)
    }

    if (sdkProcessingMetadata) {
      // Internal to the SDK, except for the trace context it sends along
      const { dynamicSamplingContext: trace } = sdkProcessingMetadata
      scrubbed.sdkProcessingMetadata = trace
        ? { ...sdkProcessingMetadata, dynamicSamplingContext: scrub(trace) }
        : sdkProcessingMetadata
    }
    return scrubbed
  }
}

/**
 * Build the `Sentry.init` callbacks that scrub errors and transactions, then
 * hand them to the app's own callbacks.
 */
module.exports = function scrubBeforeSend(config) {
  const scrubEvent = createScrubber(config.tokenPaths)
  const wrap = (own) => (event, hint) =>
    own ? own(scrubEvent(event), hint) : scrubEvent(event)

  return {
    beforeSend: wrap(config.beforeSend),
    beforeSendTransaction: wrap(config.beforeSendTransaction)
  }
}
