import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { describe, expect, it } from '@effect/vitest';
import * as Clock from 'effect/Clock';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Console from 'effect/Console';
import * as CliOutput from 'effect/cli/CliOutput';
import * as Command from 'effect/cli/Command';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FileSystem from 'effect/FileSystem';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as Path from 'effect/Path';
import * as Queue from 'effect/Queue';
import * as TestClock from 'effect/testing/TestClock';
import { strToU8, zipSync } from 'fflate';
import packageJson from '../package.json' with { type: 'json' };
import { cli, type Failure, withJsonErrors } from './cli.ts';

const BIN_PATH = fileURLToPath(new URL('./bin.ts', import.meta.url));
const POLL_INTERVAL_MS = 5_000;

const TOKEN = 'ya29.test-token-never-printed';
const PUBLISHER = 'pub-1';
const ITEM = 'abcdefghijklmnopabcdefghijklmnop';
const ITEM_URL = `https://chromewebstore.googleapis.com/v2/publishers/${PUBLISHER}/items/${ITEM}`;
const UPLOAD_URL = `https://chromewebstore.googleapis.com/upload/v2/publishers/${PUBLISHER}/items/${ITEM}:upload`;

type Call = {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: Uint8Array;
};
type Reply = { readonly status?: number; readonly json?: unknown; readonly text?: string };

/** The store's status for a published and an optionally submitted revision. */
const itemStatus = ({
  published,
  submitted,
  upload,
}: {
  readonly published?: string;
  readonly submitted?: { readonly state: string; readonly version: string };
  readonly upload?: string;
}) => ({
  itemId: ITEM,
  ...(published !== undefined && {
    publishedItemRevisionStatus: {
      state: 'PUBLISHED',
      distributionChannels: [{ deployPercentage: 100, crxVersion: published }],
    },
  }),
  ...(submitted !== undefined && {
    submittedItemRevisionStatus: {
      state: submitted.state,
      distributionChannels: [{ deployPercentage: 100, crxVersion: submitted.version }],
    },
  }),
  ...(upload !== undefined && { lastAsyncUploadState: upload }),
});

const makeCliHarness = (args: ReadonlyArray<string>, respond: (call: Call) => Reply) => {
  const calls: Call[] = [];
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const call: Call = {
      url: input.toString(),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: init?.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array(),
    };
    calls.push(call);
    const { status = 200, json, text } = respond(call);
    const body = (() => {
      if (text !== undefined) return text;
      if (json !== undefined) return JSON.stringify(json);
      return null;
    })();
    return new Response(body, { status });
  };
  const program = Effect.exit(Command.runWith(cli, { version: 'test' })(args)).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fakeFetch))),
        CliOutput.layer(withJsonErrors(CliOutput.defaultFormatter({ colors: false }))),
        ConfigProvider.layer(ConfigProvider.fromUnknown({ CHROME_WEB_STORE_ACCESS_TOKEN: TOKEN })),
      ),
    ),
    Effect.provideService(Console.Console, {
      ...console,
      log: (...parts: unknown[]) => stdoutLines.push(parts.join(' ')),
      error: (...parts: unknown[]) => stderrLines.push(parts.join(' ')),
    }),
  );
  const finalize = <A, E>(exit: Exit.Exit<A, E>) => {
    const stdout = stdoutLines.join('\n');
    const stderr = stderrLines.join('\n');
    expect(`${stdout}\n${stderr}`).not.toContain(TOKEN);
    for (const call of calls) {
      expect(call.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    }
    return { exit, calls, stdout, stderr };
  };
  return { program, calls, finalize };
};

/** Runs a non-polling CLI command directly without stepping the clock. */
const runCli = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  respond: (call: Call) => Reply,
) {
  const { program, finalize } = makeCliHarness(args, respond);
  return finalize(yield* program);
});

