// Forwards the app's GraphQL queries to the Ponder indexer. It accepts only queries shaped like the ones the app sends,
// as checked by validateQuery below, and forwards just the query text.
import { Kind, parse } from 'graphql';

const MAX_REQUEST_BYTES = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 15_000;

// The shapes of query the proxy accepts. A query is one operation of type `query` with no variables or directives. It
// selects exactly one of the top-level fields below, with no aliases, fragments or fields that start with `__`. Fields
// nest at most MAX_DEPTH deep, counting the top-level field as 1. Only list fields take arguments, as literal values,
// and each list field needs REQUIRED_LIST_ARGUMENTS, with a network in its where filter.
const MAX_DEPTH = 3;
// Parsing stops early on a query far longer than any the app sends.
const MAX_PARSE_TOKENS = 200;
const META_FIELD = '_meta';
const LIST_FIELDS = ['announcements', 'stealthKeyChanges'];
const LIST_SELECTIONS = ['items', 'pageInfo'];
const MAX_LIST_LIMIT = 1000;
const REQUIRED_LIST_ARGUMENTS = ['where', 'orderBy', 'orderDirection', 'limit'];
const WHERE_FIELDS = ['network', 'blockNumber_gte', 'blockNumber_lte', 'registrant'];
const ORDER_BY_VALUES = ['blockNumber'];
const ORDER_DIRECTION_VALUES = ['asc', 'desc'];

const jsonError = (status, message, headers = {}) =>
  new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...headers,
    },
  });

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const isStringIn = (node, values) => node.kind === Kind.STRING && values.includes(node.value);

// Returns why a list field's argument isn't accepted, or null if it is
const checkListArgument = ({ name, value }) => {
  switch (name.value) {
    case 'where':
      if (value.kind !== Kind.OBJECT) return 'The where argument must be an object.';
      for (const field of value.fields) {
        if (!WHERE_FIELDS.includes(field.name.value)) return `The where filter ${field.name.value} is not supported.`;
        if (field.value.kind !== Kind.STRING) return `The where filter ${field.name.value} must be a string.`;
      }
      if (!value.fields.some((field) => field.name.value === 'network')) return 'The where filter network is required.';
      return null;
    case 'orderBy':
      return isStringIn(value, ORDER_BY_VALUES) ? null : 'The orderBy value is not supported.';
    case 'orderDirection':
      return isStringIn(value, ORDER_DIRECTION_VALUES) ? null : 'The orderDirection value is not supported.';
    case 'limit': {
      const limit = value.kind === Kind.INT ? Number(value.value) : NaN;
      return limit >= 1 && limit <= MAX_LIST_LIMIT ? null : `The limit must be an integer from 1 to ${MAX_LIST_LIMIT}.`;
    }
    case 'after':
      return value.kind === Kind.STRING ? null : 'The after argument must be a string.';
    default:
      return `The argument ${name.value} is not supported.`;
  }
};

// Returns why a selection set isn't accepted, or null if it is. `allowedNames` lists the field names accepted at this
// level, or is null to accept any name.
const checkSelections = (selectionSet, depth, allowedNames) => {
  for (const selection of selectionSet.selections) {
    if (selection.kind !== Kind.FIELD) return 'Fragments are not supported.';
    if (selection.alias) return 'Aliases are not supported.';
    if (selection.directives.length > 0) return 'Directives are not supported.';

    const name = selection.name.value;
    if (name.startsWith('__')) return `The field ${name} is not supported.`;
    if (allowedNames && !allowedNames.includes(name)) return `The field ${name} is not supported.`;
    if (depth > MAX_DEPTH) return `Fields may be nested at most ${MAX_DEPTH} deep.`;

    const isListField = depth === 1 && LIST_FIELDS.includes(name);
    if (!isListField && selection.arguments.length > 0) return `The field ${name} takes no arguments.`;
    for (const argument of selection.arguments) {
      const error = checkListArgument(argument);
      if (error) return error;
    }
    if (isListField) {
      const argumentNames = selection.arguments.map((argument) => argument.name.value);
      const missing = REQUIRED_LIST_ARGUMENTS.find((argument) => !argumentNames.includes(argument));
      if (missing) return `The ${missing} argument is required.`;
    }

    if (selection.selectionSet) {
      const error = checkSelections(selection.selectionSet, depth + 1, isListField ? LIST_SELECTIONS : null);
      if (error) return error;
    }
  }
  return null;
};

