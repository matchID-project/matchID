FROM ghcr.io/rhanka/base/node-dev:26@sha256:fec922260433efeec04cf72abf0674b84387b2ff5b64431ff8516b16a82de5a1 AS base
# node-dev runs as uid 65532; the global npm install below needs root.
USER 0:0
ENV HOME=/root
COPY --from=node:24.22.2-alpine3.24@sha256:a34ab6d7f6f4813f4d0c5469d74685604b962fbdbf5793a7bc7b4998ecb867c8 /usr/local/bin/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node"]
ARG proxy

ARG http_proxy
ARG https_proxy
ARG no_proxy
ARG npm_registry
ARG sass_registry
ARG NPM_FIX
ARG NPM_LATEST
ARG NPM_VERBOSE
ARG NPM_AUDIT_IGNORE
ARG app_path
ARG app_name
ARG api_path
ARG app_ver
ENV APP ${APP}
ENV APP_VERSION ${app_ver}

WORKDIR /$app_path

# use proxy & private npm registry
RUN if [ ! -z "$http_proxy" ] ; then \
        npm config delete proxy; \
        npm config set proxy $http_proxy; \
        npm config set https-proxy $https_proxy ; \
        npm config set no-proxy $no_proxy; \
   fi ; \
   [ -z "${npm_registry}" ] || npm config set registry=$npm_registry; \
   [ -z "${sass_registry}" ] || npm config set sass_binary_site=$sass_registry;

RUN [ -z "${NPM_LATEST}" ] || npm i npm@latest -g

COPY package.json ./

RUN package_version="${APP_VERSION}" ; \
    printf '%s\n' "${package_version}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.-]+)?$$' || package_version="0.0.0-${package_version}" ; \
    npm --no-git-tag-version version "${package_version}"
RUN if [ -z "${NPM_VERBOSE}" ]; then\
      npm install;  \
    else \
      npm install --verbose; \
    fi

RUN if [ -z "${NPM_AUDIT_IGNORE}" ]; then\
      if [ ! -z "${NPM_AUDIT_LEVEL}" ]; then\
        npm config set audit-level ${NPM_AUDIT_LEVEL};\
      fi;\
      if [ -z "${NPM_FIX}" ]; then \
        npm audit --registry=https://registry.npmjs.org || npm audit --production --registry=https://registry.npmjs.org; \
      else \
        npm audit fix --registry=https://registry.npmjs.org || npm audit --production --registry=https://registry.npmjs.org; \
      fi;\
    fi

# Give Vite write access to the app directory and dependency caches.
RUN chown -R 65532 .
################################
# Step 2: "development" target #
################################
FROM base as development
ARG http_proxy
ARG https_proxy
ARG no_proxy
ARG npm_registry
ARG sass_registry
ARG MIRROR_DEBIAN
ARG app_path
ARG app_name
ARG app_ver
ARG PORT

EXPOSE ${PORT}

ENV HOME=/home/nonroot
USER 65532
CMD ["npm", "run", "dev"]

################################
# Step 3:   "build" target     #
################################
FROM base as build
ARG http_proxy
ARG https_proxy
ARG no_proxy
ARG npm_registry
ARG sass_registry

ARG app_path
ARG app_name
ARG app_ver
ARG app_pkg
ENV APP ${app_name}
ENV APP_PKG ${app_pkg}
ENV APP_VERSION ${app_ver}
ENV APP_NAME ${app_name}

# VOLUME /$app_path/build

COPY --chown=65532 ${app_pkg}-${APP_VERSION}.tar.gz .

ENV HOME=/home/nonroot
USER 65532
RUN  set -ex ; tar -zxvf ${APP_PKG}-${APP_VERSION}.tar.gz  && \
     npm run build 2>&1 | tee npm.log; egrep -E '(ERROR|error)' npm.log && exit 1 ; rm -f npm.log \
     rm -rf ${APP_PKG}-${APP_VERSION}.tar.gz

CMD ["npm", "run", "build"]
