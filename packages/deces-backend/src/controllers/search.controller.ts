import { Controller, Get, Post, Body, Route, Query, Response, Tags, Header, Request, Path, Security } from 'tsoa';
import multer from 'multer';
import forge from 'node-forge';
import express from 'express';
import { constants } from 'node:fs';
import { mkdir, open, realpath, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { resultsHeader, jsonPath, prettyString } from '../resultFormatting';
import { runRequest } from '../runRequest';
import { isReadonlyCopy } from '../backendMode';
import { applyEngineErrorToController } from '../engineErrors';
import { getContextSignal, getRequestSignal } from '../requestContext';
import { buildRequest } from '../buildRequest';
import { RequestInput, RequestBody } from '../models/requestInput';
import { StrAndNumber, Modification, UpdateRequest, UpdateUserRequest, Review, statusAuthMap, PersonCompare } from '../models/entities';
import { buildResult, Result, ErrorResponse } from '../models/result';
import { format } from '@fast-csv/format';
import { ScoreResult, personFromRequest } from '../score';
import { getAllUpdates, getAuthorUpdates, updatedFields, resultsFromUpdates, cleanRawUpdates } from '../updatedIds';
import { sendUpdateConfirmation } from '../mail';
import { SearchAccessLog, startSearchAccessLog, startSearchRequestLog } from '../searchAccessLog';

// Match the UI's advertised upload budget of 100 MB.
const maxProofBytes = 100_000_000;
const isPathComponent = (value: string) =>
  value && value !== '.' && value !== '..' && !/[\/\\\x00]/.test(value);

const reviewFieldValues = {
  proofQuality: ['poor', 'good'],
  proofScript: ['manuscript', 'typed', 'numerical'],
  proofType: ['french death certificate', 'french birth certificate', 'other french document',
    'foreign document', 'grave', 'other'],
};
const optionalReviewFields = [...Object.keys(reviewFieldValues), 'silent', 'message'];

const parseReview = (json: unknown): Review | undefined => {
  if (typeof json !== 'string') return;
  let review: Review;
  try {
    review = JSON.parse(json);
  } catch {
    return;
  }
  if (!review || typeof review !== 'object' || Array.isArray(review) ||
      typeof review.status !== 'string' || !Object.prototype.hasOwnProperty.call(statusAuthMap, review.status)) return;
  if (Object.keys(review).some(key => key !== 'status' && !optionalReviewFields.includes(key))) return;
  if (review.silent !== undefined && typeof review.silent !== 'boolean') return;
  if (review.message !== undefined && typeof review.message !== 'string') return;
  if (Object.entries(reviewFieldValues).some(([key, values]) =>
    review[key] !== undefined && !values.includes(review[key]))) return;
  return review;
};

/**
 * @swagger
 * tags:
 *   name: Simple
 *   description: Recherche d'identité simple
 */
@Route('')
export class SearchController extends Controller {

  /**
   * Launch single request
   * @summary Rapprocher une seule identité
   * @param q Nom, prénom, date de naissance ou de décès (JJ/MM/AAAA)
   * @param firstName Prénom
   * @param lastName Nom de famille
   * @param legalName Nom d'usage
   * @param sex Sexe
   * @param birthDate Date de naissance au format\: JJ/MM/AAAA<br>  <li> Pour une date inconnue les valeurs sont 0000 pour AAAA; 00 pour MM et JJ</li><br> <li> Une recherche par tranche de date est également possible sous la forme: JJ/MM/AAAA - JJ/MM/AAAA</li>
   * @param birthCity Localité\: de naissance en claire (pour les personnes nées en France ou dans les DOM/TOM/COM)
   * @param birthPostalCode Code postal du lieu de naissance
   * @param birthLocationCode Code INSEE du lieu de naissance
   * @param birthDepartment Code département du lieu de naissance
   * @param birthCountry Libellé de pays de naissance en clair (pour les personnes nées à l'étranger)
   * @param birthGeoPoint Coordonnées GPS du point de naissance
   * @param deathDate Date de décès au format\: JJ/MM/AAAA. <br> <li> Pour une date inconnue les valeurs sont 0000 pour AAAA; 00 pour MM et JJ</li>.<br> <li> Une recherche par tranche de date est également possible sous la forme: JJ/MM/AAAA - JJ/MM/AAAA</li>
   * @param deathCity Localité de décès en claire** (pour les personnes nées en France ou dans les DOM/TOM/COM)
   * @param deathPostalCode Code postal du lieu de décès
   * @param deathLocationCode Code INSEE du lieu de décès
   * @param deathDepartment Code département du lieu de décès
   * @param deathCountry Pays du lieu de décès
   * @param deathGeoPoint Coordonnées GPS du point de décès
   * @param deathAge Age du décès
   * @param lastSeenAliveDate Dernière fois que la personne était vue en vie
   * @param source Nom du fichier INSEE source
   * @param scroll Le temps durant lequel le contexte de la requête doit être garde
   * @param scrollId Identifiant technique du contexte
   * @param size Nombre d\'identités retourne par page
   * @param page Numéro de page
   * @param fuzzy Recherche floue ou exacte
   * @param sort Tri sur les colonnes (à préciser sur la structure du champs)
   */
  @Security("tmp", ["user"])
  @Response<ErrorResponse>('400', 'Bad request')
  @Response<Result>('200', 'OK')
  @Tags('Simple')
  @Get('/search')
  public async search(
    @Query() q?: string,
    @Query() firstName?: string,
    @Query() lastName?: string,
    @Query() legalName?: string,
    @Query() sex?: 'M'|'F'|'H',
    @Query() birthDate?: StrAndNumber,
    @Query() birthCity?: string,
    @Query() birthLocationCode?: string,
    @Query() birthPostalCode?: string,
    @Query() birthDepartment?: StrAndNumber,
    @Query() birthCountry?: string,
    @Query() birthGeoPoint?: string,
    @Query() deathDate?: StrAndNumber,
    @Query() deathCity?: string,
    @Query() deathLocationCode?: string,
    @Query() deathPostalCode?: string,
    @Query() deathDepartment?: StrAndNumber,
    @Query() deathCountry?: string,
    @Query() deathGeoPoint?: string,
    @Query() deathAge?: StrAndNumber,
    @Query() lastSeenAliveDate?: string,
    @Query() source?: string,
    @Query() scroll?: string,
    @Query() scrollId?: string,
    @Query() size?: number,
    @Query() page?: number,
    @Query() fuzzy?: 'true'|'false',
    @Query() sort?: string,
    @Request() request?: express.Request
  ): Promise<Result> {
    if (q || firstName || lastName || legalName || sex || birthDate || birthCity || birthLocationCode || birthPostalCode || birthDepartment || birthCountry || birthGeoPoint || deathDate || deathCity || deathLocationCode || deathPostalCode || deathDepartment || deathCountry || deathGeoPoint || deathAge || lastSeenAliveDate || source || scroll) {
      const requestInput = new RequestInput({q, firstName, lastName, legalName, sex, birthDate, birthCity, birthPostalCode, birthLocationCode, birthDepartment, birthCountry, birthGeoPoint, deathDate, deathCity, deathPostalCode, deathLocationCode, deathDepartment, deathCountry, deathGeoPoint, deathAge, lastSeenAliveDate, source, scroll, scrollId, size, page, fuzzy, sort});
      if (requestInput.errors.length) {
        this.setStatus(400);
        return requestInput.validationResponse;
      }
      if ((firstName || lastName || legalName || sex || birthDate || birthCity || birthLocationCode || birthDepartment || birthCountry || birthGeoPoint || deathDate || deathCity || deathLocationCode || deathDepartment || deathCountry || deathGeoPoint || deathAge) && q) {
        this.setStatus(400);
        return  { msg: "error - simple and complex request at the same time" };
      }
      const requestBuild = buildRequest(requestInput);
      const accessLog = startSearchRequestLog(request?.res, requestInput, requestBuild, Boolean(sort));
      let result;
      try {
        result = await runRequest(requestBuild, scroll, accessLog, { signal: getContextSignal() });
      } catch (err) {
        if (applyEngineErrorToController(this, err)) {
          return { msg: (err as Error).message };
        }
        throw err;
      }
      const builtResult = buildResult(result, requestInput)
      this.setStatus(200);
      return  builtResult;
    } else {
      this.setStatus(400);
      return  { msg: "error - empty request" };
    }
  }

  /**
   * Launch single request
   * @summary Rapprocher une seule identité
   * @param accept Format of the response text/csv for csv otherwise application/json
   */
  @Security("tmp", ["user"])
  @Response<ErrorResponse>('400', 'Bad request')
  @Response<Result>('200', 'OK')
  @Tags('Simple')
  @Post('/search')
  public async searchpost(@Body() requestBody: RequestBody, @Request() request: express.Request, @Header('Accept') accept?: string): Promise<Result> {
    const response = (request).res;
    if (Object.keys(requestBody).length > 0) {
      const validFields = ['q', 'firstName', 'lastName', 'legalName', 'sex', 'birthDate', 'birthCity', 'birthLocationCode', 'birthDepartment', 'birthCountry', 'birthGeoPoint', 'deathDate', 'deathCity', 'deathLocationCode', 'deathDepartment', 'deathCountry', 'deathGeoPoint', 'deathAge', 'scroll', 'scrollId', 'size', 'page', 'fuzzy', 'sort', 'lastSeenAliveDate', 'source', 'headerLang']
      const notValidFields = Object.keys(requestBody).filter((item: string) => !validFields.includes(item))
      if (notValidFields.length > 0) {
        this.setStatus(400);
        return  { msg: "error - unknown field" };
      }
      if ((requestBody.firstName || requestBody.lastName || requestBody.legalName || requestBody.birthDate || requestBody.birthCity || requestBody.birthLocationCode || requestBody.birthDepartment || requestBody.birthCountry || requestBody.birthGeoPoint || requestBody.deathDate || requestBody.deathCity || requestBody.deathLocationCode || requestBody.deathDepartment || requestBody.deathCountry || requestBody.deathAge || requestBody.deathGeoPoint || requestBody.lastSeenAliveDate || requestBody.source ) && requestBody.q) {
        this.setStatus(400);
        return  { msg: "error - simple and complex request at the same time" };
      }
      const requestInput = new RequestInput(requestBody);
      if (requestInput.errors.length) {
        this.setStatus(400);
        return requestInput.validationResponse;
      }
      if (accept === 'text/csv' && isReadonlyCopy()) {
        this.setStatus(403);
        return { msg: "error - csv export is disabled in readonly_copy mode" };
      }
      if (accept === 'text/csv') {
        requestInput.scroll = '1m'
        requestInput.size = 1000
      }
      const requestBuild = buildRequest(requestInput);
      const accessLog = startSearchRequestLog(response, requestInput, requestBuild, Boolean(requestBody.sort));
      let result;
      try {
        result = await runRequest(requestBuild, requestInput.scroll, accessLog, { signal: getRequestSignal(request) });
      } catch (err) {
        if (applyEngineErrorToController(this, err)) {
          return { msg: (err as Error).message };
        }
        throw err;
      }
      const builtResult = buildResult(result, requestInput)

      if (accept === 'text/csv') {
        if (builtResult.response.total < 500000) {
          await this.responseJson2Csv(response, builtResult, requestInput, requestBody.headerLang, accessLog)
        } else {
          this.setStatus(402);
          return  { msg: "error - Too large request:  payment required" };
        }
      } else {
        return builtResult;
      }
    } else {
      this.setStatus(400);
      return  { msg: "error - empty request" };
    }
  }

  private async responseJson2Csv(response: express.Response, builtResult: Result, requestInput: RequestInput, headerLang: string, accessLog?: SearchAccessLog): Promise<void> {
    let requestBuild;
    let result;
    response.setHeader('Content-disposition', 'attachment; filename=download.csv');
    response.setHeader('total-results', builtResult.response.total);
    response.setHeader('Content-Type', 'text/csv');

    const csvStream = format({
      headers: false,
      writeHeaders: true,
      delimiter: ',',
      transform: (row: any) => {
        // remove id, score and scores column
        row.splice(0, 2)
        row.splice(1, 1)
        // prettify date format
        if (row[4] !== 'date_naissance') {
          row.splice(4, 1, row[4].replace(/(\d{4})(\d{2})(\d{2})/,"$3/$2/$1"))
          row.splice(14, 1, row[14].replace(/(\d{4})(\d{2})(\d{2})/,"$3/$2/$1"))
        }
        return row
      }
    });

    // pipe csvstream write to response
    csvStream.pipe(response)

    if (headerLang === 'french') {
      csvStream.write([
        ...resultsHeader.map(h => h.labelFr.replace(/\.location/, '').replace(/\./,' '))
      ]
      );
    } else {
      csvStream.write([
        ...resultsHeader.map(h => h.label.replace(/\.location/, '').replace(/\./,' '))
      ]
      );
    }
    builtResult.response.persons.forEach((row: any) => {
      csvStream.write([
        ...resultsHeader.map(key => prettyString(jsonPath(row, key.label)))
      ])
    });
    while ( builtResult.response.persons.length > 0 ) {
      requestInput.scrollId = builtResult.response.scrollId
      requestBuild = buildRequest(requestInput);
      result = await runRequest(requestBuild, requestInput.scroll, accessLog, { signal: getContextSignal() });
      builtResult = buildResult(result, requestInput)
      builtResult.response.persons.forEach((row: any) => {
        csvStream.write([
          ...resultsHeader.map(key => prettyString(jsonPath(row, key.label)))
        ])
      });
    }
    csvStream.end()
  }

  /**
   * Search by ID
   * @summary Use unique identifier to search for people
   * @param id Person unique identifier
   */
  @Response<ErrorResponse>('400', 'Bad request')
  @Response<Result>('200', 'OK')
  @Tags('Simple')
  @Get('/id/{id}')
  public async searchId(
    @Path() id: string,
    @Request() request?: express.Request
  ): Promise<Result> {
    const requestInput = new RequestInput({id});
    const accessLog = startSearchAccessLog(request?.res, 'id_lookup');
    const requestBuild = buildRequest(requestInput);
    let result;
    try {
      result = await runRequest(requestBuild, requestInput.scroll, accessLog, { signal: getContextSignal() });
    } catch (err) {
      if (applyEngineErrorToController(this, err)) {
        return { msg: (err as Error).message };
      }
      throw err;
    }
    const builtResult = buildResult(result, requestInput)
    return builtResult
  }



  /**
   * Update by ID
   * @summary Use unique identifier to search for people
   * @param id Person unique identifier
   * must be authentified (user or admin)
   */
  @Security("jwt", ["user"])
  @Response<ErrorResponse>('400', 'Bad request')
  @Response<ErrorResponse>('413', 'PDF exceeds 100 MB')
  @Response<ErrorResponse>('503', 'Correction writes paused')
  @Tags('Simple')
  @Post('/id/{id}')
  public async updateId(
    @Path() id: string,
    @Body() updateRequest: UpdateRequest,
    @Request() request: express.Request
  ): Promise<any> {
    if (isReadonlyCopy()) {
      this.setStatus(403);
      return { msg: "Forbidden in readonly_copy mode" };
    }
    // get user & rights from Security
    if (process.env.CORRECTION_WRITES_PAUSED === 'true') {
      this.setStatus(503);
      return { msg: 'Correction writes paused' };
    }
    if (!isPathComponent(id)) {
      this.setStatus(400);
      return { msg: 'Invalid person id' };
    }
    const author = (request as any).user && (request as any).user.user
    const isAdmin = (request as any).user && (request as any).user.scopes && (request as any).user.scopes.includes('admin');
    const requestInput = new RequestInput({id});
    const accessLog = startSearchAccessLog(request.res, 'id_lookup');
    const requestBuild = buildRequest(requestInput);
    let result;
    try {
      result = await runRequest(requestBuild, requestInput.scroll, accessLog, { signal: getRequestSignal(request) });
    } catch (err) {
      if (applyEngineErrorToController(this, err)) {
        return { msg: (err as Error).message };
      }
      throw err;
    }
    const builtResult = buildResult(result, requestInput)
    if (builtResult.response.persons.length > 0) {
      const proofDir = resolvePath(process.env.PROOFS, id);
      try {
        await this.handleFile(request, isAdmin ? undefined : proofDir);
      } catch (error) {
        if (!(error instanceof multer.MulterError)) throw error;
        // Multer removes the partial disk upload before propagating the limit error.
        if (error.code === 'LIMIT_FILE_SIZE') {
          this.setStatus(413);
          return { msg: 'PDF exceeds 100 MB' };
        }
        if (['LIMIT_FIELD_COUNT', 'LIMIT_FIELD_VALUE', 'LIMIT_PART_COUNT', 'LIMIT_FILE_COUNT'].includes(error.code)) {
          this.setStatus(413);
          return { msg: 'Correction form exceeds multipart limits' };
        }
        throw error;
      }
      const date = new Date(Date.now()).toISOString()
      if (!isAdmin) {
        updateRequest = {...await request.body} as UpdateUserRequest;
        const [file] = (request.files as Express.Multer.File[]) ?? [];
        let proof;
        const message = updateRequest.message;
        delete updateRequest.message;
        if (file) {
          // Keep references portable between the Compose mount and the Kubernetes PVC.
          proof = `${id}/${file.filename}`;
        } else if (typeof updateRequest.proof === 'string' && /^https?:\/\//.test(updateRequest.proof)) {
          ({ proof } = updateRequest);
        } else {
          this.setStatus(400);
          return { msg: 'Proof must be provided' }
        }
        delete updateRequest.proof;
        const correctionData: Modification = {
          id: forge.util.bytesToHex(forge.random.getBytesSync(24)),
          date,
          proof,
          auth: 0,
          author,
          fields: updateRequest
        };
        if (message) {
          correctionData.message = message;
        }
        try {
          await mkdir(proofDir, { recursive: true });
          await writeFile(join(proofDir, `${date}_${id}.json`), JSON.stringify(correctionData));
        } catch (error) {
          if (file) await rm(file.path, { force: true });
          throw error;
        }
        if (!updatedFields[id]) { updatedFields[id] = [] }
        updatedFields[id].push(correctionData);
        return { msg: "Update stored" };
      } else {
        if (!updatedFields[id]) {
          this.setStatus(406);
          return { msg: "Id exists but no update to validate" }
        } else {
          const updates = new Map<string, Modification>(
            updatedFields[id].map((update: Modification) => [update.id, update])
          );
          const submitted = Object.entries(request.body ?? {});
          const invalidIds = submitted.filter(([updateId]) => !updates.has(updateId)).map(([updateId]) => updateId);
          if (!submitted.length || invalidIds.length) {
            this.setStatus(406);
            return { msg: 'Invalid update ids', invalidIds };
          }
          const reviews = submitted.map(([updateId, value]) => ({ update: updates.get(updateId), review: parseReview(value) }));
          if (reviews.some(({ review }) => !review)) {
            this.setStatus(400);
            return { msg: 'Invalid review value' };
          }

          const count = {
            rejected: 0,
            validated: 0,
            closed: 0,
            noChange: 0
          };
          await Promise.all(reviews.map(async ({ update, review }) => {
            const auth = statusAuthMap[review.status];
            const reviewChange = optionalReviewFields.some(k => review[k] !== update.review?.[k]);
            if (update.auth === auth && !reviewChange) {
              count.noChange++;
              return;
            }
            review.date = date;
            await writeFile(join(proofDir, `${update.date}_${id}.json`), JSON.stringify({ ...update, auth, review }));
            Object.assign(update, { auth, review });
            count[review.status]++;
            if (!review.silent) {
              await sendUpdateConfirmation(update.author, review.status, review.message, id);
            }
          }));
          return { msg: 'All validations processed', ...count };
        }
      }
    } else {
      this.setStatus(404)
      return { msg: "Id not found" }
    }
  }


  /**
   * Get updates list by ID
   * @summary Use unique identifier to search for people
   * @param id Person unique identifier
   * must be authentified (user or admin)
   */
  @Security('jwt',['user'])
  @Tags('Simple')
  @Get('/updated')
  public async updateList(@Request() request: express.Request): Promise<any>  {
    if (isReadonlyCopy()) {
      this.setStatus(403);
      return { msg: "Forbidden in readonly_copy mode" };
    }
    const author = (request as any).user && (request as any).user.user
    const isAdmin = (request as any).user && (request as any).user.scopes && (request as any).user.scopes.includes('admin');
    const updates:any = isAdmin ? getAllUpdates() : getAuthorUpdates(author);
    if (Object.keys(updates).length === 0) return []
    const accessLog = startSearchAccessLog(request.res, 'id_lookup');
    const rawUpdates = await resultsFromUpdates(updates, accessLog);
    return await cleanRawUpdates(rawUpdates, updates);
  }

  private async handleFile(request: express.Request, dir?: string): Promise<void> {
    const storage = multer.diskStorage({
      destination: (_, file, cb) => {
        if (file.mimetype !== 'application/pdf') {
          return cb(new Error('Only PDF upload is allowed'), '');
        }
        void mkdir(dir, { recursive: true }).then(() => cb(null, dir), error => cb(error, ''));
      },
      filename: (_, __, cb) => cb(null, `${randomUUID()}.pdf`)
    });
    // Admin reviews can include multiple correction IDs, each with a JSON value.
    const limits = { fields: 64, fieldSize: 16 * 1024, parts: 66 };
    const parse = dir
      ? multer({ storage, limits: { ...limits, files: 1, fileSize: maxProofBytes } }).any()
      : multer({ limits }).none();
    return new Promise((resolve, reject) => {
      parse(request, request.res, error => {
        if (error) return reject(error);
        resolve();
      });
    });
  }


  /**
   * Get update proof by ID
   * @summary Use unique identifier to search for people
   * @param id Person unique identifier
   * @param updateId updateId identifier
   */
  @Response<ErrorResponse>('400', 'Bad request')
  @Tags('Proof')
  @Get('/updates/proof/{id}')
  public async getProof(
    @Request() request: express.Request,
    @Path() id: string,
  ): Promise<any> {
    if (isReadonlyCopy()) {
      this.setStatus(403);
      return { msg: "Forbidden in readonly_copy mode" };
    }
    const match = /^(.*)-([a-f0-9]+)$/.exec(id);
    const [, personId, updateId] = match ?? [];
    if (!isPathComponent(personId) || !Object.prototype.hasOwnProperty.call(updatedFields, personId)) {
      this.setStatus(404);
      return { msg: "No such person id" }
    }
    const proof = updatedFields[personId].find((update: Modification) => update.id === updateId)?.proof;
    if (typeof proof !== 'string' || !proof) {
      this.setStatus(404);
      return { msg: "No such update id" }
    }
    if (/^https?:/.test(proof)) {
      this.setStatus(406);
      return { msg: "Proof is not a file, but a web reference" }
    }
    const file = await this.openProof(personId, proof);
    if (!file) {
      this.setStatus(404);
      return { msg: 'Proof file not found' };
    }
    try {
      request.res.type('application/pdf');
      await pipeline(file.createReadStream(), request.res);
    } finally {
      await file.close();
    }
  }

  private async openProof(personId: string, proof: string) {
    const prefix = `${personId}/`;
    const filename = proof.slice(prefix.length);
    if (!proof.startsWith(prefix) || !isPathComponent(filename) || !/\.pdf$/i.test(filename)) return;

    try {
      const dir = join(await realpath(process.env.PROOFS), personId);
      if (await realpath(dir) !== dir) return;
      const path = await realpath(join(dir, filename));
      if (dirname(path) !== dir || !/\.pdf$/i.test(path)) return;

      // eslint-disable-next-line no-bitwise
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if ((await file.stat()).isFile()) return file;
      } catch (error) {
        await file.close();
        throw error;
      }
      await file.close();
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
    }
  }

  /**
   * Compare identities
   * @summary Compare identities
   */
  @Response<ErrorResponse>('400', 'Bad request')
  @Response<ScoreResult>('200', 'OK')
  @Tags('Simple')
  @Post('/compare')
  public compareIdentitiesPost(@Body() requestBody: PersonCompare): ScoreResult {
    const result = new ScoreResult(personFromRequest(requestBody.personA), personFromRequest(requestBody.personB), requestBody.params)
    return  result;
  }

}
