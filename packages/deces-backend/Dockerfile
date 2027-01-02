#######################
# Step 1: Base target #
#######################
FROM node:24.22.2-alpine3.24 AS development-base
ARG http_proxy
ARG https_proxy
ARG no_proxy
ARG npm_registry
ARG npm_ssl
ARG MIRROR_DEBIAN
ARG NPM_LATEST
ARG app_path

# Base dir /app
WORKDIR /$app_path

# update alpine w/proxy & mirror
RUN echo "$http_proxy $no_proxy" && set -x && \
   apk update && apk upgrade && apk add --no-cache curl

# use proxy & private npm registry
RUN if [ ! -z "$http_proxy" ] ; then \
        npm config delete proxy; \
        npm config set proxy $http_proxy; \
        npm config set https-proxy $https_proxy; \
        npm config set no-proxy $no_proxy; \
   fi ; \
   [ -z "$npm_registry" ] || npm config set registry=$npm_registry; \
   [ -z "$npm_ssl" ] || npm config set strict-ssl false ;

RUN [ -z "${NPM_LATEST}" ] || npm i npm@latest -g

################################
# Step 2: "development" target #
################################
FROM development-base AS development
ARG app_ver
ARG app_path
ARG app_name
ARG port
ARG NPM_FIX
ARG NPM_VERBOSE
ENV APP_VERSION ${app_ver}
ENV NPM_CONFIG_LOGLEVEL debug

COPY package.json package-lock.json ./

RUN if [ -z "${NPM_VERBOSE}" ]; then\
      npm ci;  \
    else \
      npm ci --verbose; \
    fi

#RUN if [ -z "${NPM_FIX}" ]; then \
#      npm audit --registry=https://registry.npmjs.org; \
#    else \
#      npm audit fix --registry=https://registry.npmjs.org; \
#    fi

VOLUME /${app_path}/src
VOLUME /${app_path}/dist
VOLUME /${app_path}/tests
VOLUME /${app_path}/data

COPY tsconfig*.json ./
COPY eslint.config.mjs ./

# Expose the listening port of your app
EXPOSE ${port}

CMD ["npm","run", "dev", "--verbose"]

FROM ghcr.io/rhanka/base/node-dev:26@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51 AS production-build-base
WORKDIR /app
ARG http_proxy
ARG https_proxy
ARG no_proxy
ARG npm_registry
ARG npm_ssl
ARG NPM_VERBOSE

RUN if [ -n "$http_proxy" ]; then \
        npm config set proxy "$http_proxy" https-proxy "$https_proxy" noproxy "$no_proxy"; \
    fi; \
    if [ -n "$npm_registry" ]; then npm config set registry "$npm_registry"; fi; \
    if [ -n "$npm_ssl" ]; then npm config set strict-ssl false; fi; \
    if [ -n "$NPM_VERBOSE" ]; then npm config set loglevel verbose; fi

COPY --chown=65532:65532 package.json package-lock.json ./

FROM production-build-base AS build-source
RUN npm ci --no-audit
COPY --chown=65532:65532 tsconfig*.json eslint.config.mjs ./
COPY --chown=65532:65532 src ./src

FROM build-source AS build
RUN npm run build

FROM build AS test
ENV NODE_ENV=development
COPY --chown=65532:65532 tests/clients_test.csv /deces-backend/tests/clients_test.csv
COPY --chown=65532:65532 scripts ./scripts
COPY --from=backend_test_data --chown=65532:65532 /communes.json /disposable-mail.txt /userDB.json /wikidata.json ./data/
# Vitest compiles the source itself. Threads also avoid the fork worker's kill EACCES on Kiri.
RUN mkdir -p data/jobs data/proofs && rm -rf dist
CMD ["npm", "test", "--", "--pool=threads"]

FROM build-source AS production-build
RUN npm run build -- -p tsconfig.production.json && \
    find dist -type f -name '*.map' -delete

FROM production-build-base AS production-dependencies
ARG NPM_AUDIT_DRY_RUN
RUN npm ci --omit=dev --no-audit && \
    (npm audit --omit=dev --audit-level=high --json --registry=https://registry.npmjs.org || [ "$NPM_AUDIT_DRY_RUN" = true ])

FROM ghcr.io/rhanka/base/node:26@sha256:f1c4092f4e76e2aabea0e664a63e2f87be4939e8ac9d68e40d420adda87ccaf0 AS production
# The pinned libstdc++ package includes a GDB Python auto-load script.
USER 0:0
RUN ["/usr/bin/node", "-e", "require('node:fs').rmSync('/usr/lib/libstdc++.so.6.0.36-gdb.py', { force: true })"]

ARG app_path=deces-backend
ARG port=8080
ARG DATA_DIR=data
ENV NODE_ENV=production
WORKDIR /${app_path}

COPY package.json ./
COPY --from=production-build /app/dist ./dist
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --chown=65532:65532 ${DATA_DIR}/communes.json ${DATA_DIR}/disposable-mail.txt ${DATA_DIR}/wikidata.json ./data/
# The common A/B image never embeds real accounts: A receives its userDB.json
# through a Secret/volume mount, B runs with this empty database.
RUN ["/usr/bin/node", "-e", "const fs = require('node:fs'); fs.writeFileSync('data/userDB.json', '{}'); fs.chownSync('data/userDB.json', 65532, 65532);"]
COPY prepare-storage.cjs ./
RUN ["/usr/bin/node", "-e", "const fs = require('node:fs'); for (const dir of ['data/jobs', 'data/proofs']) { fs.mkdirSync(dir); fs.chownSync(dir, 65532, 65532); }"]

USER 65532:65532
EXPOSE ${port}
HEALTHCHECK --interval=5m --timeout=5s --start-period=45s \
    CMD ["node", "-e", "require('node:http').get('http://127.0.0.1:8080/deces/api/v1/healthcheck', res => process.exit(res.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"]

ENTRYPOINT ["/usr/bin/node"]
CMD ["dist/index.js"]
