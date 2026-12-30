############################
# Artillery.io load tester #
############################
FROM ghcr.io/rhanka/base/node-dev:26@sha256:fec922260433efeec04cf72abf0674b84387b2ff5b64431ff8516b16a82de5a1
# The base image runs as a non-root user. Global npm installs need root.
USER 0:0
ENV HOME=/root
ARG http_proxy
ARG https_proxy
ARG no_proxy
ARG npm_registry

# Base dir /app

WORKDIR /artillery

VOLUME /artillery/reports/

# use proxy & private npm registry
RUN if [ ! -z "$http_proxy" ] ; then \
        npm config delete proxy; \
        npm config set proxy $http_proxy; \
        npm config set https-proxy $https_proxy; \
        npm config set no-proxy $no_proxy; \
   fi ; \
   [ -z "$npm_registry" ] || npm config set registry=$npm_registry

RUN npm install -g artillery@2.0.34
ENV PERF_MAX_USERS=40
ENTRYPOINT [ "artillery" ]
CMD ["run -e development", "-o reports/report.json", "scenario.yml"]