/** Runs the CLI under a `TestClock` that signals each registered sleep so polling tests advance deterministically. */
const startPollingCli = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  respond: (call: Call) => Reply,
) {
  const baseClock = yield* TestClock.testClockWith(Effect.succeed);
  const sleepDurations = yield* Queue.unbounded<number>();
  const trackedClock: TestClock.TestClock = {
    ...baseClock,
    sleep: duration =>
      Effect.suspend(() => {
        Queue.offerUnsafe(sleepDurations, Duration.toMillis(duration));
        return baseClock.sleep(duration);
      }),
  };
  const { program, calls, finalize } = makeCliHarness(args, respond);
  const fiber = yield* program.pipe(
    Effect.provideService(Clock.Clock, trackedClock),
    Effect.forkChild,
  );
  const awaitSleep = (targetMs: number): Effect.Effect<void> =>
    Queue.take(sleepDurations).pipe(
      Effect.flatMap(ms => (ms === targetMs ? Effect.void : awaitSleep(targetMs))),
    );
  const awaitNextPollSleep = () =>
    Effect.raceFirst(
      awaitSleep(POLL_INTERVAL_MS).pipe(Effect.as('sleeping' as const)),
      Fiber.await(fiber).pipe(Effect.as('done' as const)),
    );
  const join = () => Fiber.join(fiber).pipe(Effect.map(finalize));
  return { fiber, calls, awaitNextPollSleep, join };
});

/** A zip with a manifest of `version`, written to a scoped temp directory. */
const zipOf = Effect.fnUntraced(function* (version: string) {
  const bytes = zipSync({
    'manifest.json': strToU8(JSON.stringify({ manifest_version: 3, version })),
    'background.js': strToU8('// background'),
  });
  const file = yield* writeTempFile('extension.zip', bytes);
  return { file, bytes };
});

const writeTempFile = Effect.fnUntraced(function* (name: string, bytes: Uint8Array) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(yield* fs.makeTempDirectoryScoped(), name);
  yield* fs.writeFile(file, bytes);
  return file;
}, Effect.provide(NodeServices.layer));

const publishArgs = (zip: string, ...more: string[]) => [
  'chrome',
  'publish',
  '--publisher-id',
  PUBLISHER,
  '--item-id',
  ITEM,
  '--zip',
  zip,
  ...more,
];

const route = ({ method, url }: Call) =>
  `${method} ${url.replace(ITEM_URL, '').replace(UPLOAD_URL, 'upload')}`;

const jsonBody = ({ body }: Call): unknown => JSON.parse(new TextDecoder().decode(body));

/** The JSON failure line in the captured stderr. */
const failure = (stderr: string): Failure => {
  const line = stderr.split('\n').find(text => text.startsWith('{"error"'));
  if (line === undefined) throw new Error(`no failure line in: ${stderr}`);
  return JSON.parse(line).error;
};

