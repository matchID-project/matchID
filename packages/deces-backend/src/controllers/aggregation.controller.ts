import { Controller, Get, Post, Body, Route, Query, Tags, Header, Request } from 'tsoa';
import express from 'express';
import { runRequest } from '../runRequest';
import { buildRequest } from '../buildRequest';
import { RequestInput, RequestBody, AggsInputParams } from '../models/requestInput';
import { ResultAgg } from '../models/result';
import { StrAndNumber } from '../models/entities';
import { startSearchAccessLog } from '../searchAccessLog';
import { isReadonlyCopy } from '../backendMode';
import { applyEngineErrorToController } from '../engineErrors';
import { getContextSignal } from '../requestContext';

/**
 * @swagger
 * tags:
 *   name: Aggregations
 *   description: Requêtes d'agrégations sur l'ensemble des données
 */
@Route('')
export class AggregationController extends Controller {

  /**
   * Aggregation request
   * @summary Requête d'agrégation sur l'ensemble des données
   * @param q Nom, prénom, date de naissance ou de décès (JJ/MM/AAAA)
   * @param firstName Prénom
   * @param lastName Nom de famille
   * @param legalName Nom d'usage
   * @param sex Sexe
   * @param birthDate Date de naissance au format\: JJ/MM/AAAA<br>  <li> Pour une date inconnue les valeurs sont 0000 pour AAAA; 00 pour MM et JJ</li><br> <li> Une recherche par tranche de date est également possible sous la forme: JJ/MM/AAAA - JJ/MM/AAAA</li>
   * @param birthCity Localité\: de naissance en claire (pour les personnes nées en France ou dans les DOM/TOM/COM)
   * @param birthPostalCode Code postal du lieu de naissance
   * @param birthDepartment Code département du lieu de naissance
   * @param birthCountry Libellé de pays de naissance en clair (pour les personnes nées à l'étranger)
   * @param deathDate Date de décès au format\: JJ/MM/AAAA. <br> <li> Pour une date inconnue les valeurs sont 0000 pour AAAA; 00 pour MM et JJ</li>.<br> <li> Une recherche par tranche de date est également possible sous la forme: JJ/MM/AAAA - JJ/MM/AAAA</li>
   * @param deathCity Localité de décès en claire** (pour les personnes nées en France ou dans les DOM/TOM/COM)
   * @param deathPostalCode Code postal du lieu de décès
   * @param deathDepartment Code département du lieu de décès
   * @param deathCountry Pays du lieu de décès
   * @param deathAge Age du décès
   * @param fuzzy Recherche floue ou exacte
   * @param aggs Colonnes à utiliser pour l'aggregation
   * @param aggsSize Nombre de valeurs max pour les champs keyword comportant de nombreuses valeur (*City, *Name)
   */
  @Tags('Aggregations')
  @Get('/agg')
  public async aggregation(
    @Request() request: express.Request,
    @Query() q?: string,
    @Query() firstName?: string,
    @Query() lastName?: string,
    @Query() legalName?: string,
    @Query() sex?: 'M'|'F'|'H',
    @Query() birthDate?: StrAndNumber,
    @Query() birthCity?: string,
    @Query() birthPostalCode?: string,
    @Query() birthDepartment?: string,
    @Query() birthCountry?: string,
    @Query() deathDate?: StrAndNumber,
    @Query() deathCity?: string,
    @Query() deathDepartment?: string,
    @Query() deathPostalCode?: string,
    @Query() deathCountry?: string,
    @Query() deathAge?: StrAndNumber,
    @Query() fuzzy?: 'true'|'false',
    @Query() aggs?: AggsInputParams[],
    @Query() aggsSize?: number,
    @Header('Accept') accept?: string
  ): Promise<ResultAgg> {
    if (aggs === undefined) {
      this.setStatus(400);
      return  { msg: "error - missing aggs parameter" };
    }
    const requestInput = new RequestInput({q, firstName, lastName, legalName, sex, birthDate, birthCity, birthPostalCode, birthDepartment, birthCountry, deathDate, deathCity, deathPostalCode, deathDepartment, deathCountry, deathAge, fuzzy, size: 0, aggs, aggsSize});
    if (requestInput.errors.length) {
      this.setStatus(400);
      return requestInput.validationResponse;
    }
    if ((firstName || lastName || legalName || sex || birthDate || birthCity || birthPostalCode || birthDepartment || birthCountry || deathDate || deathCity || deathPostalCode || deathDepartment || deathCountry || deathAge) && q) {
      this.setStatus(400);
      return  { msg: "error - simple and complex request at the same time" };
    }
    return await this.streamAggs(request.res, requestInput, accept)
  }

