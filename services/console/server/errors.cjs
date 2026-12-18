// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const definitions = {
  unauthenticated: [401, 'Authentication required.'],
  forbidden: [403, 'This action is forbidden.'],
  csrf: [403, 'Invalid CSRF token.'],
  not_found: [404, 'Resource not found.'],
  conflict: [409, 'The state has changed or the action conflicts with current settings.'],
  bot_limits_conflict: [409, 'The limits changed after you opened them.'],
  bot_limits_invalid: [422, 'Send a revision and at least one valid change for this deployment.'],
  bot_limits_value: [422, 'Use an integer from 0 to 100, or clear the value to inherit the default.'],
  bot_limits_unavailable: [503, 'The limits file is unreadable or invalid.'],
  in_use: [409, 'The station is in use.'],
  config_invalid: [422, 'Repair config.json and retry.'],
  invalid: [422, 'Invalid input.'],
  verify_failed: [422, 'Verification failed.'],
  rate_limited: [429, 'Too many attempts. Try again later.'],
  not_implemented: [501, 'This feature is not implemented yet.'],
  internal: [500, 'The console could not complete the request. Check the server configuration.'],
};

class ConsoleError extends Error {
  constructor(code, { field, details } = {}) {
    const [status, message] = definitions[code];
    super(message);
    this.status = status;
    this.body = { error: { code, message, ...(field && { field }), ...(details && { details }) } };
  }
}

function invalid(field) {
  return new ConsoleError('invalid', { field });
}

module.exports = { ConsoleError, invalid };
