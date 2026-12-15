import { spawnSync } from 'child_process';
import { join } from 'path';
import { ChainConfig, Umbra, utils } from '@umbracash/umbra-js';

type FunctionRequest = { method?: string; headers?: Record<string, string>; body?: string };
type FunctionResult = {
  status: number;
  body: string;
  upstream: { url: string; authorization: string; body: string } | null;
};

// Runs the ponder function on each request in a separate Node process, since Jest can't import ES modules
function runFunction(requests: FunctionRequest[]): FunctionResult[] {
  const input = requests.map(({ method = 'POST', headers = {}, body }) => ({
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body,
  }));
  const result = spawnSync(process.execPath, [join(__dirname, 'run-ponder-function.mjs')], {
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
  if (result.error) throw new Error(`The function runner could not start: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`The function runner failed: ${result.stderr}`);
  return JSON.parse(result.stdout) as FunctionResult[];
}

const runQuery = (query: string) => runFunction([{ body: JSON.stringify({ query }) }])[0];

// Returns the queries umbra-js sends while scanning, by running its scans against a stand-in that answers two pages
async function umbraJsQueries(): Promise<string[]> {
  const queries: string[] = [];
  const originalFetch = globalThis.fetch;
  const page = (key: string, item: Record<string, string>, hasNextPage: boolean) => ({
    ok: true,
    json: () =>
      Promise.resolve({
        data: { [key]: { items: [item], pageInfo: { hasNextPage, endCursor: hasNextPage ? 'cursor-1' : null } } },
      }),
  });
  const announcement = {
    id: 'announcement-1',
    amount: '10',
    blockNumber: '150',
    ciphertext: '0x01',
    from: '0x0000000000000000000000000000000000000001',
    pkx: '0x02',
    receiver: '0x0000000000000000000000000000000000000003',
    timestamp: '1000',
    token: '0x0000000000000000000000000000000000000004',
    txHash: '0x05',
  };
  const stealthKeyChange = {
    id: 'stealth-key-change-1',
    blockNumber: '150',
    from: '0x0000000000000000000000000000000000000001',
    registrant: '0x0000000000000000000000000000000000000001',
    spendingPubKey: '1',
    spendingPubKeyPrefix: '2',
    timestamp: '1000',
    txHash: '0x05',
    viewingPubKey: '3',
    viewingPubKeyPrefix: '3',
  };

  globalThis.fetch = ((_url: RequestInfo | URL, init?: RequestInit) => {
    const { query } = JSON.parse(String(init?.body)) as { query: string };
    queries.push(query);
    const key = query.includes('stealthKeyChanges(') ? 'stealthKeyChanges' : 'announcements';
    const isFirstPage = !query.includes('after:');
    return Promise.resolve(page(key, key === 'announcements' ? announcement : stealthKeyChange, isFirstPage));
  }) as typeof fetch;

  try {
    const chainConfig: ChainConfig = {
      chainId: 1,
      umbraAddress: '0xFb2dc580Eed955B528407b4d36FfaFe3da685401',
      batchSendAddress: null,
      startBlock: 100,
      subgraphUrl: 'https://app.example.com/api/ponder',
    };
    // The subgraph scan only reads chainConfig, so an Umbra instance needs no provider here
    const umbra = Object.assign(Object.create(Umbra.prototype) as Umbra, { chainConfig });
    const pages: unknown[][] = [];
    for await (const announcements of umbra.fetchAllAnnouncementsFromSubgraph(100, 200)) pages.push(announcements);
    expect(pages).toHaveLength(2);
    await utils.getMostRecentSubgraphStealthKeyChangedEventFromAddress(stealthKeyChange.registrant, chainConfig, {
      startBlock: 100,
      endBlock: 200,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  return queries;
}

// The receive page's checks of the indexer's latest block (getSubgraphHeadBlock in src/pages/AccountReceive.vue)
const receivePageHeadQuery = `{
              _meta {
                status
              }
            }`;
const receivePageLegacyHeadQuery = `{
          _meta {
            block {
              number
              timestamp
            }
          }
        }`;

// The scan in scripts/ponder-smoke-test.ts
const smokeTestQuery = `{
  announcements(
    where: { network: "mainnet" }
    orderBy: "blockNumber"
    orderDirection: "desc"
    limit: 5
  ) {
    items {
      id
      receiver
      blockNumber
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`;

// Queries written on one line, with arguments separated by commas
const oneLineHeadQuery = '{ _meta { status } }';
const oneLineAnnouncementsQuery =
  '{ announcements(where: { network: "mainnet", blockNumber_gte: "100", blockNumber_lte: "200" }, orderBy: "blockNumber", orderDirection: "desc", limit: 500) { items { amount blockNumber ciphertext from pkx receiver timestamp token txHash } } }';

describe('ponder function', () => {
  describe('accepts the queries the app sends', () => {
    let scanQueries: string[];

    beforeAll(async () => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        scanQueries = await umbraJsQueries();
      } finally {
        log.mockRestore();
      }
    });

    it("collects each page of umbra-js's scans", () => {
      expect(scanQueries).toHaveLength(4);
      expect(scanQueries.filter((query) => query.includes('announcements('))).toHaveLength(2);
      expect(scanQueries.filter((query) => query.includes('stealthKeyChanges('))).toHaveLength(2);
      expect(scanQueries.filter((query) => query.includes('after: "cursor-1"'))).toHaveLength(2);
      expect(scanQueries.filter((query) => query.includes('registrant: "0x0000'))).toHaveLength(2);
    });

    it("forwards each page of umbra-js's scans unchanged", () => {
      const results = runFunction(scanQueries.map((query) => ({ body: JSON.stringify({ query }) })));
      results.forEach((result, i) => {
        expect(result.status).toBe(200);
        expect(result.body).toBe(JSON.stringify({ data: { ok: true } }));
        expect(result.upstream?.body).toBe(JSON.stringify({ query: scanQueries[i] }));
      });
    });

    it.each([
      ["the receive page's head check", receivePageHeadQuery],
      ["the receive page's legacy head check", receivePageLegacyHeadQuery],
      ["the smoke test's scan", smokeTestQuery],
      ['a head check on one line', oneLineHeadQuery],
      ['an announcements query on one line', oneLineAnnouncementsQuery],
    ])('forwards %s', (_, query) => {
      const result = runQuery(query);
      expect(result.status).toBe(200);
      expect(result.upstream).toEqual({
        url: 'https://indexer.example.com/graphql',
        authorization: 'Bearer test-upstream-key',
        body: JSON.stringify({ query }),
      });
    });

    it('forwards only the query', () => {
      const [result] = runFunction([
        { body: JSON.stringify({ query: oneLineHeadQuery, variables: { unused: 1 }, operationName: null }) },
      ]);
      expect(result.status).toBe(200);
      expect(result.upstream?.body).toBe(JSON.stringify({ query: oneLineHeadQuery }));
    });
  });

  describe('rejects other queries', () => {
    // An announcements query the function accepts, with `args` replacing or, when null, removing its arguments
    const validArgs: Record<string, string> = {
      where: '{ network: "mainnet" }',
      orderBy: '"blockNumber"',
      orderDirection: '"desc"',
      limit: '10',
    };
    const listQuery = (
      args: Record<string, string | null> = {},
      selection = '{ items { id } }',
      field = 'announcements'
    ) => {
      const merged = Object.entries({ ...validArgs, ...args }).filter(([, value]) => value !== null);
      return `{ ${field}(${merged.map(([name, value]) => `${name}: ${String(value)}`).join(', ')}) ${selection} }`;
    };
    const longQuery = listQuery({}, `{ items { ${Array.from({ length: 300 }, () => 'id').join(' ')} } }`);

    it('accepts the base query', () => {
      expect(runQuery(listQuery()).status).toBe(200);
      expect(runQuery(listQuery({}, '{ items { id } }', 'stealthKeyChanges')).status).toBe(200);
    });

    it.each([
      ['a query that does not parse', '{ announcements {', 'The query could not be parsed.'],
      ['a query far longer than the app sends', longQuery, 'The query could not be parsed.'],
      ['a mutation', `mutation ${listQuery()}`, 'Only query operations are supported.'],
      ['a subscription', `subscription ${listQuery()}`, 'Only query operations are supported.'],
      [
        'two operations',
        'query A { _meta { status } } query B { _meta { status } }',
        'The query must contain exactly one operation.',
      ],
      [
        'a fragment definition',
        `${listQuery({}, '{ ...Page }')} fragment Page on AnnouncementPage { items { id } }`,
        'The query must contain exactly one operation.',
      ],
      ['a fragment spread', listQuery({}, '{ ...Page }'), 'Fragments are not supported.'],
      [
        'an inline fragment',
        listQuery({}, '{ ... on AnnouncementPage { items { id } } }'),
        'Fragments are not supported.',
      ],
      ['a top-level alias', listQuery().replace('announcements', 'page: announcements'), 'Aliases are not supported.'],
      ['a nested alias', listQuery({}, '{ items { key: id } }'), 'Aliases are not supported.'],
      ['__schema', '{ __schema { types { name } } }', 'The field __schema is not supported.'],
      ['__type', '{ __type(name: "Announcement") { name } }', 'The field __type is not supported.'],
      ['__typename', listQuery({}, '{ items { __typename } }'), 'The field __typename is not supported.'],
      [
        'another top-level field',
        listQuery({}, '{ items { id } }', 'erc5564Announcements'),
        'The field erc5564Announcements is not supported.',
      ],
      [
        'two top-level fields',
        `{ _meta { status } ${listQuery().slice(2, -2)} }`,
        'The query must select exactly one top-level field.',
      ],
      ['another field of a list', listQuery({}, '{ totalCount }'), 'The field totalCount is not supported.'],
      ['fields nested 4 deep', listQuery({}, '{ items { id { value } } }'), 'Fields may be nested at most 3 deep.'],
      ['a field directive', listQuery().replace(') {', ') @include(if: true) {'), 'Directives are not supported.'],
      ['an operation directive', 'query @cached { _meta { status } }', 'Directives are not supported.'],
      [
        'variables',
        `query ($network: String!) ${listQuery({ where: '{ network: $network }' })}`,
        'Variables are not supported.',
      ],
      [
        'a variable without a definition',
        listQuery({ where: '{ network: $network }' }),
        'The where filter network must be a string.',
      ],
      ['a missing where', listQuery({ where: null }), 'The where argument is required.'],
      [
        'a where without a network',
        listQuery({ where: '{ blockNumber_gte: "100" }' }),
        'The where filter network is required.',
      ],
      ['a missing orderBy', listQuery({ orderBy: null }), 'The orderBy argument is required.'],
      ['a missing orderDirection', listQuery({ orderDirection: null }), 'The orderDirection argument is required.'],
      ['a missing limit', listQuery({ limit: null }), 'The limit argument is required.'],
      ['a limit above 1000', listQuery({ limit: '1001' }), 'The limit must be an integer from 1 to 1000.'],
      ['a limit of 0', listQuery({ limit: '0' }), 'The limit must be an integer from 1 to 1000.'],
      ['a string limit', listQuery({ limit: '"10"' }), 'The limit must be an integer from 1 to 1000.'],
      ['a float limit', listQuery({ limit: '10.5' }), 'The limit must be an integer from 1 to 1000.'],
      ['another argument', listQuery({ before: '"cursor"' }), 'The argument before is not supported.'],
      [
        'another where filter',
        listQuery({ where: '{ network: "mainnet", receiver: "0x01" }' }),
        'The where filter receiver is not supported.',
      ],
      [
        'a nested where filter',
        listQuery({ where: '{ network: "mainnet", AND: [{ network: "mainnet" }] }' }),
        'The where filter AND is not supported.',
      ],
      [
        'a where filter that is not a string',
        listQuery({ where: '{ network: "mainnet", blockNumber_gte: 100 }' }),
        'The where filter blockNumber_gte must be a string.',
      ],
      ['a where argument that is not an object', listQuery({ where: '"x"' }), 'The where argument must be an object.'],
      ['another orderBy', listQuery({ orderBy: '"amount"' }), 'The orderBy value is not supported.'],
      [
        'another orderDirection',
        listQuery({ orderDirection: '"random"' }),
        'The orderDirection value is not supported.',
      ],
      ['an after that is not a string', listQuery({ after: '1' }), 'The after argument must be a string.'],
      ['an argument on _meta', '{ _meta(network: "mainnet") { status } }', 'The field _meta takes no arguments.'],
      [
        'an argument on a nested field',
        listQuery({}, '{ items(limit: 5) { id } }'),
        'The field items takes no arguments.',
      ],
    ])('rejects %s', (_, query, message) => {
      const result = runQuery(query);
      expect(result).toEqual({ status: 400, body: JSON.stringify({ error: message }), upstream: null });
    });
  });
});
