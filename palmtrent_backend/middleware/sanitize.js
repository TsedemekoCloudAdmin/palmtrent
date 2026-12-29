// Strips MongoDB operator keys ("$gt", "$ne", "$where", ...) from client input so a
// JSON body like { "token": { "$ne": null } } cannot turn an equality lookup into
// an operator query. Values are left untouched; only keys starting with "$" go.

const MAX_DEPTH = 20;

function stripOperatorKeys(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > MAX_DEPTH) return value;
  if (Buffer.isBuffer(value) || value instanceof Date) return value;

  if (Array.isArray(value)) {
    value.forEach(item => stripOperatorKeys(item, depth + 1));
    return value;
  }

  Object.keys(value).forEach(key => {
    if (key.startsWith('$')) {
      delete value[key];
    } else {
      stripOperatorKeys(value[key], depth + 1);
    }
  });
  return value;
}

function sanitizeRequest(req, res, next) {
  if (req.body && typeof req.body === 'object') stripOperatorKeys(req.body);
  if (req.params && typeof req.params === 'object') stripOperatorKeys(req.params);

  // Express 5 exposes req.query as a getter that re-parses on every read, so a
  // sanitized copy has to be pinned onto the request.
  const query = req.query;
  if (query && typeof query === 'object') {
    Object.defineProperty(req, 'query', {
      value: stripOperatorKeys(query),
      writable: true,
      configurable: true,
      enumerable: true
    });
  }

  next();
}

module.exports = {
  sanitizeRequest,
  stripOperatorKeys
};
