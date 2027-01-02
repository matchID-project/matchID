import { Client, ClientOptions, estypes } from '@elastic/elasticsearch';
import { performance } from 'node:perf_hooks';
import loggerStream from './logger';
import { recordEngineTime, SearchAccessLog } from './searchAccessLog';
import { getEngineRequestTimeoutMs, isReadonlyCopy } from './backendMode';

/**
 * Build the engine client options from the environment.
 * In readonly_copy mode ES_URL is mandatory (no silent fallback), the
 * request timeout is capped at 650 ms and retries are disabled so a shed
 * engine answers immediately instead of being retried inside the copy.
 */
export const buildClientOptions = (): ClientOptions => {
  const readonly = isReadonlyCopy();
  const esUrl = (process.env.ES_URL || '').trim() || undefined;
  if (readonly && !esUrl) {
    throw new Error('ES_URL is required in readonly_copy mode (no fallback to http://elasticsearch:9200)');
  }
  return {
    node: esUrl || 'http://elasticsearch:9200',
    requestTimeout: readonly ? getEngineRequestTimeoutMs() : 30000,
    maxRetries: readonly ? 0 : 3
  };
};

let esClientInstance: Client = null;

export const getClient = (): Client => {
  if (!esClientInstance) {
    esClientInstance = new Client(buildClientOptions());

  }
  return esClientInstance;
};

export const resetClient = (): void => {
  if (esClientInstance) {
    esClientInstance.close();
    esClientInstance = null;
  }
};

// Fonction pour vérifier la santé du client
export const checkClientHealth = async (): Promise<boolean> => {
  try {
    const esClient = getClient();
    await esClient.ping();
    return true;
  } catch {
    loggerStream.error(JSON.stringify({
      backend: {
        "server-date": new Date(Date.now()).toISOString(),
        msg: "Elasticsearch health check failed"
      }
    }));
    return false;
  }
};

export const getSearchIndex = (): string => process.env.ES_INDEX || 'deces';

export const resolveConcreteIndex = async (index = getSearchIndex(), accessLog?: SearchAccessLog): Promise<string> => {
  const esClient = getClient();

  try {
    const startedAt = accessLog && performance.now();
    let aliases: estypes.IndicesGetAliasResponse;
    try {
      aliases = await esClient.indices.getAlias({ name: index });
    } finally {
      recordEngineTime(accessLog, startedAt);
    }
    const concreteIndices = Object.keys(aliases || {});

    if (concreteIndices.length === 1) {
      return concreteIndices[0];
    }

    if (concreteIndices.length > 1) {
      concreteIndices.sort();
      return concreteIndices[concreteIndices.length - 1];
    }
  } catch {
    loggerStream.error(JSON.stringify({
      backend: {
        "server-date": new Date(Date.now()).toISOString(),
        msg: "Elasticsearch alias resolution failed; using configured index"
      }
    }));
  }

  return index;
};
