import { Body, Controller, Get, Put, Route, Response, Security, Tags } from 'tsoa';
import { HealthcheckResponse, ReadinessResponse } from '../models/result';
import { checkClientHealth, getClient, getSearchIndex } from '../elasticsearch';
import { checkRedisHealth } from '../redisClient';
import loggerStream from '../logger';
import { setCopyPercent, withCopy } from '../searchCopy';
import { splitStats } from '../searchSplit';
import { readSplitConfig } from '../surchConfig';

interface CopyShare {
  /**
   * Part des recherches envoyées aussi à surch. 0 coupe la copie immédiatement.
   * @isInt percent must be an integer
   * @minimum 0
   * @maximum 100
   */
  percent: number;
}

interface DecesRecord {
  DATE_DECES: string;
  SOURCE: string;
}

/**
 * @swagger
 * tags:
 *   name: Check
 *   description: Vérification status du backend
 */
@Route('')
export class StatusController extends Controller {

  /**
   * Health check endpoint
   * @summary Requête utilise pour vérifier le bon fonctionnement du backend
   */
  @Response<HealthcheckResponse>('200', 'OK')
  @Tags('Check')
  @Get('/healthcheck')
  public msg(): HealthcheckResponse {
    return { msg: 'OK' };
  }

  /**
   * Readiness check endpoint
   * @summary Vérifie que les dépendances runtime du backend sont joignables
   */
  @Response<ReadinessResponse>('200', 'OK')
  @Response<ReadinessResponse>('503', 'Unavailable')
  @Tags('Check')
  @Get('/readiness')
  public async readiness(): Promise<ReadinessResponse> {
    const [elasticsearch, redis] = await Promise.all([
      checkClientHealth(),
      checkRedisHealth(),
    ]);
    const ready = elasticsearch && redis;

    this.setStatus(ready ? 200 : 503);
    return {
      msg: ready ? 'OK' : 'Unavailable',
      dependencies: {
        elasticsearch,
        redis,
      },
    };
  }

  /**
   * Search split counters since the backend process started, including anonymous search counts by shape (`byShape`)
   * @summary Obtenir les compteurs du partage de trafic Elasticsearch / surch
   */
  @Security('jwt', ['admin'])
  @Tags('Check')
  @Get('/search-split')
  public searchSplit(): any {
    return splitStats();
  }

  /**
   * Change the share of searches copied to surch, without a restart. 0 stops new copies and aborts those in flight.
   * The value is lost when the process restarts: SURCH_COPY_PERCENT applies again.
   * @summary Régler ou couper la copie des recherches vers surch
   */
  @Security('jwt', ['admin'])
  @Response('409', 'SURCH_BASE_URL is missing or the surch settings are invalid')
  @Tags('Check')
  @Put('/search-split/copy')
  public setSearchCopy(@Body() share: CopyShare): any {
    // Cutting the copy off must work whatever the settings are.
    if (share.percent > 0 && !readSplitConfig().baseUrl) {
      this.setStatus(409);
      return { msg: 'surch is not configured' };
    }
    setCopyPercent(share.percent);
    return splitStats().copy;
  }

  /**
   * Backend version endpoint
   * @summary Obtenir la version du backend
   */
  @Tags('Info')
  @Get('/version')
  public async version(): Promise<any> {
    try {
      const client = getClient();
      const index = getSearchIndex();

      const countResponse = await client.count({
        index
      });
      const uniqRecordsCount = countResponse.count;

      let lastRecordDate: string;
      let lastDataset: string;
      const lastRecord: any = {
        sort: [
          { SOURCE: 'desc' },
          { 'DATE_DECES.raw': 'desc' }
        ],
        size: 1
      };
      const searchResponse = await withCopy({kind: 'search', body: lastRecord}, () => client.search({ index, body: lastRecord }));

      if (searchResponse.hits.hits.length > 0) {
        const source = searchResponse.hits.hits[0]._source as DecesRecord;
        lastRecordDate = source.DATE_DECES.replace(/(\d{4})(\d{2})(\d{2})/,"$3/$2/$1");
        lastDataset = source.SOURCE;
      }

      let updateDate: string;
      const indicesResponse = await client.cat.indices({
        index,
        format: 'json',
        h: 'creation.date.string'
      });

      if (indicesResponse.length > 0) {
        updateDate = indicesResponse[0]['creation.date.string']
          .trim()
          .replace(/T.*/,'')
          .replaceAll('-','')
          .replace(/(\d{4})(\d{2})(\d{2})/,"$3/$2/$1");
      }

      return {
        backend: process.env.APP_VERSION,
        uniqRecordsCount,
        lastRecordDate,
        lastDataset,
        updateDate
      };
    } catch (error) {
      loggerStream.write(JSON.stringify({
        "backend": {
          "server-date": new Date(Date.now()).toISOString(),
          "error": error.toString(),
          "msg": "Error fetching version info"
        }
      }));
      return {
        backend: process.env.APP_VERSION,
        error: 'Failed to fetch Elasticsearch data'
      };
    }
  }
}
