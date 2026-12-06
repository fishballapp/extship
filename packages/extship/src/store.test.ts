import { describe, expect, it } from '@effect/vitest';
import * as Clock from 'effect/Clock';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Latch from 'effect/Latch';
import * as Layer from 'effect/Layer';
import * as Queue from 'effect/Queue';
import * as TestClock from 'effect/testing/TestClock';
import {
  ChromeWebStore,
  MissingTokenError,
  refusalReasons,
  StoreResponseError,
  StoreUnreachableError,
  TOKEN_VARIABLE,
  UnexpectedResponseError,
} from './store.ts';

const TEST_TOKEN = 'ya29.store-test-secret-token';
const DEFAULT_ITEM = { publisherId: 'pub-1', itemId: 'abcdefghijklmnopabcdefghijklmnop' };

type RecordedRequest = {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: Uint8Array;
};

const makeStoreLayer = (
  fakeFetch: typeof globalThis.fetch,
  env: Record<string, string> = { [TOKEN_VARIABLE]: TEST_TOKEN },
) =>
  ChromeWebStore.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fakeFetch))),
        ConfigProvider.layer(ConfigProvider.fromUnknown(env, { preserveEmptyStrings: true })),
      ),
    ),
  );

const makeTrackedClock = Effect.fnUntraced(function* () {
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
  const awaitSleep = (targetMs: number): Effect.Effect<void> =>
    Queue.take(sleepDurations).pipe(
      Effect.flatMap(ms => (ms === targetMs ? Effect.void : awaitSleep(targetMs))),
    );
  return { trackedClock, awaitSleep };
});

