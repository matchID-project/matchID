import express from 'express';
import { Router } from 'express';
import swaggerJsdoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';
import * as swaggerDocument from '../api/swagger.json';
import { getCwd } from 'swagger-ui-svelte';

export const router = Router();

// Swagger specs are built lazily on the first docs request: importing this
// module (which server.ts always does) must not scan the controllers with
// swaggerJsdoc, and in readonly_copy mode the router is never mounted.
let specsCache: any;
let setupMiddleware: any;

const getSpecs = (): any => {
  if (specsCache) {
    return specsCache;
  }
  const swaggerDefinitionTemplate: any = {
    info: {
      title: "API personnes décédées",
      version: process.env.APP_VERSION,
      description:
      `API pour faciliter le rapprochement des personnes decedees\n \n Swagger File: [${process.env.APP_URL}/deces/api/v1/docs/swagger.json](${process.env.APP_URL}/deces/api/v1/docs/swagger.json)`,
      license: {
        name: "lgpl-3.0",
        url: "https://choosealicense.com/licenses/lgpl-3.0/"
      },
      contact: {
        name: "MatchID",
        url: `${process.env.APP_URL}`,
        email: `${process.env.API_EMAIL}`
      }
    },
    servers: [
      {
        url: `${process.env.APP_URL}/deces/api/v1`,
        description: "Backend API URL"
      }
    ]
  }

  const options = {
    swaggerDefinition: {...swaggerDefinitionTemplate},
    apis: ["**/*.controller.{ts,js}"]
  }
  options.swaggerDefinition.openapi = '3.0.0'
  const specs: any = swaggerJsdoc(options);

  for (const [path, operations] of Object.entries(swaggerDocument.paths)) {
    specs.paths[path] = {...specs.paths[path], ...operations};
  }
  specs.components = {...specs.components, ...swaggerDocument.components}

  specsCache = specs;
  return specsCache;
};

const getSetupMiddleware = (): any => {
  if (!setupMiddleware) {
    setupMiddleware = swaggerUi.setup(getSpecs());
  }
  return setupMiddleware;
};

// publish swagger json (optional)
router.get(`/swagger.json`, (_, res: any) => res.send(getSpecs()));
router.get(`/tsoa.json`, (_, res: any) => res.send(swaggerDocument));

// deafult swagger-example.json replaced by local swagger file
// this could also be done using a res.redirect('/path/to/swagger`)
router.get(`/svelte/swagger-example.json`, (_, res: any) => res.send(getSpecs()));
router.use(`/svelte`, express.static(getCwd(), { 'index': ['index.html'] }));
router.use(`/`, swaggerUi.serve, (req: any, res: any, next: any) => getSetupMiddleware()(req, res, next));