describe('chrome publish', () => {
  it.effect.each([
    {
      label: 'version already published',
      zipVersion: '1.2.0',
      status: itemStatus({ published: '1.2.0' }),
      expected: {
        outcome: 'already-on-store',
        version: '1.2.0',
        revision: 'published',
        state: 'PUBLISHED',
      },
    },
    {
      label: 'version already published while a newer version is staged',
      zipVersion: '1.2.0',
      status: itemStatus({
        published: '1.2.0',
        submitted: { state: 'STAGED', version: '1.3.0' },
      }),
      expected: {
        outcome: 'already-on-store',
        version: '1.2.0',
        revision: 'published',
        state: 'PUBLISHED',
      },
    },
    {
      label: 'version already submitted and staged',
      zipVersion: '1.3.0',
      status: itemStatus({
        published: '1.2.0',
        submitted: { state: 'STAGED', version: '1.3.0' },
      }),
      expected: {
        outcome: 'already-on-store',
        version: '1.3.0',
        revision: 'submitted',
        state: 'STAGED',
      },
    },
    {
      label: 'equivalent shorter version (1.3 vs 1.3.0 PENDING_REVIEW)',
      zipVersion: '1.3',
      status: itemStatus({
        published: '1.2.0',
        submitted: { state: 'PENDING_REVIEW', version: '1.3.0' },
      }),
      expected: {
        outcome: 'already-on-store',
        version: '1.3',
        revision: 'submitted',
        state: 'PENDING_REVIEW',
      },
    },
  ])('skips $label without calling any write endpoint', ({ zipVersion, status, expected }) =>
    Effect.gen(function* () {
      const { file } = yield* zipOf(zipVersion);
      const { exit, calls, stdout } = yield* runCli(publishArgs(file), () => ({ json: status }));
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(calls.map(route)).toEqual(['GET :fetchStatus']);
      expect(JSON.parse(stdout)).toEqual(expected);
    }),
  );

  it.effect.each([
    {
      label: 'older than a staged submission',
      zipVersion: '1.10.0',
      status: itemStatus({
        published: '1.9.0',
        submitted: { state: 'STAGED', version: '1.11.0' },
      }),
      expectedMessage: '1.10.0 is older than 1.11.0, already submitted (STAGED)',
    },
    {
      label: 'older than the published revision when no submission exists',
      zipVersion: '1.9.0',
      status: itemStatus({ published: '1.10.0' }),
      expectedMessage: '1.9.0 is older than 1.10.0, already published (PUBLISHED)',
    },
  ])('refuses a version $label, sending nothing else', ({ zipVersion, status, expectedMessage }) =>
    Effect.gen(function* () {
      const { file } = yield* zipOf(zipVersion);
      const { exit, calls, stdout, stderr } = yield* runCli(publishArgs(file), () => ({
        json: status,
      }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(stdout).toBe('');
      expect(calls.map(route)).toEqual(['GET :fetchStatus']);
      expect(failure(stderr)).toEqual({ code: 'StaleVersionError', message: expectedMessage });
    }),
  );

  it.effect(
    'stops after reading status under --dry-run without cancelling an open submission',
    () =>
      Effect.gen(function* () {
        const status = itemStatus({
          published: '1.2.0',
          submitted: { state: 'STAGED', version: '1.3.0' },
        });
        const { file } = yield* zipOf('1.4.0');
        const { exit, calls, stdout } = yield* runCli(publishArgs(file, '--dry-run'), () => ({
          json: status,
        }));
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(calls.map(route)).toEqual(['GET :fetchStatus']);
        expect(JSON.parse(stdout)).toEqual({ outcome: 'dry-run', version: '1.4.0', status });
      }),
  );

  it.effect('still refuses a stale version under --dry-run', () =>
    Effect.gen(function* () {
      const { file } = yield* zipOf('1.1.0');
      const { exit, calls, stdout, stderr } = yield* runCli(publishArgs(file, '--dry-run'), () => ({
        json: itemStatus({ published: '1.2.0' }),
      }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(stdout).toBe('');
      expect(calls.map(route)).toEqual(['GET :fetchStatus']);
      expect(failure(stderr)).toEqual({
        code: 'StaleVersionError',
        message: '1.1.0 is older than 1.2.0, already published (PUBLISHED)',
      });
    }),
  );

  it.effect.each(['STAGED', 'PENDING_REVIEW'])(
    'cancels an open %s submission of an older version, uploads exact zip bytes, and submits STAGED_PUBLISH',
    state =>
      Effect.gen(function* () {
        const { file, bytes } = yield* zipOf('1.4.0');
        const { exit, calls, stdout } = yield* runCli(
          publishArgs(file, '--publish-type', 'staged'),
          call => {
            if (route(call) === 'GET :fetchStatus') {
              return {
                json: itemStatus({ published: '1.2.0', submitted: { state, version: '1.3.0' } }),
              };
            }
            if (route(call) === 'POST :cancelSubmission') return { status: 200 };
            if (route(call) === 'POST upload') {
              return { json: { crxVersion: '1.4.0', uploadState: 'SUCCEEDED' } };
            }
            return { json: { state: 'PENDING_REVIEW' } };
          },
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(calls.map(route)).toEqual([
          'GET :fetchStatus',
          'POST :cancelSubmission',
          'POST upload',
          'POST :publish',
        ]);
        expect(calls[2]?.headers.get('content-type')).toBe('application/zip');
        expect(calls[2]?.body).toEqual(bytes);
        expect(jsonBody(calls[3]!)).toEqual({ publishType: 'STAGED_PUBLISH' });
        expect(JSON.parse(stdout)).toEqual({
          outcome: 'submitted',
          version: '1.4.0',
          publishType: 'STAGED_PUBLISH',
          state: 'PENDING_REVIEW',
          warnings: [],
        });
      }),
  );

  it.effect.each(['REJECTED', 'CANCELLED'])(
    'resubmits the same version without cancelling when the prior submission was %s',
    state =>
      Effect.gen(function* () {
        const { file } = yield* zipOf('1.3.0');
        const { exit, calls, stdout } = yield* runCli(publishArgs(file), call => {
          if (route(call) === 'GET :fetchStatus') {
            return {
              json: itemStatus({ published: '1.2.0', submitted: { state, version: '1.3.0' } }),
            };
          }
          if (route(call) === 'POST upload') {
            return { json: { crxVersion: '1.3.0', uploadState: 'SUCCEEDED' } };
          }
          return { json: { state: 'PENDING_REVIEW' } };
        });
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(calls.map(route)).toEqual(['GET :fetchStatus', 'POST upload', 'POST :publish']);
        expect(jsonBody(calls[2]!)).toEqual({ publishType: 'DEFAULT_PUBLISH' });
        expect(JSON.parse(stdout)).toEqual({
          outcome: 'submitted',
          version: '1.3.0',
          publishType: 'DEFAULT_PUBLISH',
          state: 'PENDING_REVIEW',
          warnings: [],
        });
      }),
  );

  it.effect('stops before uploading or publishing when cancelling the open submission fails', () =>
    Effect.gen(function* () {
      const refusal = { error: { code: 400, message: 'Cannot cancel submission' } };
      const { file } = yield* zipOf('1.4.0');
      const { exit, calls, stdout, stderr } = yield* runCli(publishArgs(file), call => {
        if (route(call) === 'GET :fetchStatus') {
          return {
            json: itemStatus({
              published: '1.2.0',
              submitted: { state: 'PENDING_REVIEW', version: '1.3.0' },
            }),
          };
        }
        return { status: 400, json: refusal };
      });
      expect(Exit.isFailure(exit)).toBe(true);
      expect(stdout).toBe('');
      expect(calls.map(route)).toEqual(['GET :fetchStatus', 'POST :cancelSubmission']);
      expect(failure(stderr)).toEqual({
        code: 'StoreResponseError',
        message: `POST /v2/publishers/${PUBLISHER}/items/${ITEM}:cancelSubmission answered 400`,
        status: 400,
        body: refusal,
      });
    }),
  );

  it.effect(
    'polls an upload every 5 seconds until it succeeds, submits DEFAULT_PUBLISH, and prints warnings',
    () =>
      Effect.gen(function* () {
        const uploadStates = [undefined, 'IN_PROGRESS', 'IN_PROGRESS', 'SUCCEEDED'];
        const warnings = [
          { reason: 'BROAD_HOST', description: 'Broad hosts' },
          { reason: 'UNDECLARED_PERMISSION' },
        ];
        const { file } = yield* zipOf('1.4.0');
        const polling = yield* startPollingCli(publishArgs(file), call => {
          if (route(call) === 'GET :fetchStatus') {
            return { json: itemStatus({ published: '1.2.0', upload: uploadStates.shift() }) };
          }
          if (route(call) === 'POST upload') return { json: { uploadState: 'IN_PROGRESS' } };
          return { json: { state: 'PENDING_REVIEW', warningInfo: { warnings } } };
        });

        expect(yield* polling.awaitNextPollSleep()).toBe('sleeping');
        expect(polling.calls.map(route)).toEqual(['GET :fetchStatus', 'POST upload']);

        yield* TestClock.adjust('4 seconds');
        expect(polling.calls.map(route)).toEqual(['GET :fetchStatus', 'POST upload']);

        yield* TestClock.adjust('1 second');
        expect(yield* polling.awaitNextPollSleep()).toBe('sleeping');
        expect(polling.calls.map(route)).toEqual([
          'GET :fetchStatus',
          'POST upload',
          'GET :fetchStatus',
        ]);

        yield* TestClock.adjust('5 seconds');
        expect(yield* polling.awaitNextPollSleep()).toBe('sleeping');
        expect(polling.calls.map(route)).toEqual([
          'GET :fetchStatus',
          'POST upload',
          'GET :fetchStatus',
          'GET :fetchStatus',
        ]);

        yield* TestClock.adjust('5 seconds');
        const { exit, calls, stdout, stderr } = yield* polling.join();
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(calls.map(route)).toEqual([
          'GET :fetchStatus',
          'POST upload',
          'GET :fetchStatus',
          'GET :fetchStatus',
          'GET :fetchStatus',
          'POST :publish',
        ]);
        expect(jsonBody(calls[5]!)).toEqual({ publishType: 'DEFAULT_PUBLISH' });
        expect(stderr.split('\n')).toEqual(
          expect.arrayContaining([
            'Warning: BROAD_HOST: Broad hosts',
            'Warning: UNDECLARED_PERMISSION',
          ]),
        );
        expect(JSON.parse(stdout)).toEqual({
          outcome: 'submitted',
          version: '1.4.0',
          publishType: 'DEFAULT_PUBLISH',
          state: 'PENDING_REVIEW',
          warnings,
        });
      }),
  );

  it.effect.each([
    { label: 'FAILED uploadState', reply: { uploadState: 'FAILED' }, expectedState: 'FAILED' },
    { label: 'missing uploadState', reply: {}, expectedState: 'no upload state' },
  ])(
    'fails without polling or publishing when upload immediately returns $label',
    ({ reply, expectedState }) =>
      Effect.gen(function* () {
        const { file } = yield* zipOf('1.4.0');
        const { exit, calls, stdout, stderr } = yield* runCli(publishArgs(file), call =>
          route(call) === 'GET :fetchStatus'
            ? { json: itemStatus({ published: '1.2.0' }) }
            : { json: reply },
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(stdout).toBe('');
        expect(calls.map(route)).toEqual(['GET :fetchStatus', 'POST upload']);
        expect(failure(stderr)).toEqual({
          code: 'UploadFailedError',
          message: `The store did not accept the package: ${expectedState}`,
        });
      }),
  );

  it.effect('fails, submitting nothing, when polling finishes with FAILED', () =>
    Effect.gen(function* () {
      const { file } = yield* zipOf('1.4.0');
      const polling = yield* startPollingCli(publishArgs(file), call =>
        route(call) === 'GET :fetchStatus'
          ? { json: itemStatus({ published: '1.2.0', upload: 'FAILED' }) }
          : { json: { uploadState: 'IN_PROGRESS' } },
      );

      expect(yield* polling.awaitNextPollSleep()).toBe('sleeping');
      yield* TestClock.adjust('5 seconds');
      const { exit, calls, stdout, stderr } = yield* polling.join();
      expect(Exit.isFailure(exit)).toBe(true);
      expect(calls.map(route)).toEqual(['GET :fetchStatus', 'POST upload', 'GET :fetchStatus']);
      expect(stdout).toBe('');
      expect(failure(stderr)).toEqual({
        code: 'UploadFailedError',
        message: 'The store did not accept the package: FAILED',
      });
    }),
  );

  it.effect('fails without publishing when the store is still processing after 10 minutes', () =>
    Effect.gen(function* () {
      const { file } = yield* zipOf('1.4.0');
      const polling = yield* startPollingCli(publishArgs(file), call =>
        route(call) === 'POST upload'
          ? { json: { uploadState: 'IN_PROGRESS' } }
          : { json: itemStatus({ published: '1.2.0', upload: 'IN_PROGRESS' }) },
      );

      for (let step = 0; step < 119; step++) {
        expect(yield* polling.awaitNextPollSleep()).toBe('sleeping');
        yield* TestClock.adjust('5 seconds');
      }
      expect(yield* polling.awaitNextPollSleep()).toBe('sleeping');
      yield* TestClock.adjust('4 seconds');
      expect(polling.fiber.pollUnsafe()).toBeUndefined();

      yield* TestClock.adjust('1 second');
      const { exit, calls, stdout, stderr } = yield* polling.join();
      expect(Exit.isFailure(exit)).toBe(true);
      expect(stdout).toBe('');
      expect(calls.map(route)).not.toContain('POST :publish');
      expect(failure(stderr)).toEqual({
        code: 'UploadFailedError',
        message: 'The store was still processing the package after 10m',
      });
    }),
  );

  it.effect('fails with InReviewError when the store refuses an upload to an item in review', () =>
    Effect.gen(function* () {
      // A new item's first version, submitted on the dashboard: its status shows no revision.
      const refusal = {
        error: {
          code: 400,
          message: 'You may not edit or publish an item that is in review.',
          status: 'FAILED_PRECONDITION',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'NOT_UPDATEABLE',
              domain: 'chromewebstore.googleapis.com',
            },
          ],
        },
      };
      const { file } = yield* zipOf('0.1.0');
      const { exit, calls, stdout, stderr } = yield* runCli(publishArgs(file), call =>
        route(call) === 'GET :fetchStatus'
          ? { json: itemStatus({}) }
          : { status: 400, json: refusal },
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(stdout).toBe('');
      expect(calls.map(route)).toEqual(['GET :fetchStatus', 'POST upload']);
      expect(failure(stderr)).toEqual({
        code: 'InReviewError',
        message:
          "0.1.0 was not uploaded: the item is in review, which its status doesn't show (a new item's first version, submitted on the dashboard). Rerun once the review ends.",
      });
    }),
  );

  it.effect(
    'keeps StoreResponseError when the store refuses an upload for a reason other than NOT_UPDATEABLE',
    () =>
      Effect.gen(function* () {
        const refusal = {
          error: {
            code: 400,
            message: 'Invalid package',
            details: [{ reason: 'INVALID_PACKAGE' }],
          },
        };
        const { file } = yield* zipOf('1.4.0');
        const { exit, calls, stdout, stderr } = yield* runCli(publishArgs(file), call =>
          route(call) === 'GET :fetchStatus'
            ? { json: itemStatus({ published: '1.2.0' }) }
            : { status: 400, json: refusal },
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(stdout).toBe('');
        expect(calls.map(route)).toEqual(['GET :fetchStatus', 'POST upload']);
        expect(failure(stderr)).toEqual({
          code: 'StoreResponseError',
          message: `POST /upload/v2/publishers/${PUBLISHER}/items/${ITEM}:upload answered 400`,
          status: 400,
          body: refusal,
        });
      }),
  );

  it.effect('fails with the store’s parsed JSON body when publishing is refused', () =>
    Effect.gen(function* () {
      const refusal = {
        error: { code: 400, message: 'Item is not publishable', status: 'FAILED_PRECONDITION' },
      };
      const { file } = yield* zipOf('1.4.0');
      const { exit, stdout, stderr } = yield* runCli(publishArgs(file), call => {
        if (route(call) === 'GET :fetchStatus') {
          return { json: itemStatus({ published: '1.2.0' }) };
        }
        if (route(call) === 'POST upload') return { json: { uploadState: 'SUCCEEDED' } };
        return { status: 400, json: refusal };
      });
      expect(Exit.isFailure(exit)).toBe(true);
      expect(stdout).toBe('');
      expect(failure(stderr)).toEqual({
        code: 'StoreResponseError',
        message: `POST /v2/publishers/${PUBLISHER}/items/${ITEM}:publish answered 400`,
        status: 400,
        body: refusal,
      });
    }),
  );

  it.effect('preserves raw text body when the store returns a non-JSON error page', () =>
    Effect.gen(function* () {
      const { file } = yield* zipOf('1.4.0');
      const { exit, stdout, stderr } = yield* runCli(publishArgs(file), () => ({
        status: 502,
        text: '<html>Bad Gateway</html>',
      }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(stdout).toBe('');
      expect(failure(stderr)).toEqual({
        code: 'StoreResponseError',
        message: `GET /v2/publishers/${PUBLISHER}/items/${ITEM}:fetchStatus answered 502`,
        status: 502,
        body: '<html>Bad Gateway</html>',
      });
    }),
  );

  it.effect(
    'fails with InvalidPackageError before calling the store on a zip without a manifest',
    () =>
      Effect.gen(function* () {
        const file = yield* writeTempFile('empty.zip', zipSync({ 'readme.txt': strToU8('hi') }));
        const { exit, calls, stdout, stderr } = yield* runCli(publishArgs(file), () => ({
          json: {},
        }));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(stdout).toBe('');
        expect(calls).toEqual([]);
        expect(failure(stderr)).toEqual({
          code: 'InvalidPackageError',
          message: 'The zip has no manifest.json at its root',
        });
      }),
  );

  it.effect('fails with UsageError before calling the store when the zip file does not exist', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const missingZip = path.join(yield* fs.makeTempDirectoryScoped(), 'missing.zip');
      const { exit, calls, stdout, stderr } = yield* runCli(publishArgs(missingZip), () => ({
        json: {},
      }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(stdout).toBe('');
      expect(calls).toEqual([]);
      const parsed = failure(stderr);
      expect(parsed.code).toBe('UsageError');
      expect(parsed.message).toContain('missing.zip');
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe('chrome status', () => {
  it.effect('prints the status as JSON', () =>
    Effect.gen(function* () {
      const status = itemStatus({
        published: '1.2.0',
        submitted: { state: 'PENDING_REVIEW', version: '1.3.0' },
      });
      const { exit, calls, stdout } = yield* runCli(
        ['chrome', 'status', '--publisher-id', PUBLISHER, '--item-id', ITEM],
        () => ({ json: status }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(calls.map(route)).toEqual(['GET :fetchStatus']);
      expect(JSON.parse(stdout)).toEqual(status);
    }),
  );

  it.effect('prints a 401 as the failure line, without the token', () =>
    Effect.gen(function* () {
      const body = { error: { code: 401, status: 'UNAUTHENTICATED' } };
      const { exit, stdout, stderr } = yield* runCli(
        ['chrome', 'status', '--publisher-id', PUBLISHER, '--item-id', ITEM],
        () => ({ status: 401, json: body }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(stdout).toBe('');
      expect(failure(stderr)).toEqual({
        code: 'StoreResponseError',
        message: `GET /v2/publishers/${PUBLISHER}/items/${ITEM}:fetchStatus answered 401`,
        status: 401,
        body,
      });
    }),
  );
  it.effect.each([
    {
      label: 'missing required flag',
      args: ['chrome', 'status', '--publisher-id', PUBLISHER],
      messageFragment: '--item-id',
    },
    {
      label: 'rejected --token flag',
      args: ['chrome', 'status', '--publisher-id', PUBLISHER, '--item-id', ITEM, '--token', 'x'],
      messageFragment: '--token',
    },
  ])('formats $label as a UsageError JSON line on stderr', ({ args, messageFragment }) =>
    Effect.gen(function* () {
      const { exit, calls, stderr } = yield* runCli(args, () => ({ json: {} }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(calls).toEqual([]);
      const parsed = failure(stderr);
      expect(parsed.code).toBe('UsageError');
      expect(parsed.message).toContain(messageFragment);
    }),
  );
});

describe('extship binary', () => {
  const spawnBin = (args: ReadonlyArray<string>) =>
    new Promise<{
      readonly exitCode: number | null;
      readonly stdout: string;
      readonly stderr: string;
    }>(resolve => {
      const { CHROME_WEB_STORE_ACCESS_TOKEN: _omitted, ...env } = process.env;
      const child = execFile(
        process.execPath,
        [BIN_PATH, ...args],
        { env, timeout: 10_000 },
        (_error, stdout, stderr) => {
          resolve({ exitCode: child.exitCode, stdout, stderr });
        },
      );
    });

  it('exits 0 and prints the package version on --version', async () => {
    const result = await spawnBin(['--version']);
    expect(result).toEqual({
      exitCode: 0,
      stdout: `extship v${packageJson.version}\n`,
      stderr: '',
    });
  });

  it('exits 1 with one MissingTokenError JSON line on stderr when the token is unset', async () => {
    const result = await spawnBin([
      'chrome',
      'status',
      '--publisher-id',
      PUBLISHER,
      '--item-id',
      ITEM,
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr.trim())).toEqual({
      error: {
        code: 'MissingTokenError',
        message:
          'Set CHROME_WEB_STORE_ACCESS_TOKEN to an OAuth access token with the chromewebstore scope',
      },
    });
  });

  it('exits 1 with UsageError JSON on stderr for an invalid --publish-type', async () => {
    const result = await spawnBin([
      'chrome',
      'publish',
      '--publisher-id',
      PUBLISHER,
      '--item-id',
      ITEM,
      '--zip',
      'extension.zip',
      '--publish-type',
      'nope',
    ]);
    expect(result.exitCode).toBe(1);
    const parsed = failure(result.stderr);
    expect(parsed.code).toBe('UsageError');
    expect(parsed.message).toContain('publish-type');
  });
});
