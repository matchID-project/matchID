# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM golang:1.26-alpine3.24@sha256:331a6c8bb44067c328e5bf9b1dece056b1583432ece8f14fd160166c12fc98ef AS launcher
ARG TARGETOS
ARG TARGETARCH
WORKDIR /build
COPY --from=nginx-launcher entrypoint.go ./
RUN CGO_ENABLED=0 GOOS="$TARGETOS" GOARCH="$TARGETARCH" \
    go build -trimpath -ldflags="-s -w" -o /build/nginx-launcher entrypoint.go

FROM ghcr.io/rhanka/base/web:mainline@sha256:e1e60acee37ab61e6546cd25dc2a38e133ea52d47b0910039a76cfb91d98ea3a AS base
COPY --from=launcher /build/nginx-launcher /usr/local/bin/nginx-launcher
ENV NGINX_LAUNCHER_PROFILE=dataprep \
    NGINX_MAIN_TEMPLATE=/etc/nginx/nginx.template \
    NGINX_SERVER_TEMPLATE=/etc/nginx/conf.d/default.template
USER 65532:65532
EXPOSE 80
ENTRYPOINT ["/usr/local/bin/nginx-launcher"]
CMD ["-g", "daemon off;"]

FROM base AS development
ARG app_name
ARG app_ver
COPY nginx-dev.template /etc/nginx/nginx.template
COPY default-dev.template /etc/nginx/conf.d/default.template

FROM scratch AS frontend-assets
ARG app_pkg
ARG app_ver
ADD dist/${app_pkg}-${app_ver}-dist.tar.gz /assets/

FROM base AS production
ARG app_name
ARG app_pkg
ARG app_ver
COPY nginx-run.template /etc/nginx/nginx.template
COPY default-run.template /etc/nginx/conf.d/default.template
COPY gzip.conf /etc/nginx/gzip.conf
COPY --from=frontend-assets /assets/dist/ /usr/share/nginx/html/
VOLUME /var/log/nginx
