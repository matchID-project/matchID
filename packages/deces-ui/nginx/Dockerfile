# syntax=docker/dockerfile:1
#######################
# Step 1: Base target #
#######################
FROM nginx:1.27-alpine AS development-base
ARG app_name
ARG app_ver

WORKDIR /home/nginx

COPY run.sh run.sh
COPY nginx-dev.template /etc/nginx/nginx.template

RUN  [ -f "run.sh" ] && chmod +x run.sh

EXPOSE 80
################################
# Step 2: "development" target #
################################
FROM development-base AS development
ARG app_name
ARG app_ver

COPY default-dev.template /etc/nginx/conf.d/default.template

CMD ["/home/nginx/run.sh"]
FROM --platform=$BUILDPLATFORM golang:1.26-alpine3.24@sha256:331a6c8bb44067c328e5bf9b1dece056b1583432ece8f14fd160166c12fc98ef AS launcher
ARG TARGETOS
ARG TARGETARCH
WORKDIR /build
COPY --from=nginx-launcher entrypoint.go ./
RUN CGO_ENABLED=0 GOOS="$TARGETOS" GOARCH="$TARGETARCH" \
    go build -trimpath -ldflags="-s -w" -o /build/deces-ui-nginx entrypoint.go

FROM scratch AS frontend-assets
ARG app_name
ARG app_ver
ADD ${app_name}-${app_ver}-frontend-dist.tar.gz /assets/

FROM ghcr.io/rhanka/base/web:mainline@sha256:e1e60acee37ab61e6546cd25dc2a38e133ea52d47b0910039a76cfb91d98ea3a AS production
COPY --from=launcher /build/deces-ui-nginx /usr/local/bin/deces-ui-nginx
COPY --from=frontend-assets /assets/public/ /usr/share/nginx/html/
COPY nginx-run.template default-run.template /etc/nginx/templates/
ENV NGINX_LAUNCHER_PROFILE=deces-ui \
    NGINX_MAIN_TEMPLATE=/etc/nginx/templates/nginx-run.template \
    NGINX_SERVER_TEMPLATE=/etc/nginx/templates/default-run.template
USER 65532:65532
EXPOSE 8083
ENTRYPOINT ["/usr/local/bin/deces-ui-nginx"]
CMD ["-g", "daemon off;"]