// Returns why a query isn't accepted, or null if it is
const validateQuery = (query) => {
  let document;
  try {
    document = parse(query, { noLocation: true, maxTokens: MAX_PARSE_TOKENS });
  } catch {
    return 'The query could not be parsed.';
  }

  if (document.definitions.length !== 1) return 'The query must contain exactly one operation.';
  const [operation] = document.definitions;
  if (operation.kind !== Kind.OPERATION_DEFINITION) return 'Fragments are not supported.';
  if (operation.operation !== 'query') return 'Only query operations are supported.';
  if (operation.variableDefinitions.length > 0) return 'Variables are not supported.';
  if (operation.directives.length > 0) return 'Directives are not supported.';
  if (operation.selectionSet.selections.length !== 1) return 'The query must select exactly one top-level field.';

  return checkSelections(operation.selectionSet, 1, [META_FIELD, ...LIST_FIELDS]);
};

const readGraphQlRequest = async (request) => {
  const contentType = request.headers.get('content-type') || '';
  if (contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return { error: jsonError(415, 'Content-Type must be application/json.') };
  }

  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
    return { error: jsonError(413, 'Request body is too large.') };
  }

  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0) {
    return { error: jsonError(400, 'Request body is required.') };
  }
  if (bytes.byteLength > MAX_REQUEST_BYTES) {
    return { error: jsonError(413, 'Request body is too large.') };
  }

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { error: jsonError(400, 'Request body must be valid JSON.') };
  }

  if (!isObject(payload) || typeof payload.query !== 'string' || payload.query.trim() === '') {
    return { error: jsonError(400, 'A non-empty GraphQL query is required.') };
  }
  if ('variables' in payload && payload.variables !== null && !isObject(payload.variables)) {
    return { error: jsonError(400, 'GraphQL variables must be an object.') };
  }
  if ('operationName' in payload && payload.operationName !== null && typeof payload.operationName !== 'string') {
    return { error: jsonError(400, 'GraphQL operationName must be a string.') };
  }

  const queryError = validateQuery(payload.query);
  if (queryError) {
    return { error: jsonError(400, queryError) };
  }

  return { body: JSON.stringify({ query: payload.query }) };
};

export default async (request) => {
  if (request.method !== 'POST') {
    return jsonError(405, 'Method not allowed.', { allow: 'POST' });
  }

  const upstreamUrl = (process.env.PONDER_UPSTREAM_URL || '').trim();
  const apiToken = process.env.PONDER_API_TOKEN;
  if (!upstreamUrl || !apiToken) {
    return jsonError(503, 'Ponder proxy is not configured.');
  }

  let parsedUpstreamUrl;
  try {
    parsedUpstreamUrl = new URL(upstreamUrl);
  } catch {
    return jsonError(503, 'Ponder proxy is not configured.');
  }
  if (parsedUpstreamUrl.protocol !== 'https:') {
    return jsonError(503, 'Ponder proxy is not configured.');
  }

  const parsedRequest = await readGraphQlRequest(request);
  if (parsedRequest.error) return parsedRequest.error;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  timeout.unref?.();

  try {
    const upstreamResponse = await fetch(parsedUpstreamUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${apiToken}`,
        'content-type': 'application/json',
      },
      body: parsedRequest.body,
      signal: controller.signal,
    });
    const responseBody = await upstreamResponse.arrayBuffer();
    const contentType = upstreamResponse.headers.get('content-type');

    return new Response(responseBody.byteLength === 0 ? null : responseBody, {
      status: upstreamResponse.status,
      headers: contentType ? { 'content-type': contentType } : undefined,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return jsonError(504, 'Ponder request timed out.');
    }
    return jsonError(502, 'Ponder request failed.');
  } finally {
    clearTimeout(timeout);
  }
};

export const config = {
  path: '/api/ponder',
  rateLimit: {
    action: 'rate_limit',
    windowLimit: 300,
    windowSize: 60,
    aggregateBy: ['ip', 'domain'],
  },
};
