FROM cgr.dev/chainguard/wolfi-base@sha256:046a67617955321254c25dcffa15f1e0d237249e244286edebf0e3a4ea526a22 AS build
ARG WOLFI_FALLBACK=0
ARG http_proxy
ARG https_proxy
ARG no_proxy
WORKDIR /build
RUN apk add --no-cache python-3.11 python-3.11-dev py3.11-pip build-base && \
    python3.11 --version && python3.11 -m venv /opt/app-venv
COPY requirements.txt .
RUN /opt/app-venv/bin/python -m pip install "setuptools>=65,<66" wheel && \
    /opt/app-venv/bin/python -m pip install --no-build-isolation smart-open==4.2.0 && \
    /opt/app-venv/bin/python -m pip install -r requirements.txt && \
    /opt/app-venv/bin/python -m pip uninstall -y setuptools wheel

# The final ghcr.io/rhanka/base/python-matchid image already provides the interpreter.
# When testing with a bare Wolfi final base, pass --build-arg WOLFI_FALLBACK=1
# to add the interpreter and runtime libraries for the venv.
RUN mkdir -p /fallback-runtime && \
    if [ "$WOLFI_FALLBACK" = 1 ]; then \
        mkdir -p /fallback-runtime/etc/apk && \
        cp -r /etc/apk/keys /etc/apk/repositories /fallback-runtime/etc/apk/ && \
        apk --root /fallback-runtime --initdb --no-cache --no-scripts add python-3.11-base libstdc++ libgomp && \
        rm -rf /fallback-runtime/etc/apk /fallback-runtime/lib/apk; \
    fi

# Preserve the API's env shebang and the curl checks in the backend Makefile.
RUN mkdir -p /fallback-runtime/etc/apk /fallback-runtime/usr/bin && \
    cp -r /etc/apk/keys /etc/apk/repositories /fallback-runtime/etc/apk/ && \
    apk --root /fallback-runtime --initdb --no-cache --no-scripts add curl && \
    rm -rf /fallback-runtime/etc/apk /fallback-runtime/lib/apk && \
    rm -f /fallback-runtime/usr/bin/env && \
    cp /bin/busybox /fallback-runtime/usr/bin/env && \
    mkdir -p /app-layout/conf/run /app-layout/log /app-layout/upload

FROM ghcr.io/rhanka/base/python-matchid:3.11 AS production
ARG APP=matchID
ARG BACKEND_PORT=8081
ENV PATH=/opt/app-venv/bin:/usr/local/bin:/usr/bin:/bin \
    PYTHONPATH="" \
    APP=${APP} \
    BACKEND_PORT=${BACKEND_PORT} \
    BACKEND_DEBUG=False \
    BACKEND_RELOAD=False

USER 0
WORKDIR /${APP}
COPY --from=build /fallback-runtime/ /
COPY --from=build /opt/app-venv /opt/app-venv
COPY --from=build /app-layout/ ./
COPY requirements.txt .
COPY code/ code/
COPY conf/ conf/
COPY referential_data/ referential_data/
COPY tests/ tests/

VOLUME ["/projects", "/log", "/models", "/upload", "/tests"]
EXPOSE ${BACKEND_PORT}

ENTRYPOINT []
CMD ["./code/api.py"]

FROM production AS development
ARG APP
ENV BACKEND_PORT=${BACKEND_PORT}
ENV APP=${APP}
ENV BACKEND_DEBUG=True
ENV BACKEND_RELOAD=True

VOLUME /${APP}/code
VOLUME /${APP}/conf
VOLUME /${APP}/projects
VOLUME /${APP}/referential_data
VOLUME /${APP}/log
VOLUME /${APP}/models
VOLUME /${APP}/upload
VOLUME /${APP}/tests

EXPOSE ${BACKEND_PORT}
