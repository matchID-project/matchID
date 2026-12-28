#######################
# Step 1: Base target #
#######################
FROM python:3.9-slim-bookworm@sha256:a02e9c5406c416c504d6c9a1a306ff4080c3173f1008d192f953bd20382a2d5c as base
ARG http_proxy
ARG https_proxy
ARG no_proxy
ARG APP

WORKDIR /${APP}
COPY requirements.txt .

RUN set -eux;\
    apt-get update -y &&\
    apt-get upgrade -y &&\
    apt-get install curl build-essential -y &&\
    python -m pip install --upgrade "pip<24" "setuptools<45" &&\
    pip install `echo $http_proxy | sed 's/\(\S\S*\)/--proxy \1/'` -r requirements.txt &&\
    apt-get autoremove build-essential -y &&\
    apt-get purge perl manpages libfakeroot:amd64 gpg-agent dpkg-dev dirmngr -y &&\
    apt-get autoclean -y &&\
    rm -rf /var/lib/apt/lists/*

RUN mkdir -p code\
             conf/run\
             log\
             referential_data\
             tests\
             upload

################################
# Step 2: "production" target #
################################
FROM base as production
ARG APP
ENV BACKEND_PORT ${BACKEND_PORT}
ENV BACKEND_DEBUG False
ENV BACKEND_RELOAD False
ENV APP ${APP}

WORKDIR /${APP}

COPY code/ code/
COPY conf/ conf/
COPY referential_data/ referential_data/
COPY tests/ tests/

VOLUME /${APP}/projects
VOLUME /${APP}/log
VOLUME /${APP}/models
VOLUME /${APP}/upload
VOLUME /${APP}/tests

EXPOSE ${BACKEND_PORT}

CMD ["./code/api.py"]

################################
# Step 3: "development" target #
################################
FROM production as development
ARG APP
ENV BACKEND_PORT ${BACKEND_PORT}
ENV APP ${APP}
ENV BACKEND_DEBUG True
ENV BACKEND_RELOAD True

VOLUME /${APP}/code
VOLUME /${APP}/conf
VOLUME /${APP}/projects
VOLUME /${APP}/referential_data
VOLUME /${APP}/log
VOLUME /${APP}/models
VOLUME /${APP}/upload
VOLUME /${APP}/tests

EXPOSE ${BACKEND_PORT}

CMD ["./code/api.py"]
