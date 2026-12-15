import { generateRoutes, generateSpec, ExtendedRoutesConfig, ExtendedSpecConfig } from "tsoa";


(async () => {
  const specOptions: ExtendedSpecConfig = {
    basePath: "/api",
    host: `${process.env.APP_URL}`,
    entryFile: './src/index.ts',
    specVersion: 3,
    outputDirectory: './src/api',
    noImplicitAdditionalProperties: "silently-remove-extras",
    controllerPathGlobs: ['./src/controllers/**/*controller.ts'],
    // A CSV result has a text/csv download and an application/json polling response.
    specMerging: 'recursive',
    spec: {
      paths: {
        '/search/csv/{jobId}': {
          get: {responses: {'200': {content: {'text/csv': {schema: {type: 'string'}}}}}},
        },
      },
    },
    securityDefinitions: {
      jwt: {
        type: "oauth2",
        flow: "password",
        tokenUrl: "/deces/api/v1/auth",
        scopes: {
          admin: "administration access"
        }
      },
    }
  };

  const routeOptions: ExtendedRoutesConfig = {
    basePath: '/deces/api/v1',
    entryFile: './src/index.ts',
    routesDir: './src/routes',
    middleware: 'express',
    noImplicitAdditionalProperties: "silently-remove-extras",
    authenticationModule: "./src/authentification.ts",
    bodyCoercion: true
  };

  const metadata = await generateSpec(specOptions);
  await generateRoutes(routeOptions, undefined, undefined, metadata);

})();
