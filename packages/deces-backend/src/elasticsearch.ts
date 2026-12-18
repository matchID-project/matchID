import { Client, ClientOptions, estypes } from '@elastic/elasticsearch';
import { performance } from 'node:perf_hooks';
import loggerStream from './logger';
import { observeSearchResponses, searchConnection } from './searchCapture';
import { recordEngineTime, SearchAccessLog } from './searchAccessLog';

const config: ClientOptions = {
  node: 'http://elasticsearch:9200',
  requestTimeout: 30000,
  maxRetries: 3
};

let esClientInstance: Client = null;

export const getClient = (): Client => {
  if (!esClientInstance) {
    const capture = searchConnection();
    esClientInstance = new Client({...config, ...capture});
    if (capture.Connection) observeSearchResponses(esClientInstance);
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
    loggerStream.write(JSON.stringify({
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
    loggerStream.write(JSON.stringify({
      backend: {
        "server-date": new Date(Date.now()).toISOString(),
        msg: "Elasticsearch alias resolution failed; using configured index"
      }
    }));
  }

  return index;
};
