import multer from 'multer';
import express from 'express';
import forge from 'node-forge';
import { Controller, Hidden, Get, Post, Delete, Route, Query, Tags, Request, Path, Security, Response, SuccessResponse } from 'tsoa';
import { csvHandle, returnBulkResults, deleteThreadJob } from '../processStream';
import { readCsvOptions, resolveCsvDateFormat } from '../csvOptions';
import type { BulkResultFailure, BulkResultCancellation } from '../csvFailure';
import { validateWebhookUrl, isWebhookValidated } from '../webhook';
import { isReadonlyCopy } from '../backendMode';
import { startSearchAccessLog } from '../searchAccessLog';

interface BulkActiveStatus {
  status: 'active';
  id: string;
  progress: number | {rows?: number; percentage?: number};
}

interface BulkWaitStatus {
  status: 'wait';
  id: string;
  remainingRowsActive: {priority?: number; progress?: number; remainingRows?: number; rows?: number}[];
  remainingRowsWaiting: number;
  activeJobs: number;
  waitingJobs: number;
  priority?: number;
}

type BulkPollingResponse = BulkActiveStatus | BulkWaitStatus;

interface BulkResultMessage {
  msg: string;
}

type BulkJsonCell = string | number | boolean | {[key: string]: unknown} | unknown[] | null;

/** Canonical JSON columns contain decoded values. Renamed JSON columns retain their original CSV text. */
interface BulkResultRecord {
  /** First record contains the header and mapping. Subsequent records contain the original cells and data-row number. */
  metadata: {header?: string[]; mapping?: {[key: string]: string}; source?: {[key: string]: string}; sourceLineNumber?: number};
  birthGeoPoint?: BulkJsonCell;
  deathGeoPoint?: BulkJsonCell;
  block?: BulkJsonCell;
  [key: string]: unknown;
}

/**
 * @swagger
 * tags:
 *   name: Bulk
 *   description: Rapprochement par lot
 */
@Route('search')
export class BulkController extends Controller {

  /**
   * @swagger
   *  /search/csv:
   *    post:
   *      summary: Rapprochement par lot
   *      description: Launch bulk matching using csv
   *      tags: [Bulk]
   *      requestBody:
   *        required: false
   *        content:
   *          multipart/form-data:
   *            schema:
   *              type: object
   *              properties:
   *                firstName:
   *                  type: string
   *                  description: Colonne du prénom
   *                  example: "Prenom"
   *                lastName:
   *                  type: string
   *                  description: Colonne du nom du nom de famille
   *                  example: "Nom"
   *                legalName:
   *                  type: string
   *                  description: Colonne du nom d'usage
   *                  example: "NomUsage"
   *                sex:
   *                  type: string
   *                  description: Colonne du sexe de l'identité. Valeurs possibles "M" et "H" pour homme, "F" pour femme.
   *                  example: "Sexe"
   *                birthDate:
   *                  type: string
   *                  description: Colonne de la date de naissance. Par défaut au format JJ/MM/AAAA. Pour un format indiquer un format different il faut utiliser le paramtre dateFormat
   *                  example: "Date"
   *                birthCity:
   *                  type: string
   *                  description: Colonne de la commune de naissance
   *                  example: "ComunneNaissance"
   *                birthDepartment:
   *                  type: string
   *                  description: Colonne du département de naissance
   *                  example: "DepartementNaissance"
   *                birthCountry:
   *                  type: string
   *                  description: Colonne du pays de naissance
   *                  example: "PaysNaissance"
   *                deathDate:
   *                  type: string
   *                  description: Colonne de la date de décès
   *                  example: "DeathDate"
   *                deathCity:
   *                  type: string
   *                  description: Colonne de la commune de décès
   *                  example: "CommuneDeces"
   *                deathDepartment:
   *                  type: string
   *                  description: Colonne du département de décès
   *                  example: "DepartementDeces"
   *                deathCountry:
   *                  type: string
   *                  description: Colonne du pays de décès
   *                  example: "PaysDeces"
   *                lastSeenAliveDate:
   *                  type: string
   *                  description: Colonne de la dernière fois que la personne était vue en vie
   *                  example: "DerniereVue"
   *                chunkSize:
   *                  type: number
   *                  description: Taille du lot pour le  traitement
   *                  example: 20
   *                dateFormat:
   *                  type: string
   *                  description: Format to parse birthdate
   *                  example: yyyy-MM-dd
   *                candidateNumber:
   *                  type: number
   *                  description: Maximum number of matchs candidates to return per identity
   *                  example: 1
   *                sep:
   *                  type: string
   *                  description: Caractère séparateur
   *                  example: ","
   *                encoding:
   *                  type: string
   *                  description: Codage des caractères
   *                skipLines:
   *                  type: number
   *                  description: Nombre de lignes à sauter
   *                webhook:
   *                  type: string
   *                  description: URL du webhook appelé pour started, completed ou failed. Le résultat d’un traitement réussi peut ensuite déclencher deleted à son expiration.
   *                  example: "https://example.com/callback"
   *                fileName:
   *                  type: string
   *                  description: Fichier CSV contenant le noms des identités à comparer
   *                  format: binary
   *      responses:
   *        200:
   *          description: Success de request
   *          content:
   *            application/json:
   *              schema:
   *               allOf:
   *                 - $ref: '#/components/schemas/HealthcheckResponse'
   *                 - example:
   *                     id: 'abc'
   *                     msg: 'started'
   */
  @Security("jwt", ["user"])
  @Tags('Bulk')
  @Hidden()
  @Post('/csv')
  public async uploadCsv(@Request() request: express.Request): Promise<any> {
    if (isReadonlyCopy()) {
      this.setStatus(403);
      return { msg: 'Forbidden in readonly_copy mode' };
    }
    await this.handleFile(request);
    // file will be in request.randomFileIsHere, it is a buffer
    if (request.files && request.files.length as number > 0) {
      // Use random number as enctyption key
      const bytes = forge.random.getBytesSync(32);
      const randomKey = forge.util.bytesToHex(bytes);

      let options: Awaited<ReturnType<typeof readCsvOptions>>;
      try {
        options = await readCsvOptions(request.body, (request.files as Express.Multer.File[])[0].buffer);
      } catch {
        this.setStatus(400);
        return {msg: 'Invalid CSV options'};
      }
      if (options.dateFormat !== undefined && options.dateFormatA !== undefined && options.dateFormat !== options.dateFormatA) {
        this.setStatus(400);
        return {msg: 'Conflicting dateFormat and dateFormatA options'};
      }
      options.dateFormat = resolveCsvDateFormat(options);

      // Webhook validation rules
      if (options.webhook) {
        const validation = validateWebhookUrl(options.webhook);
        if (!validation.isValid) {
          this.setStatus(400);
          return { msg: validation.message };
        }
        if (!isWebhookValidated(options.webhook)) {
          this.setStatus(400);
          return { msg: 'Webhook must be registered and validated before submitting a bulk job' };
        }
      }

      const accessLog = startSearchAccessLog(request.res, 'bulk_csv');
      const user = (request as express.Request & {user: {user: string}}).user.user;
      return await csvHandle(request, {...options, user, randomKey, totalRows: 0}, accessLog);
    } else {
      // res.send({msg: 'no files attached'});
      return {msg: 'no files attached'};
    }
  }

