import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import ExternalAPI from '@server/api/externalapi';
import { MediaStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import ContentPolicyDecision from '@server/entity/ContentPolicyDecision';
import ContentPolicyEvent from '@server/entity/ContentPolicyEvent';
import Media from '@server/entity/Media';
import {
  ContentPolicyEvaluator,
  METADATA_FAILURE_NOTIFICATION_COOLDOWN_MS,
  METADATA_FAILURE_PREWARM_RETRY_MS,
  describeMetadataFetchError,
  shouldNotifyMetadataFailure,
  shouldReusePrewarmMetadataFailure,
} from '@server/lib/contentPolicy';
import { runContentPolicyLibraryAudit } from '@server/lib/contentPolicy/audit';
import { isRetirableMetadataFailureDecision } from '@server/lib/contentPolicy/retirement';
import notificationManager from '@server/lib/notifications';
import { setupTestDb } from '@server/test/db';

const failedDecision = (
  overrides: Partial<ContentPolicyDecision> = {}
): ContentPolicyDecision =>
  new ContentPolicyDecision({
    id: 1,
    mediaType: MediaType.TV,
    tmdbId: 329809,
    result: 'review',
    policyVersion: 'test',
    policyHash: 'policy-hash',
    metadataHash: 'metadata-hash',
    matchedRuleIds: ['metadata-fetch-failure'],
    categories: ['metadata-quality'],
    evidence: {},
    sourceMemberships: ['discover-search', 'hourly-prewarm'],
    reviewState: 'unreviewed',
    createdAt: new Date('2026-07-29T04:48:39Z'),
    updatedAt: new Date('2026-07-30T05:00:02Z'),
    ...overrides,
  });

describe('content-policy metadata failure lifecycle', () => {
  it('extracts a bounded HTTP status through wrapped error causes', () => {
    const axiosLikeError = Object.assign(new Error('request failed'), {
      name: 'AxiosError',
      response: { status: 404 },
    });
    const wrapped = new Error('TMDB lookup failed', { cause: axiosLikeError });

    assert.deepEqual(describeMetadataFetchError(wrapped), {
      errorName: 'AxiosError',
      statusCode: 404,
    });
  });

  it('reuses a recent failed decision only for the hourly prewarm', () => {
    const decision = failedDecision();
    const now =
      decision.updatedAt.getTime() + METADATA_FAILURE_PREWARM_RETRY_MS - 1;

    assert.equal(
      shouldReusePrewarmMetadataFailure(decision, {
        hasMetadata: false,
        policyHash: decision.policyHash,
        source: 'hourly-prewarm',
        now,
      }),
      true
    );
    assert.equal(
      shouldReusePrewarmMetadataFailure(decision, {
        hasMetadata: false,
        policyHash: decision.policyHash,
        source: 'discover-search',
        now,
      }),
      false
    );
    assert.equal(
      shouldReusePrewarmMetadataFailure(decision, {
        force: true,
        hasMetadata: false,
        policyHash: decision.policyHash,
        source: 'hourly-prewarm',
        now,
      }),
      false
    );
    assert.equal(
      shouldReusePrewarmMetadataFailure(decision, {
        hasMetadata: false,
        policyHash: decision.policyHash,
        source: 'hourly-prewarm',
        now: now + 1,
      }),
      false
    );
  });

  it('sends the first failure alert and suppresses its persisted duplicate', () => {
    const fingerprint = 'AxiosError:404';
    assert.equal(shouldNotifyMetadataFailure([], fingerprint), true);
    assert.equal(
      shouldNotifyMetadataFailure(
        [{ details: { fingerprint, notificationSent: true } }],
        fingerprint
      ),
      false
    );
    assert.equal(
      shouldNotifyMetadataFailure(
        [
          {
            details: {
              fingerprint: 'AxiosError:503',
              notificationSent: true,
            },
          },
        ],
        fingerprint
      ),
      true
    );
    assert.equal(shouldNotifyMetadataFailure([], fingerprint, false), false);
  });

  it('retires only discovery-isolated failed-metadata reviews', () => {
    assert.equal(isRetirableMetadataFailureDecision(failedDecision()), true);
    assert.equal(
      isRetirableMetadataFailureDecision(
        failedDecision({
          sourceMemberships: ['discover-search', 'sonarr:42'],
        })
      ),
      false
    );
    assert.equal(
      isRetirableMetadataFailureDecision(
        failedDecision({ matchedRuleIds: ['missing-genres'] })
      ),
      false
    );
    assert.equal(
      isRetirableMetadataFailureDecision(failedDecision({ result: 'allow' })),
      false
    );
  });
});

const responseError = (status: number, tmdbStatusCode?: number) =>
  Object.assign(new Error('request failed'), {
    name: 'AxiosError',
    response: { status, data: { status_code: tmdbStatusCode } },
  });

const tmdbClient = ExternalAPI.prototype as unknown as {
  get: (endpoint: string) => Promise<unknown>;
};
const fixtureId = 700001;
const fixtureKey = { mediaType: MediaType.MOVIE, tmdbId: fixtureId };

describe('scheduled audit of missing TMDB records', () => {
  setupTestDb();

  it('keeps retrying and recording a missing library item, and alerts again after recovery', async (t) => {
    let missing = true;
    const fetch = t.mock.method(tmdbClient, 'get', async (endpoint: string) => {
      assert.equal(endpoint, '/movie/700001');
      if (missing) throw responseError(404, 34);
      return {
        id: fixtureId,
        title: 'Family Picnic',
        original_language: 'en',
        overview: 'A family prepares for a picnic.',
        genres: [{ id: 10751 }],
      };
    });
    const notify = t.mock.method(
      notificationManager,
      'sendNotification',
      () => {}
    );
    const events = getRepository(ContentPolicyEvent);
    const decisions = getRepository(ContentPolicyDecision);
    const media = await getRepository(Media).save({
      ...fixtureKey,
      status: MediaStatus.AVAILABLE,
    });
    const failures = () =>
      events.find({
        where: { ...fixtureKey, eventType: 'metadata_fetch_failure' },
        order: { id: 'ASC' },
      });

    await new ContentPolicyEvaluator().evaluate(MediaType.MOVIE, fixtureId, {
      source: 'hourly-prewarm',
      notifyMetadataFailure: false,
    });
    assert.equal(notify.mock.callCount(), 0);

    assert.deepEqual(await runContentPolicyLibraryAudit(), {
      evaluated: 1,
      unresolved: 0,
      readOnly: true,
    });
    assert.equal(notify.mock.callCount(), 1);
    const [, firstAlert] = await failures();
    assert.equal(firstAlert.details.source, 'scheduled-library-audit');
    assert.equal(firstAlert.details.tmdbStatusCode, 34);
    assert.equal(firstAlert.details.notificationSent, true);

    await events.update(firstAlert.id, {
      createdAt: new Date(
        Date.now() - METADATA_FAILURE_NOTIFICATION_COOLDOWN_MS - 60_000
      ),
    });
    await runContentPolicyLibraryAudit();
    assert.equal(fetch.mock.callCount(), 3);
    assert.equal(notify.mock.callCount(), 1);
    const [, , repeat] = await failures();
    assert.equal(repeat.details.notificationSent, false);
    assert.equal(
      repeat.details.notificationReason,
      'missing-record-repeat-suppressed'
    );
    const decision = await decisions.findOneByOrFail(fixtureKey);
    assert.equal(decision.result, 'review');
    assert.ok(decision.matchedRuleIds.includes('metadata-fetch-failure'));
    assert.deepEqual(decision.sourceMemberships, [
      'hourly-prewarm',
      `seerr:${media.id}`,
    ]);
    assert.equal(isRetirableMetadataFailureDecision(decision), false);

    // Verify that recovery also re-arms a new incident within 24 hours.
    await events.update(firstAlert.id, { createdAt: firstAlert.createdAt });
    missing = false;
    await runContentPolicyLibraryAudit();
    assert.equal((await decisions.findOneByOrFail(fixtureKey)).result, 'allow');
    missing = true;
    await runContentPolicyLibraryAudit();
    assert.equal(notify.mock.callCount(), 2);
    assert.equal(
      (await decisions.findOneByOrFail(fixtureKey)).result,
      'review'
    );
    assert.equal((await failures()).at(-1)?.details.notificationSent, true);
    const states = await events.find({
      where: { ...fixtureKey, eventType: 'library_audit_metadata_state' },
      order: { id: 'ASC' },
    });
    assert.deepEqual(
      states.map((event) => event.details.missing),
      [true, false, true]
    );
  });

  it('keeps movie and TV incidents separate when their numeric IDs match', async (t) => {
    t.mock.method(tmdbClient, 'get', async () => {
      throw responseError(404, 34);
    });
    const notify = t.mock.method(
      notificationManager,
      'sendNotification',
      () => {}
    );
    const media = getRepository(Media);
    await media.save({ ...fixtureKey, status: MediaStatus.AVAILABLE });
    await runContentPolicyLibraryAudit();

    await media.save({
      tmdbId: fixtureId,
      mediaType: MediaType.TV,
      status: MediaStatus.AVAILABLE,
    });
    await runContentPolicyLibraryAudit();

    assert.deepEqual(
      notify.mock.calls.map((call) => call.arguments[1]?.message),
      ['movie:700001', 'tv:700001']
    );
  });

  it('preserves alerting and fail-closed handling for other errors and sources', async (t) => {
    let upstreamError: Error = responseError(404, 34);
    t.mock.method(tmdbClient, 'get', async () => {
      throw upstreamError;
    });
    const notify = t.mock.method(
      notificationManager,
      'sendNotification',
      () => {}
    );
    const events = getRepository(ContentPolicyEvent);
    const decisions = getRepository(ContentPolicyDecision);
    await getRepository(Media).save({
      ...fixtureKey,
      status: MediaStatus.AVAILABLE,
    });
    await runContentPolicyLibraryAudit();

    const firstAlert = await events.findOneByOrFail({
      ...fixtureKey,
      eventType: 'metadata_fetch_failure',
    });
    await events.update(firstAlert.id, {
      createdAt: new Date(
        Date.now() - METADATA_FAILURE_NOTIFICATION_COOLDOWN_MS - 60_000
      ),
    });
    await runContentPolicyLibraryAudit(1);
    assert.equal(notify.mock.callCount(), 2);

    for (const error of [
      responseError(404),
      responseError(429, 25),
      responseError(503, 9),
      Object.assign(new Error('request timed out'), { name: 'AxiosError' }),
    ]) {
      upstreamError = error;
      const previousCount = notify.mock.callCount();
      await runContentPolicyLibraryAudit();
      assert.equal(notify.mock.callCount(), previousCount + 1);
      assert.equal(
        (await decisions.findOneByOrFail(fixtureKey)).result,
        'review'
      );

      await runContentPolicyLibraryAudit();
      assert.equal(notify.mock.callCount(), previousCount + 1);
    }

    upstreamError = responseError(404, 34);
    await runContentPolicyLibraryAudit();
    const latest = await events.findOneOrFail({
      where: { ...fixtureKey, eventType: 'metadata_fetch_failure' },
      order: { id: 'DESC' },
    });
    assert.equal(
      latest.details.notificationReason,
      'missing-record-repeat-suppressed'
    );
  });
});
