import RadarrAPI from '@server/api/servarr/radarr';
import SonarrAPI from '@server/api/servarr/sonarr';
import TheMovieDb from '@server/api/themoviedb';
import { MediaStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { getSettings } from '@server/lib/settings';
import { SCHEDULED_LIBRARY_AUDIT_SOURCE, getContentPolicyEvaluator } from '.';

type ExternalIdLookup = Pick<TheMovieDb, 'getByExternalId'>;

// The full Radarr library takes longer than the interactive API timeout.
// Keep the longer bound limited to this read-only audit request.
export const LIBRARY_AUDIT_RADARR_TIMEOUT_MS = 60_000;

export type SonarrTmdbResolution =
  | { tmdbId: number; failure?: never }
  | {
      tmdbId?: never;
      failure: 'not_found' | 'lookup_failed';
      errorName?: string;
    };

export const resolveSonarrTmdbId = async (
  tmdb: ExternalIdLookup,
  tvdbId: number
): Promise<SonarrTmdbResolution> => {
  try {
    const match = await tmdb.getByExternalId({
      externalId: tvdbId,
      type: 'tvdb',
    });
    const tmdbId = match.tv_results?.[0]?.id;
    return tmdbId ? { tmdbId } : { failure: 'not_found' };
  } catch (error) {
    return {
      failure: 'lookup_failed',
      errorName: error instanceof Error ? error.name : 'unknown',
    };
  }
};

const performContentPolicyLibraryAudit = async (
  actorUserId?: number
): Promise<{ evaluated: number; unresolved: number; readOnly: true }> => {
  const evaluator = getContentPolicyEvaluator();
  const settings = getSettings();
  const sources = new Map<
    string,
    { mediaType: MediaType; tmdbId: number; sources: string[] }
  >();
  const add = (mediaType: MediaType, tmdbId: number, source: string) => {
    const key = `${mediaType}:${tmdbId}`;
    const current = sources.get(key) ?? { mediaType, tmdbId, sources: [] };
    current.sources = [...new Set([...current.sources, source])];
    sources.set(key, current);
  };

  const localMedia = await getRepository(Media).find();
  for (const media of localMedia) {
    if (
      [MediaStatus.AVAILABLE, MediaStatus.PARTIALLY_AVAILABLE].includes(
        media.status
      ) ||
      [MediaStatus.AVAILABLE, MediaStatus.PARTIALLY_AVAILABLE].includes(
        media.status4k
      )
    ) {
      add(media.mediaType, media.tmdbId, `seerr:${media.id}`);
    }
  }

  for (const server of settings.radarr.filter((item) => item.syncEnabled)) {
    const api = new RadarrAPI({
      apiKey: server.apiKey,
      url: RadarrAPI.buildUrl(server, '/api/v3'),
    });
    for (const movie of await api.getMovies({
      timeout: LIBRARY_AUDIT_RADARR_TIMEOUT_MS,
    })) {
      add(MediaType.MOVIE, movie.tmdbId, `radarr:${movie.id}`);
    }
  }

  const tmdb = new TheMovieDb();
  let unresolved = 0;
  for (const server of settings.sonarr.filter((item) => item.syncEnabled)) {
    const api = new SonarrAPI({
      apiKey: server.apiKey,
      url: SonarrAPI.buildUrl(server, '/api/v3'),
    });
    for (const series of await api.getSeries()) {
      const resolution = await resolveSonarrTmdbId(tmdb, series.tvdbId);
      if (resolution.tmdbId) {
        add(MediaType.TV, resolution.tmdbId, `sonarr:${series.id}`);
        continue;
      }

      unresolved += 1;
      await evaluator.recordEvent('library_scan_resolution_failure', {
        mediaType: MediaType.TV,
        actorUserId,
        details: {
          source: 'sonarr',
          applicationId: series.id,
          externalIdType: 'tvdb',
          externalId: series.tvdbId,
          reason: resolution.failure,
          ...('errorName' in resolution && resolution.errorName
            ? { errorName: resolution.errorName }
            : {}),
        },
      });
    }
  }

  const items = [...sources.values()];
  let cursor = 0;
  const workers = Array.from({ length: 8 }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      const metadata = await evaluator.fetchMetadata(
        item.mediaType,
        item.tmdbId,
        {
          source:
            actorUserId === undefined
              ? SCHEDULED_LIBRARY_AUDIT_SOURCE
              : 'manual-library-audit',
        }
      );
      for (const source of item.sources) {
        await evaluator.evaluate(item.mediaType, item.tmdbId, {
          metadata,
          source,
          actorUserId,
          force: true,
        });
      }
    }
  });
  await Promise.all(workers);
  await evaluator.recordEvent('library_scan_completed', {
    actorUserId,
    details: { evaluated: items.length, unresolved, readOnly: true },
  });
  return { evaluated: items.length, unresolved, readOnly: true };
};

export const runContentPolicyLibraryAudit = async (
  actorUserId?: number
): Promise<{ evaluated: number; unresolved: number; readOnly: true }> => {
  try {
    return await performContentPolicyLibraryAudit(actorUserId);
  } catch (error) {
    await getContentPolicyEvaluator().recordEvent('library_scan_failed', {
      actorUserId,
      details: { errorName: error instanceof Error ? error.name : 'unknown' },
    });
    throw error;
  }
};

export const prewarmContentPolicy = async (): Promise<number> => {
  const decisions = await getRepository(
    (await import('@server/entity/ContentPolicyDecision')).default
  ).find({ order: { updatedAt: 'DESC' }, take: 200 });
  const evaluator = getContentPolicyEvaluator();
  let completed = 0;
  let cursor = 0;
  const workers = Array.from({ length: 8 }, async () => {
    while (cursor < decisions.length) {
      const item = decisions[cursor++];
      await evaluator.evaluate(item.mediaType, item.tmdbId, {
        notifyMetadataFailure: false,
        source: 'hourly-prewarm',
      });
      completed += 1;
    }
  });
  await Promise.all(workers);
  return completed;
};