  /** Obtenir le statut et le résultat CSV du traitement. */
  @Security("jwt", ["user"])
  @Tags('Bulk')
  @SuccessResponse('200', 'Job status, results availability or a CSV download')
  @Response<BulkResultFailure | BulkResultCancellation>('400', 'The job failed, was cancelled or its results could not be read')
  @Get('/csv/{jobId}')
  public async downloadCsv(
    @Request() request: express.Request, @Path() jobId: string, @Query() order?: string
  ): Promise<BulkPollingResponse | BulkResultMessage> {
    if (isReadonlyCopy()) {
      this.setStatus(403);
      return { msg: 'Forbidden in readonly_copy mode' };
    }
    await returnBulkResults(request.res, jobId, 'csv', order);
    return undefined;
  }

  /** Obtenir le statut et le résultat JSON du traitement. */
  @Security("jwt", ["user"])
  @Tags('Bulk')
  @SuccessResponse('200', 'Job status, results availability or a JSON download')
  @Response<BulkResultFailure | BulkResultCancellation>('400', 'The job failed, was cancelled or its results could not be read')
  @Get('/json/{jobId}')
  public async downloadJson(
    @Request() request: express.Request, @Path() jobId: string
  ): Promise<BulkPollingResponse | BulkResultMessage | BulkResultRecord[]> {
    if (isReadonlyCopy()) {
      this.setStatus(403);
      return { msg: 'Forbidden in readonly_copy mode' };
    }
    await returnBulkResults(request.res, jobId, 'json', undefined);
    return undefined;

  }

  /**
   * @swagger
   * /search/csv/{jobId}:
   *    delete:
   *      description: Annuler un traitement en cours
   *      summary: Annuler un traitement en cours
   *      tags: [Bulk]
   *      parameters:
   *       - in: path
   *         name: jobId
   *         schema:
   *           type: string
   *           example: 'abc'
   *         required: true
   *         description: ID of the job
   *      responses:
   *        200:
   *          description: Success de request
   *          content:
   *            application/json:
   *              schema:
   *               allOf:
   *                 - $ref: '#/components/schemas/HealthcheckResponse'
   *                 - example:
   *                     msg: 'Job 1234 cancelled'
   */
  @Security("jwt", ["user"])
  @Tags('Bulk')
  @Hidden()
  @Delete('/csv/{jobId}')
  public async deleteJob(@Request() request: express.Request, @Path() jobId: string): Promise<BulkResultMessage | void> {
    if (isReadonlyCopy()) {
      this.setStatus(403);
      return { msg: 'Forbidden in readonly_copy mode' };
    }
    await deleteThreadJob(request.res, jobId, (request as express.Request & {user: {user: string; scopes: string[]}}).user);

  }


  private handleFile(request: express.Request): Promise<any> {
    // const multerSingle = multer().single("randomFileIsHere");
    const multerSingle = multer().any();
    return new Promise((resolve, reject) => {
      multerSingle(request, undefined, (error: any) => {
        if (error) {
          reject(error);
        }
        resolve(true);
      });
    });
  }

}