  /**
   * Aggregation request
   * @summary Requête d'agrégations sur l'ensemble des données
   * @param accept Format of the response text/csv for csv otherwise application/json
   */
  @Tags('Aggregations')
  @Post('/agg')
  public async aggregationPost(@Body() requestBody: RequestBody, @Request() request: express.Request, @Header('Accept') accept?: string): Promise<ResultAgg> {
    const validFields = ['q', 'firstName', 'lastName', 'legalName', 'sex', 'birthDate', 'birthCity', 'birthPostalCode', 'birthDepartment', 'birthCountry', 'deathDate', 'deathCity', 'deathPostalCode', 'deathDepartment', 'deathCountry', 'deathAge', 'fuzzy', 'aggs', 'aggsSize']
    const notValidFields = Object.keys(requestBody).filter((item: string) => !validFields.includes(item))
    if (notValidFields.length > 0) {
      this.setStatus(400);
      return  { msg: "error - unknown field" };
    }
    if (requestBody.aggs === undefined) {
      this.setStatus(400);
      return  { msg: "error - missing aggs parameter" };
    }
    if ((requestBody.firstName || requestBody.lastName || requestBody.legalName || requestBody.birthDate || requestBody.birthCity || requestBody.birthPostalCode || requestBody.birthDepartment || requestBody.birthCountry || requestBody.birthGeoPoint || requestBody.deathDate || requestBody.deathCity || requestBody.deathPostalCode || requestBody.deathDepartment || requestBody.deathCountry || requestBody.deathAge || requestBody.deathGeoPoint ) && requestBody.q) {
      this.setStatus(400);
      return  { msg: "error - simple and complex request at the same time" };
    }
    requestBody.size = 0
    const requestInput = new RequestInput(requestBody);
    if (requestInput.errors.length) {
      this.setStatus(400);
      return requestInput.validationResponse;
    }
    return await this.streamAggs(request.res, requestInput, accept)
  }

