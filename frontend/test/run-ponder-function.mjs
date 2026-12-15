// Runs the ponder Netlify function on requests read from stdin, with a stand-in for the upstream indexer, and prints
// each response and the request the function sent upstream. Jest can't import ES modules, so
// test/ponder-function.test.ts runs this script with Node.
//
// Input: a JSON array of { method, headers, body }. Output: a JSON array of { status, body, upstream }, where upstream
// is { url, authorization, body } or null if the function sent nothing upstream.
import handler from '../../netlify/functions/ponder.mjs';

const UPSTREAM_URL = 'https://indexer.example.com/graphql';
const UPSTREAM_KEY = 'test-upstream-key';
const UPSTREAM_RESPONSE = { data: { ok: true } };

process.env.PONDER_UPSTREAM_URL = UPSTREAM_URL;
process.env.PONDER_API_TOKEN = UPSTREAM_KEY;

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

let upstream = null;
globalThis.fetch = async (url, init) => {
  upstream = { url: String(url), authorization: init.headers.authorization, body: init.body };
  return new Response(JSON.stringify(UPSTREAM_RESPONSE), { headers: { 'content-type': 'application/json' } });
};

const requests = JSON.parse(await readStdin());
const results = [];

for (const { method, headers, body } of requests) {
  upstream = null;
  const response = await handler(new Request('https://app.example.com/api/ponder', { method, headers, body }));
  results.push({ status: response.status, body: await response.text(), upstream });
}

process.stdout.write(JSON.stringify(results));