describe('ChromeWebStore', () => {
  it.effect.each<{ readonly label: string; readonly env: Record<string, string> }>([
    { label: 'unset', env: {} },
    { label: 'empty', env: { [TOKEN_VARIABLE]: '' } },
  ])('fails with MissingTokenError without calling fetch when token is $label', ({ env }) =>
    Effect.gen(function* () {
      let fetchCalls = 0;
      const error = yield* Effect.gen(function* () {
        const store = yield* ChromeWebStore;
        return yield* store.fetchStatus(DEFAULT_ITEM);
      }).pipe(
        Effect.provide(
          makeStoreLayer(async () => {
            fetchCalls += 1;
            return new Response('{}', { status: 200 });
          }, env),
        ),
        Effect.flip,
      );
      expect(fetchCalls).toBe(0);
      expect(error).toEqual(
        new MissingTokenError({
          message: `Set ${TOKEN_VARIABLE} to an OAuth access token with the chromewebstore scope`,
        }),
      );
    }),
  );

  it.effect(
    'sends Bearer auth, Accept JSON, encoded IDs, exact upload bytes, publish payload, and handles empty cancel body',
    () =>
      Effect.gen(function* () {
        const requests: RecordedRequest[] = [];
        const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xde, 0xad, 0xbe, 0xef]);
        const encodedItem = { publisherId: 'pub/1?x=1', itemId: 'item#2/3' };
        const encodedBase =
          'https://chromewebstore.googleapis.com/v2/publishers/pub%2F1%3Fx%3D1/items/item%232%2F3';

        const fakeFetch: typeof globalThis.fetch = async (input, init) => {
          const url = input.toString();
          requests.push({
            url,
            method: init?.method ?? 'GET',
            headers: new Headers(init?.headers),
            body: init?.body instanceof Uint8Array ? init.body : new Uint8Array(),
          });
          if (url.endsWith(':cancelSubmission')) return new Response(null, { status: 200 });
          if (url.endsWith(':upload')) {
            return new Response(JSON.stringify({ crxVersion: '1.2.3', uploadState: 'SUCCEEDED' }), {
              status: 200,
            });
          }
          if (url.endsWith(':publish')) {
            return new Response(JSON.stringify({ state: 'PENDING_REVIEW' }), { status: 200 });
          }
          return new Response(JSON.stringify({ itemId: encodedItem.itemId }), { status: 200 });
        };

        const outcome = yield* Effect.gen(function* () {
          const store = yield* ChromeWebStore;
          const status = yield* store.fetchStatus(encodedItem);
          yield* store.cancelSubmission(encodedItem);
          const uploaded = yield* store.upload(encodedItem, zipBytes);
          const published = yield* store.publish(encodedItem, 'STAGED_PUBLISH');
          return { status, uploaded, published };
        }).pipe(Effect.provide(makeStoreLayer(fakeFetch)));

        expect(outcome).toEqual({
          status: { itemId: encodedItem.itemId },
          uploaded: { crxVersion: '1.2.3', uploadState: 'SUCCEEDED' },
          published: { state: 'PENDING_REVIEW' },
        });
        expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
          `GET ${encodedBase}:fetchStatus`,
          `POST ${encodedBase}:cancelSubmission`,
          'POST https://chromewebstore.googleapis.com/upload/v2/publishers/pub%2F1%3Fx%3D1/items/item%232%2F3:upload',
          `POST ${encodedBase}:publish`,
        ]);
        for (const request of requests) {
          expect(request.headers.get('authorization')).toBe(`Bearer ${TEST_TOKEN}`);
          expect(request.headers.get('accept')).toBe('application/json');
        }
        expect(requests[2]?.headers.get('content-type')).toBe('application/zip');
        expect(requests[2]?.body).toEqual(zipBytes);
        expect(requests[3]?.headers.get('content-type')).toBe('application/json');
        expect(JSON.parse(new TextDecoder().decode(requests[3]?.body))).toEqual({
          publishType: 'STAGED_PUBLISH',
        });
      }),
  );

  it.effect(
    'times out standard requests at 30 seconds, aborting the request without leaking the token',
    () =>
      Effect.gen(function* () {
        const { trackedClock, awaitSleep } = yield* makeTrackedClock();
        const requestStarted = Latch.makeUnsafe();
        let wasAborted = false;

        const hangingFetch: typeof globalThis.fetch = (_input, init) => {
          requestStarted.openUnsafe();
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              wasAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        };

        const fiber = yield* Effect.gen(function* () {
          const store = yield* ChromeWebStore;
          return yield* store.fetchStatus(DEFAULT_ITEM);
        }).pipe(
          Effect.provide(makeStoreLayer(hangingFetch)),
          Effect.provideService(Clock.Clock, trackedClock),
          Effect.flip,
          Effect.forkChild,
        );

        yield* requestStarted.await;
        yield* awaitSleep(30_000);
        yield* TestClock.adjust('29 seconds');
        expect(fiber.pollUnsafe()).toBeUndefined();
        expect(wasAborted).toBe(false);

        yield* TestClock.adjust('1 second');
        const error = yield* Fiber.join(fiber);
        expect(wasAborted).toBe(true);
        expect(error).toEqual(
          new StoreUnreachableError({
            message: `GET /v2/publishers/${DEFAULT_ITEM.publisherId}/items/${DEFAULT_ITEM.itemId}:fetchStatus timed out after 30s`,
          }),
        );
        expect(error.message).not.toContain(TEST_TOKEN);
      }),
  );

  it.effect(
    'allows uploads past 30 seconds and times them out at 3 minutes, aborting without leaking the token',
    () =>
      Effect.gen(function* () {
        const { trackedClock, awaitSleep } = yield* makeTrackedClock();
        const requestStarted = Latch.makeUnsafe();
        let wasAborted = false;

        const hangingFetch: typeof globalThis.fetch = (_input, init) => {
          requestStarted.openUnsafe();
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              wasAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        };

        const fiber = yield* Effect.gen(function* () {
          const store = yield* ChromeWebStore;
          return yield* store.upload(DEFAULT_ITEM, new Uint8Array([1, 2, 3]));
        }).pipe(
          Effect.provide(makeStoreLayer(hangingFetch)),
          Effect.provideService(Clock.Clock, trackedClock),
          Effect.flip,
          Effect.forkChild,
        );

        yield* requestStarted.await;
        yield* awaitSleep(180_000);
        yield* TestClock.adjust('30 seconds');
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust('149 seconds');
        expect(fiber.pollUnsafe()).toBeUndefined();
        expect(wasAborted).toBe(false);

        yield* TestClock.adjust('1 second');
        const error = yield* Fiber.join(fiber);
        expect(wasAborted).toBe(true);
        expect(error).toEqual(
          new StoreUnreachableError({
            message: `POST /upload/v2/publishers/${DEFAULT_ITEM.publisherId}/items/${DEFAULT_ITEM.itemId}:upload timed out after 3m`,
          }),
        );
        expect(error.message).not.toContain(TEST_TOKEN);
      }),
  );

  it.effect('maps network rejections to StoreUnreachableError without leaking the token', () =>
    Effect.gen(function* () {
      const error = yield* Effect.gen(function* () {
        const store = yield* ChromeWebStore;
        return yield* store.fetchStatus(DEFAULT_ITEM);
      }).pipe(
        Effect.provide(
          makeStoreLayer(async () => {
            throw new TypeError('connect ECONNREFUSED');
          }),
        ),
        Effect.flip,
      );

      expect(error).toBeInstanceOf(StoreUnreachableError);
      expect(error.message).toContain(DEFAULT_ITEM.itemId);
      expect(error.message).not.toContain(TEST_TOKEN);
    }),
  );

  it.effect.each([
    { status: 429, body: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}' },
    { status: 502, body: '<html>Bad Gateway</html>' },
  ])(
    'maps HTTP $status responses to StoreResponseError preserving raw body without token',
    ({ status, body }) =>
      Effect.gen(function* () {
        const error = yield* Effect.gen(function* () {
          const store = yield* ChromeWebStore;
          return yield* store.fetchStatus(DEFAULT_ITEM);
        }).pipe(
          Effect.provide(makeStoreLayer(async () => new Response(body, { status }))),
          Effect.flip,
        );

        expect(error).toEqual(
          new StoreResponseError({
            message: `GET /v2/publishers/${DEFAULT_ITEM.publisherId}/items/${DEFAULT_ITEM.itemId}:fetchStatus answered ${status}`,
            status,
            body,
          }),
        );
        if (!(error instanceof StoreResponseError)) throw error;
        expect(`${error.message}\n${error.body}`).not.toContain(TEST_TOKEN);
      }),
  );

  it.effect.each([
    { label: 'malformed JSON', body: 'not-json' },
    {
      label: 'unknown ItemState enum literal',
      body: JSON.stringify({ publishedItemRevisionStatus: { state: 'FUTURE_GOOGLE_STATE' } }),
    },
    {
      label: 'unknown UploadState enum literal',
      body: JSON.stringify({ lastAsyncUploadState: 'QUEUED_NEW_STATE' }),
    },
  ])('maps 200 responses with $label to UnexpectedResponseError', ({ body }) =>
    Effect.gen(function* () {
      const error = yield* Effect.gen(function* () {
        const store = yield* ChromeWebStore;
        return yield* store.fetchStatus(DEFAULT_ITEM);
      }).pipe(
        Effect.provide(makeStoreLayer(async () => new Response(body, { status: 200 }))),
        Effect.flip,
      );

      expect(error).toBeInstanceOf(UnexpectedResponseError);
      if (!(error instanceof UnexpectedResponseError)) throw error;
      expect(error.body).toBe(body);
      expect(error.message).toContain('answered with an unexpected body:');
      expect(error.message).not.toContain(TEST_TOKEN);
    }),
  );
});

describe('refusalReasons', () => {
  it('extracts ErrorInfo reasons while skipping detail entries without a reason', () => {
    const error = new StoreResponseError({
      message: 'POST :upload answered 400',
      status: 400,
      body: JSON.stringify({
        error: {
          details: [{ '@type': 'other' }, { reason: 'NOT_UPDATEABLE' }, { reason: 'RATE_LIMITED' }],
        },
      }),
    });
    expect(refusalReasons(error)).toEqual(['NOT_UPDATEABLE', 'RATE_LIMITED']);
  });

  it.each([
    { label: 'missing details', body: JSON.stringify({ error: { code: 400 } }) },
    { label: 'non-JSON body', body: 'Bad Request' },
    { label: 'JSON without error envelope', body: JSON.stringify({ message: 'failed' }) },
  ])('returns an empty array for $label', ({ body }) => {
    const error = new StoreResponseError({
      message: 'POST :upload answered 400',
      status: 400,
      body,
    });
    expect(refusalReasons(error)).toEqual([]);
  });
});
