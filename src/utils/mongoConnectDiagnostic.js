const DATABASE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const ERROR_NAME = /^(?:Mongo[A-Za-z]+|Error|TypeError|RangeError)$/;
const TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MAX_CAUSES = 6;
const MAX_DEPTH = 5;

const CATEGORIES = Object.freeze([
  'authentication',
  'invalid_uri',
  'tls',
  'dns',
  'network_timeout',
  'network',
  'database_mismatch',
  'server_selection_timeout',
  'server_selection',
  'unknown',
]);

const SPECIFICITY = new Map(CATEGORIES.map((category, index) => [category, index]));

function boundedInteger(value, max) {
  return Number.isInteger(value) && value >= 0 && value <= max ? value : null;
}

function allowToken(value) {
  return typeof value === 'string' && TOKEN.test(value) ? value : null;
}

function allowErrorName(error) {
  const name = error?.name || error?.constructor?.name;
  return typeof name === 'string' && ERROR_NAME.test(name) ? name : 'Error';
}

function allowCode(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1_000_000) {
    return value;
  }
  return allowToken(value);
}

function textOf(error) {
  return typeof error?.message === 'string' ? error.message : '';
}

/** Classifies one error node. The message is used only to choose a category and is not returned. */
function classifyNode(error) {
  const name = allowErrorName(error);
  const code = error?.code;
  const codeName = allowToken(error?.codeName);
  const syscall = allowToken(error?.syscall);
  const text = textOf(error);

  if (code === 18 || codeName === 'AuthenticationFailed' || /authentication failed/i.test(text)) {
    return 'authentication';
  }
  if (
    name === 'MongoParseError' ||
    /unescaped|invalid (?:scheme|connection string)|password contains/i.test(text)
  ) {
    return 'invalid_uri';
  }
  if (/does not match configured database/i.test(text)) return 'database_mismatch';
  if (
    syscall === 'getaddrinfo' ||
    syscall === 'querySrv' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    /querySrv|getaddrinfo|ENOTFOUND/i.test(text)
  ) {
    return 'dns';
  }
  if (
    /SSL|TLS|certificate|ERR_SSL|UNABLE_TO_VERIFY|handshake/i.test(text) ||
    (typeof code === 'string' && code.startsWith('ERR_SSL'))
  ) {
    return 'tls';
  }
  if (
    code === 'ETIMEDOUT' ||
    code === 'ETIMEOUT' ||
    code === 'ESOCKETTIMEDOUT' ||
    (/timed out/i.test(text) && name !== 'MongoServerSelectionError')
  ) {
    return 'network_timeout';
  }
  if (name === 'MongoServerSelectionError') {
    return /timed out/i.test(text) ? 'server_selection_timeout' : 'server_selection';
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH'
  ) {
    return 'network';
  }
  return 'unknown';
}

function moreSpecific(current, next) {
  if (!next) return current;
  if (!current) return next;
  return SPECIFICITY.get(next) < SPECIFICITY.get(current) ? next : current;
}

function summarize(error) {
  return {
    errorType: allowErrorName(error),
    errorCode: allowCode(error?.code),
    codeName: allowToken(error?.codeName),
    reason: classifyNode(error),
  };
}

function childErrors(error) {
  const children = [];
  if (error?.cause instanceof Error) children.push(error.cause);
  if (error?.reason instanceof Error) children.push(error.reason);
  const servers = error?.reason?.servers;
  if (servers && typeof servers.forEach === 'function') {
    let seen = 0;
    servers.forEach((server) => {
      if (seen >= 4) return;
      if (server?.error instanceof Error) {
        seen += 1;
        children.push(server.error);
      }
    });
  }
  return children;
}

function collect(error, depth, seen, out) {
  if (!(error instanceof Error) || depth > MAX_DEPTH || seen.has(error) || out.length >= MAX_CAUSES) {
    return;
  }
  seen.add(error);
  out.push(summarize(error));
  for (const child of childErrors(error)) collect(child, depth + 1, seen, out);
}

/**
 * Allowlisted MongoDB connection diagnostic. Raw messages, stacks, URIs, and hostnames are omitted.
 * @param {unknown} error
 * @param {{ durationMs?: number, databaseName?: string, serverSelectionTimeoutMS?: number, connectTimeoutMS?: number, readyState?: number }} [context]
 */
export function describeMongoConnectFailure(error, context = {}) {
  const nodes = [];
  collect(error, 0, new Set(), nodes);
  const reasons = nodes.map((node) => node.reason);
  const reason = reasons.reduce((current, next) => moreSpecific(current, next), null) ?? 'unknown';
  const selectionFailure = reasons.includes('server_selection') || reasons.includes('server_selection_timeout')
    ? reasons.find((item) => item !== 'server_selection' && item !== 'server_selection_timeout' && item !== 'unknown') ??
      (reasons.includes('server_selection_timeout') ? 'server_selection_timeout' : 'server_selection')
    : null;
  const top = nodes[0] ?? summarize(error instanceof Error ? error : new Error('Unknown'));

  return Object.freeze({
    errorType: top.errorType,
    errorCode: top.errorCode,
    codeName: top.codeName,
    reason,
    durationMs: boundedInteger(context.durationMs, 120_000),
    databaseName:
      typeof context.databaseName === 'string' && DATABASE_NAME.test(context.databaseName)
        ? context.databaseName
        : null,
    serverSelectionTimeoutMS: boundedInteger(context.serverSelectionTimeoutMS, 120_000),
    connectTimeoutMS: boundedInteger(context.connectTimeoutMS, 120_000),
    selectionFailure,
    readyState: boundedInteger(context.readyState, 99),
    causes: Object.freeze(nodes.slice(1)),
  });
}