  private async streamAggs(response: express.Response, requestInput: RequestInput, accept: string) {
    const accessLog = startSearchAccessLog(response, 'agg');
    const transformedAggs = requestInput.aggs.mask.transform(requestInput.aggs.value)
    if (isReadonlyCopy()) {
      if ((accept || '').toLowerCase().includes('text/csv')) {
        this.setStatus(403);
        return { msg: "error - csv export is disabled in readonly_copy mode" };
      }
      // Refuse composite (multi-dimension) aggregations and date histograms
      // BEFORE any engine call: the copy must not shed them onto surch as a
      // false 429 queue after execution (v6.1 §3).
      const isSingleNonDateAgg = transformedAggs.length === 1
        && !['birthDate', 'deathDate'].includes(transformedAggs[0]);
      if (!isSingleNonDateAgg) {
        this.setStatus(403);
        return { msg: "error - only single-dimension non-date aggregations are allowed in readonly_copy mode" };
      }
    }
    const signal = getContextSignal();
    let requestBuild = buildRequest(requestInput);
    let result;
    try {
      result = await runRequest(requestBuild, null, accessLog, { signal });
    } catch (err) {
      if (applyEngineErrorToController(this, err)) {
        return { msg: (err as Error).message };
      }
      throw err;
    }

    let afterKey
    let buckets
    const cardinality: any = {}
    let { took: delay } = result
    if (result.error) {
      this.setStatus(result.status);
      if (result.shed) {
        this.setHeader('X-Copy-Shed', result.shed);
      }
      return  { msg: result.statusText };
    }
    if (result.aggregations.bucketResults) {
      afterKey = result.aggregations.bucketResults.after_key
      transformedAggs.forEach((agg: string) => {
        cardinality[agg] = result.aggregations[`${agg}_count`].value
        response.setHeader(`total-results-${agg}`, result.aggregations[`${agg}_count`].value);
      });
      buckets = result.aggregations.bucketResults.buckets
    } else {
      transformedAggs.forEach((agg: string) => {
        cardinality[agg] = result.aggregations[agg].buckets.length
        response.setHeader(`total-results-${agg}`, result.aggregations[agg].buckets.length);
        buckets = result.aggregations[agg].buckets
      });
    }
    if (accept === 'text/csv') {
      response.setHeader('Content-Type', 'text/csv');
      if (buckets.length > 0) {
        buckets.forEach((bucketItem: any, ind: number) => {
          const aggKeys: any = {}
          if (result.aggregations.bucketResults) {
            Object.entries(bucketItem.key).forEach(([key, value]) => {
              aggKeys[key] = value
            })
            aggKeys.value = bucketItem.doc_count
          } else {
            Object.entries(bucketItem).forEach(([key, value]) => {
              aggKeys[key] = value
            })
          }
          if (ind === 0) {
            response.write(Object.keys(aggKeys).join(",") + '\n')
          }
          /* eslint-disable-next-line @typescript-eslint/no-base-to-string */
          response.write(Object.values(aggKeys).join(",") + '\n')
        })
      }
      while (!isReadonlyCopy() && result.aggregations.bucketResults && result.aggregations.bucketResults.buckets.length > 0 ) {
        requestInput.afterKey = afterKey
        requestBuild = buildRequest(requestInput);
        try {
          result = await runRequest(requestBuild, null, accessLog, { signal });
        } catch (err) {
          if (applyEngineErrorToController(this, err)) {
            response.end();
            return { msg: (err as Error).message };
          }
          throw err;
        }
        afterKey = result.aggregations.bucketResults.after_key
        delay += result.took
        const { buckets: afterBucket } = result.aggregations.bucketResults
        if (afterBucket.length > 0 ) {
          afterBucket.forEach((bucketItem: any) => {
            const aggKeys: any = {}
            Object.entries(bucketItem.key).forEach(([key, value]) => {
              aggKeys[key] = value
            })
            aggKeys.value = bucketItem.doc_count
            /* eslint-disable-next-line @typescript-eslint/no-base-to-string */
            response.write(Object.values(aggKeys).join(",") + '\n')
          })
        }
      }
      response.end();
    } else {
      response.setHeader('Content-Type', 'application/json');
      const filteredRequest: any = {}
      Object.keys(requestInput).forEach((item: any) => {
        if (requestInput[item] && requestInput[item].value) {
          if (item === 'name') {
            filteredRequest.firstName = requestInput.name.value && requestInput.name.value.first;
            filteredRequest.lastName = requestInput.name.value && requestInput.name.value.last;
            filteredRequest.legalName = requestInput.name.value && requestInput.name.value.legal;
          } else {
            filteredRequest[item] = requestInput[item].value
          }
        }
      })
      const composedResult =  {
        request: filteredRequest,
        response: {
          total: result.hits.total.value,
          cardinality
        }
      }
      response.write(JSON.stringify(composedResult).slice(0,-2) + ",\"aggregations\":[")
      if (buckets.length > 0) {
        const firstItem = buckets.splice(0,1)
        response.write(JSON.stringify(firstItem[0]))
        buckets.forEach((bucketItem: any) => response.write("," + JSON.stringify(bucketItem)))
      }
      while (!isReadonlyCopy() && result.aggregations.bucketResults && result.aggregations.bucketResults.buckets.length > 0 ) {
        requestInput.afterKey = afterKey
        requestBuild = buildRequest(requestInput);
        try {
          result = await runRequest(requestBuild, null, accessLog, { signal });
        } catch (err) {
          if (applyEngineErrorToController(this, err)) {
            response.end();
            return { msg: (err as Error).message };
          }
          throw err;
        }
        afterKey = result.aggregations.bucketResults.after_key
        delay += result.took
        const { buckets: afterBucket } = result.aggregations.bucketResults
        if (afterBucket.length > 0 ) {
          afterBucket.forEach((bucketItem: any) => response.write("," + JSON.stringify(bucketItem)))
        }
      }
      response.write(`],"delay": ${String(delay)}}}`)
      response.end();
    }
  }
}
