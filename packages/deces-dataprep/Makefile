SHELL=/bin/bash

dataprep_version := $(shell bash ./version.sh)
ifeq (${dataprep_version},)
$(error Unable to compute the dataprep version)
endif
export DATAPREP_VERSION := ${dataprep_version}
export APP=deces-dataprep
export APP_GROUP=matchID
export PWD := $(shell pwd)
export APP_PATH=${PWD}
export GIT = $(shell which git)
export GITROOT = https://github.com/matchid-project
export GIT_BRANCH = master
export GIT_BACKEND = backend
export GIT_FRONTEND = frontend
export GIT_FRONTEND_BRANCH = dev
export GIT_TOOLS = tools
export MAKEBIN = $(shell which make)
export MAKE = ${MAKEBIN} --no-print-directory -s
export ALLOW_MAKE_GIT_COMMIT ?= false
export ES_INDEX=deces
export ES_HOST ?= deces-elasticsearch
export ES_NODES=1
export ES_MEM=1024m
export ES_VERSION = 8.6.1
export ERR_MAX=20
export ES_PRELOAD=[]
export CHUNK_SIZE=10000
export RECIPE = deces_dataprep
export RECIPE_THREADS = 4
export RECIPE_QUEUE = 1
export ES_THREADS = 2
export TIMEOUT = 2520
export DATAGOUV_API = https://www.data.gouv.fr/api/1/datasets
export DATAGOUV_DATASET = fichier-des-personnes-decedees
export DATAGOUV_CONNECTOR = s3
export DATAGOUV_UPLOAD_DIR ?= ${DATAPREP_BACKEND_PATH}/upload
export STORAGE_BUCKET=${DATAGOUV_DATASET}
export REPOSITORY_BUCKET ?= ${DATAGOUV_DATASET}-elasticsearch
export DATA_DIR=${PWD}/data
export DATAPREP_BACKEND_PATH=${MONOREPO_ROOT}/packages/dataprep-backend
export DATAPREP_FRONTEND_PATH=${MONOREPO_ROOT}/packages/dataprep-frontend
export DATAPREP_BACKEND_DEPLOY_TARGET ?= backend
export BACKUP_DIR = ${DATAPREP_BACKEND_PATH}/backup
export DATA_TAG=${MONOREPO_ROOT}/.data.sha1
export BACKUP_METHOD=repository
export BACKUP_CHECK=${PWD}/backup-check
export REPOSITORY_CHECK=${PWD}/repository-check
export RECIPE_RUN_MARKER ?= ${PWD}/recipe-run
export S3_PULL_MARKER ?= ${PWD}/s3-pull
SNAPSHOT_INPUT_DIR = ${DATA_DIR}/snapshot-inputs
export DATAPREP_PROJECT_NAME ?= deces-dataprep
export DATAPREP_PROJECTS_PATH ?= ${APP_PATH}/projects
export DATAPREP_PROJECT_SOURCE_PATH ?= ${DATAPREP_PROJECTS_PATH}/${DATAPREP_PROJECT_NAME}
# files to sync:
export FILES_TO_SYNC=fichier-opposition-deces-.*.csv(.gz)?|deces-.*.txt(.gz)?
export FILES_TO_SYNC_FORCE=fichier-opposition-deces-.*.csv(.gz)?
# files to process:
# Keep selectors out of unquoted recursive commands. Local submakes inherit
# the exported value and tools explicitly quotes it across SSH.
override MAKEOVERRIDES := $(filter-out FILES_TO_PROCESS=%,$(MAKEOVERRIDES))
export FILES_TO_PROCESS ?= deces-((19[7-9][0-9]|20(0[0-9]|1[0-9]|2[0-4]))|202[56]-m(0[1-9]|1[0-2]))\.txt\.gz
export OPPOSITION_FILES_PATTERN ?= fichier-opposition-deces-.*\.csv\.gz
export SSHID=matchid@matchid.project.gmail.com
export SSHKEY_PRIVATE = ${HOME}/.ssh/id_rsa_${APP}
export SSHKEY = ${SSHKEY_PRIVATE}.pub
export SSHKEYNAME = ${APP}
export OS_TIMEOUT = 60
export SCW_SERVER_FILE_ID=scw.id
SCW_TIMEOUT= 180
EC2_PROFILE=default
EC2=ec2 ${EC2_ENDPOINT_OPTION} --profile ${EC2_PROFILE}
EC2_SERVER_FILE_ID=${PWD}/ec2.id
EC2_TIMEOUT= 120
CLOUD=SCW
SSHOPTS=-o StrictHostKeyChecking=no -i ${SSHKEY} ${CLOUD_SSHOPTS}
RCLONE_OPTS=--s3-acl=public-read
export SCW_FLAVOR=PRO2-M
export SCW_VOLUME_TYPE=sbs_volume
export SCW_VOLUME_SIZE=50000000000
export SCW_STALE_MAX_AGE_SECONDS ?= 14400
# Ubuntu 26.04 Resolute Raccoon with Docker, rclone, recode and dataprep Docker base layers.
export SCW_IMAGE_ID=b60d3767-7daa-4f1a-b908-8604134333c2
export MONOREPO_TOOLS_PATH=${APP_PATH}/../tools
export MONOREPO_ROOT=${APP_PATH}/../..
DATAPREP_BACKEND_MAKEOVERRIDES := $(filter-out APP=% APP_VERSION=%,$(MAKEOVERRIDES))
ifndef DATAPREP_BACKEND_DOCKER_IMAGE_VERSION
DATAPREP_BACKEND_DOCKER_IMAGE_VERSION := $(shell cd ${DATAPREP_BACKEND_PATH} && make -s version | awk '{print $$NF}')
endif
export DATAPREP_BACKEND_DOCKER_IMAGE_VERSION
export DATAPREP_BACKEND_DOCKER_IMAGE ?= matchid/matchid-backend:${DATAPREP_BACKEND_DOCKER_IMAGE_VERSION}
export INFRA_PATH=${MONOREPO_ROOT}/packages/deces-infra
export FRONTEND_PATH=${DATAPREP_FRONTEND_PATH}

dummy               := $(shell touch artifacts)
include ./artifacts

dataprep-backend-check:
	@if [ ! -d "${DATAPREP_BACKEND_PATH}" ]; then\
		echo "missing dataprep backend at ${DATAPREP_BACKEND_PATH}";\
		exit 1;\
	fi

dataprep-project-check:
	@if [ ! -d "${DATAPREP_PROJECT_SOURCE_PATH}" ]; then\
		echo "missing dataprep project at ${DATAPREP_PROJECT_SOURCE_PATH}";\
		exit 1;\
	fi

dataprep-frontend-check:
	@if [ ! -d "${DATAPREP_FRONTEND_PATH}" ]; then\
		echo "missing dataprep frontend at ${DATAPREP_FRONTEND_PATH}";\
		exit 1;\
	fi

config: dataprep-backend-check dataprep-project-check
	@echo checking system prerequisites
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} config ${MAKEOVERRIDES}
	@if [ "${DATAPREP_BACKEND_PATH}" = "${MONOREPO_ROOT}/packages/dataprep-backend" ]; then\
		cp artifacts ${DATAPREP_BACKEND_PATH}/artifacts;\
		cp docker-compose-local.yml ${DATAPREP_BACKEND_PATH}/docker-compose-local.yml;\
		ln -sfn ${MONOREPO_TOOLS_PATH} ${DATAPREP_BACKEND_PATH}/${GIT_TOOLS};\
		mkdir -p ${DATAPREP_BACKEND_PATH}/projects;\
		ln -sfn ${DATAPREP_PROJECT_SOURCE_PATH} ${DATAPREP_BACKEND_PATH}/projects/${DATAPREP_PROJECT_NAME};\
	fi
	@touch ${DATAPREP_BACKEND_PATH}/config
	@echo "prerequisites installed" > config

monorepo-elasticsearch:
	@if [ -d "${MONOREPO_ROOT}/packages/deces-infra" ]; then\
		env -u MAKEFLAGS -u MFLAGS ${MAKE} -C ${INFRA_PATH} elasticsearch-local ES_NODES=${ES_NODES} ES_MEM=${ES_MEM} ${MAKEOVERRIDES};\
	else\
		env -u MAKEFLAGS -u MFLAGS ${MAKE} -C ${DATAPREP_BACKEND_PATH} elasticsearch ES_NODES=${ES_NODES} ES_MEM=${ES_MEM} ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend;\
	fi

monorepo-elasticsearch-stop:
	@if [ -d "${MONOREPO_ROOT}/packages/deces-infra" ]; then\
		env -u MAKEFLAGS -u MFLAGS ${MAKE} -C ${INFRA_PATH} elasticsearch-stop ${MAKEOVERRIDES};\
	else\
		env -u MAKEFLAGS -u MFLAGS ${MAKE} -C ${DATAPREP_BACKEND_PATH} elasticsearch-stop ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend;\
	fi

frontend-config: dataprep-frontend-check
	@ln -sfn ${MONOREPO_TOOLS_PATH} ${FRONTEND_PATH}/${GIT_TOOLS}

# TEMPORARY WORKAROUND, see insee-overrides.list: months data.gouv serves wrong
# are rebuilt from INSEE's release and stored under the data.gouv file name,
# so the data.gouv sync and FILES_TO_PROCESS pick them up as usual. Skipped once
# the file is in storage, which keeps it idempotent on the remote worker too.
export INSEE_OVERRIDES_LIST ?= ${APP_PATH}/insee-overrides.list
export INSEE_FILES_URL ?= https://www.insee.fr/fr/statistiques/fichier/4190491
INSEE_OVERRIDES_DIR = ${DATA_DIR}/insee-overrides

datagouv-insee-overrides: config
	@mkdir -p ${INSEE_OVERRIDES_DIR};\
	grep -Ev '^[[:space:]]*(#|$$)' ${INSEE_OVERRIDES_LIST} | while read -r file archive; do\
		dir=${INSEE_OVERRIDES_DIR};\
		rm -f $$dir/$$file.catalog;\
		${MAKE} -C ${MONOREPO_TOOLS_PATH} get-catalog CATALOG=$$dir/$$file.catalog\
			DATAGOUV_DATASET=${DATAGOUV_DATASET} STORAGE_BUCKET=${STORAGE_BUCKET}\
			FILES_PATTERN=$$file.gz || exit 1;\
		if [ -s $$dir/$$file.catalog ]; then\
			echo "INSEE override: $$file.gz already in storage, skipping";\
			continue;\
		fi;\
		echo "INSEE override: rebuilding $$file from ${INSEE_FILES_URL}/$$archive";\
		month=$$(echo $$file | sed -n 's/^deces-\([0-9]\{4\}\)-m\([0-9]\{2\}\)\.txt$$/\1\2/p');\
		if [ -z "$$month" ]; then echo "error: $$file is not a deces-YYYY-mMM.txt file"; exit 1; fi;\
		curl -fsSL "${INSEE_FILES_URL}/$$archive" -o $$dir/$$archive || exit 1;\
		unzip -p $$dir/$$archive '*.csv' > $$dir/$$file.csv || exit 1;\
		LC_ALL=C awk -f ${APP_PATH}/insee-csv-to-txt.awk $$dir/$$file.csv > $$dir/$$file || exit 1;\
		records=$$(($$(grep -c '' $$dir/$$file.csv) - 1));\
		lines=$$(wc -l < $$dir/$$file);\
		if [ "$$records" -le 0 ] || [ "$$records" -ne "$$lines" ]; then\
			echo "error: $$archive has $$records records, converted $$lines"; exit 1;\
		fi;\
		top=$$(tail -n +2 $$dir/$$file.csv | cut -d';' -f7 | tr -d '"' | cut -c1-6 | sort | uniq -c | sort -rn | awk 'NR==1{print $$2}');\
		if [ "$$top" != "$$month" ]; then\
			echo "error: $$archive mostly holds deaths of $$top, expected $$month"; exit 1;\
		fi;\
		iconv -f UTF-8 -t ISO-8859-1 $$dir/$$file > $$dir/$$file.latin1 || exit 1;\
		mv $$dir/$$file.latin1 $$dir/$$file && gzip -f $$dir/$$file || exit 1;\
		${MAKE} -C ${MONOREPO_TOOLS_PATH} storage-push FILE=$$dir/$$file.gz\
			DATAGOUV_DATASET=${DATAGOUV_DATASET} STORAGE_BUCKET=${STORAGE_BUCKET}\
			RCLONE_OPTS='${RCLONE_OPTS}' || exit 1;\
		echo "INSEE override: stored $$file.gz ($$records records, deaths mostly of $$month)";\
	done

datagouv-to-storage: config datagouv-insee-overrides
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} datagouv-to-storage \
		DATAGOUV_DATASET=${DATAGOUV_DATASET} STORAGE_BUCKET=${STORAGE_BUCKET}\
		FILES_PATTERN='${FILES_TO_SYNC}' FILES_PATTERN_FORCE='${FILES_TO_SYNC_FORCE}' &&\
	touch datagouv-to-storage

datagouv-to-s3: datagouv-to-storage
	touch datagouv-to-s3

datagouv-to-upload: FORCE
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} datagouv-get-files \
		DATAGOUV_DATASET=${DATAGOUV_DATASET} DATA_DIR=${DATAGOUV_UPLOAD_DIR}\
		FILES_PATTERN='${FILES_TO_SYNC}' FILES_PATTERN_FORCE='${FILES_TO_SYNC_FORCE}' &&\
	touch datagouv-to-upload

FORCE:

${DATA_TAG}: FORCE config
ifneq (${EXPECTED_DATA_VERSION},)
	@set -eo pipefail; \
	if [ "${DATAPREP_VERSION}" != "${EXPECTED_DATAPREP_VERSION}" ]; then\
		printf 'Expected worker dataprep version %s, got %s\n' "${EXPECTED_DATAPREP_VERSION}" "${DATAPREP_VERSION}" >&2; exit 1;\
	fi;\
	version=$$(bash "${APP_PATH}/data-version.sh" local \
		--strict-dir \
		--input-dir "${SNAPSHOT_INPUT_DIR}" \
		--files-pattern '${FILES_TO_PROCESS}' \
		--opp-pattern '${OPPOSITION_FILES_PATTERN}'); \
	if [ "$$version" != "${EXPECTED_DATA_VERSION}" ]; then\
		printf 'Expected staged data version %s, got %s\n' "${EXPECTED_DATA_VERSION}" "$$version" >&2; exit 1;\
	fi;\
	printf '%s\n' "$$version" > "${DATA_TAG}"
else
	@if [ -n "${DATA_VERSION_OVERRIDE}" ]; then\
		printf '%s\n' "${DATA_VERSION_OVERRIDE}" > ${DATA_TAG};\
	else\
		env -u MAKEFLAGS -u MFLAGS APP_VERSION=data-version DECES_BACKEND_APP_VERSION=data-version \
			${MAKE} -C ${MONOREPO_ROOT} data-version ${MAKEOVERRIDES} > /dev/null;\
	fi
endif

data-tag: ${DATA_TAG}

dataprep-version:
	@echo ${DATAPREP_VERSION}

version-files:
	@export LC_COLLATE=C; export LC_ALL=C; cat tagfiles.version | xargs -I '{}' find {} -type f | egrep -v '.tar.gz$$|.pyc$$|.gitignore$$' | sort

${BACKUP_CHECK}: data-tag
	${MAKE} -s -C ${MONOREPO_TOOLS_PATH} get-catalog CATALOG=${BACKUP_CHECK}\
		DATAGOUV_DATASET=${DATAGOUV_DATASET} STORAGE_BUCKET=${STORAGE_BUCKET}\
		FILES_PATTERN=esdata_${DATAPREP_VERSION}_$$(cat ${DATA_TAG}).tar &&\
	if [ -s "${BACKUP_CHECK}" ]; then\
		echo classic backup already exist on remote storage;\
	else\
		rm -f "${BACKUP_CHECK}";\
		echo no previous classic backup found;\
	fi;\

backup-check: ${BACKUP_CHECK}

repository-config: config
	@if [ -d "${INFRA_PATH}" ]; then\
		${MAKE} -C ${INFRA_PATH} elasticsearch-repository-config\
			REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
			${MAKEOVERRIDES};\
	else\
		${MAKE} -C ${DATAPREP_BACKEND_PATH} elasticsearch-repository-config\
			REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
			${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend;\
	fi && touch repository-config

${REPOSITORY_CHECK}: repository-config data-tag
	@set -euo pipefail; \
	ES_BACKUP_NAME=esdata_${DATAPREP_VERSION}_$$(cat ${DATA_TAG});\
	if [ -d "${INFRA_PATH}" ]; then\
		list_out=$$(${MAKE} -C ${INFRA_PATH} elasticsearch-repository-list\
			REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
			${MAKEOVERRIDES});\
		rc=0; grep -Fqx -- "$${ES_BACKUP_NAME}" <<<"$$list_out" || rc=$$?;\
	else\
		check_out=$$(${MAKE} -C ${DATAPREP_BACKEND_PATH} elasticsearch-repository-check\
			REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
			${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend ES_BACKUP_NAME=$${ES_BACKUP_NAME});\
		rc=0; grep -Eq "^snapshot found" <<<"$$check_out" || rc=$$?;\
	fi;\
	if [ "$$rc" -eq 0 ]; then\
		echo "snapshot found for or $${ES_BACKUP_NAME} in elasticsearch repository";\
		printf '%s\n' "$${ES_BACKUP_NAME}" > "${REPOSITORY_CHECK}";\
	elif [ "$$rc" -eq 1 ]; then\
		echo "no snapshot found for $${ES_BACKUP_NAME} elasticsearch repository";\
	else\
		exit "$$rc";\
	fi

repository-check: ${REPOSITORY_CHECK}

check-s3: ${BACKUP_METHOD}-check
	touch check-s3

check-upload:
	@touch check-upload

backup-pull: data-tag
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} storage-pull\
		STORAGE_BUCKET=${STORAGE_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
		FILE=esdata_${DATAPREP_VERSION}_$$(cat ${DATA_TAG}).tar &&\
	touch backup-pull

dev: config monorepo-elasticsearch frontend-config
	@${MAKE} -C ${DATAPREP_BACKEND_PATH} backend-dev ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend &&\
	${MAKE} -C ${FRONTEND_PATH} frontend-dev GIT_BRANCH=${GIT_FRONTEND_BRANCH} NPM_AUDIT_IGNORE=true ${MAKEOVERRIDES} &&\
		echo matchID started, go to http://localhost:8081

dev-stop:
	@if [ -f config ]; then\
		if [ -d "${FRONTEND_PATH}" ]; then ${MAKE} -C ${FRONTEND_PATH} frontend-dev-stop ${MAKEOVERRIDES}; fi;\
		${MAKE} -C ${DATAPREP_BACKEND_PATH} backend-dev-stop ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend;\
		${MAKE} monorepo-elasticsearch-stop ${MAKEOVERRIDES};\
	fi

up:
	@unset APP;unset APP_VERSION;\
	${MAKE} monorepo-elasticsearch ${MAKEOVERRIDES};\
	${MAKE} -C ${DATAPREP_BACKEND_PATH} ${DATAPREP_BACKEND_DEPLOY_TARGET} ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend && echo matchID backend services started

dataprep-backend-recipe-run:
	@env -u APP_VERSION -u MAKEFLAGS -u MFLAGS ${MAKE} -C ${DATAPREP_BACKEND_PATH} recipe-run \
		ES_HOST=${ES_HOST} \
		CHUNK_SIZE=${CHUNK_SIZE} RECIPE=${RECIPE} RECIPE_THREADS=${RECIPE_THREADS} RECIPE_QUEUE=${RECIPE_QUEUE} \
		ES_PRELOAD='${ES_PRELOAD}' ES_THREADS=${ES_THREADS} \
		STORAGE_BUCKET=${STORAGE_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY} \
		OPPOSITION_FILES_PATTERN='${OPPOSITION_FILES_PATTERN}' \
		${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend \
		$(if ${EXPECTED_DATA_VERSION},DATAGOUV_CONNECTOR=upload UPLOAD="${SNAPSHOT_INPUT_DIR}" FILES_TO_PROCESS='${FILES_TO_PROCESS}')

dataprep-backend-logs:
	@(docker logs --tail=200 matchid-backend 2>/dev/null || docker logs --tail=200 matchid-backend-dev)

recipe-run-local: data-tag
	@if [ ! -f "${RECIPE_RUN_MARKER}" ];then\
		mkdir -p $$(dirname "${RECIPE_RUN_MARKER}") $$(dirname "${S3_PULL_MARKER}");\
		echo running recipe on data FILES_TO_PROCESS="${FILES_TO_PROCESS}" $$(cat ${DATA_TAG}), dataprep ${DATAPREP_VERSION};\
		env -u APP_VERSION -u MAKEFLAGS -u MFLAGS ${MAKE} -C ${DATAPREP_BACKEND_PATH} version APP=backend;\
		${MAKE} dataprep-backend-recipe-run ${MAKEOVERRIDES} \
			&&\
		touch "${RECIPE_RUN_MARKER}" "${S3_PULL_MARKER}" &&\
			(echo esdata_${DATAPREP_VERSION}_$$(cat ${DATA_TAG}).tar > elasticsearch-restore);\
	fi

recipe-run: monorepo-elasticsearch recipe-run-local

full-check: datagouv-to-${DATAGOUV_CONNECTOR} check-${DATAGOUV_CONNECTOR}
	@if [ -s ${BACKUP_METHOD}-check -a -z "${NO_CHECK}" ]; then\
		echo recipe has already been runned on full and saved on remote storage;\
		touch "${RECIPE_RUN_MARKER}" watch-run backup backup-push repository-push no-remote;\
	fi

full: full-check recipe-run
	@echo Total records in index: `docker exec -i ${ES_HOST} curl localhost:9200/_cat/indices | awk '{printf $$7}'`
	@touch full


backend-clean-logs:
	rm -f ${DATAPREP_BACKEND_PATH}/log/*${RECIPE}*log

watch-run:
	@if [ -f watch-run ] && [ -s "${REPOSITORY_CHECK}" ]; then \
		echo "recipe skipped because snapshot $$(cat "${REPOSITORY_CHECK}") already exists in repository"; \
	else \
		timeout=${TIMEOUT} ; LOG_FILE=""; \
		until [ "$$timeout" -le 0 ] || [ -n "$$LOG_FILE" ]; do \
			LOG_FILE=$$(find ${DATAPREP_BACKEND_PATH}/log/ -maxdepth 1 -type f -name '*-${RECIPE}.log' | sort | tail -1); \
			if [ -z "$$LOG_FILE" ]; then \
				echo -en "\rwaiting for dataprep log $$timeout"; \
				((timeout--)); sleep 1; \
			fi; \
		done; \
		echo; \
		if [ -z "$$LOG_FILE" ]; then\
			echo "no dataprep log found for ${RECIPE} in ${DATAPREP_BACKEND_PATH}/log";\
			exit 1;\
		fi;\
		timeout=${TIMEOUT} ; ret=1 ; \
			until [ "$$timeout" -le 0 -o "$$ret" -eq "0"  ] ; do \
				((tail $$LOG_FILE | grep "end of all" > /dev/null) || exit 1) ; \
				ret=$$? ; \
				if [ "$$ret" -ne "0" ] ; then \
					grep inserted $$LOG_FILE |awk 'BEGIN{s=0}{t=$$4;s+=$$14}END{printf("\rwrote %d in %s",s,t)}' ;\
					grep -i Ooops $$LOG_FILE | wc -l | awk '($$1>${ERR_MAX}){exit 1}' || exit 0;\
					sleep 10 ;\
				fi ; ((timeout--)); done ; \
		LOG_FILE=$$(find ${DATAPREP_BACKEND_PATH}/log/ -maxdepth 1 -type f -name '*-${RECIPE}.log' | sort | tail -1);\
		((egrep -i 'end : run|Ooops' $$LOG_FILE | tail -5) && exit 1) || \
		egrep 'end : run.*successfully' $$LOG_FILE; \
	fi

backup-restore: backup-pull
	@if [ ! -f "elasticsearch-restore" ];then\
		${MAKE} -C ${DATAPREP_BACKEND_PATH} elasticsearch-restore ES_BACKUP_FILE=esdata_${DATAPREP_VERSION}_$$(cat ${DATA_TAG}).tar \
			${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend \
			&& (echo esdata_${DATAPREP_VERSION}_$$(cat ${DATA_TAG}).tar > elasticsearch-restore);\
	fi

repository-restore: repository-check
	@if [ ! -f "elasticsearch-restore" ];then\
		ES_BACKUP_NAME=esdata_${DATAPREP_VERSION}_$$(cat ${DATA_TAG});\
		if [ -d "${INFRA_PATH}" ]; then\
			${MAKE} -C ${INFRA_PATH} elasticsearch-restore\
				REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
				ES_INDEX=${ES_INDEX} ES_BACKUP_NAME=$${ES_BACKUP_NAME} ${MAKEOVERRIDES};\
		else\
			${MAKE} -C ${DATAPREP_BACKEND_PATH} elasticsearch-repository-restore\
				REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
				ES_INDEX=${ES_INDEX} ES_BACKUP_NAME=$${ES_BACKUP_NAME} ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend;\
		fi && (echo $${ES_BACKUP_NAME} > elasticsearch-restore);\
	fi

elasticsearch-restore: ${BACKUP_METHOD}-restore

backup-dir:
	mkdir -p ${BACKUP_DIR}

backup: data-tag
	@if [ ! -f backup ];then\
		ES_BACKUP_FILE=esdata_${DATAPREP_VERSION}_$$(cat ${DATA_TAG}).tar;\
		ES_BACKUP_FILE_SNAR=esdata_${DATAPREP_VERSION}_$$(cat ${DATA_TAG}).snar;\
		if [ ! -f "${BACKUP_DIR}/$$ES_BACKUP_FILE" ];then\
			${MAKE} -C ${DATAPREP_BACKEND_PATH} elasticsearch-backup \
				ES_BACKUP_FILE=$$ES_BACKUP_FILE\
				ES_BACKUP_FILE_SNAR=$$ES_BACKUP_FILE_SNAR ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend;\
		fi;\
		touch backup;\
	fi

backup-push: data-tag backup
	@if [ ! -f backup-push ];then\
		ES_BACKUP_FILE_ROOT=esdata_${DATAPREP_VERSION}_$$(cat ${DATA_TAG});\
		${MAKE} -C ${DATAPREP_BACKEND_PATH} elasticsearch-storage-push\
			STORAGE_BUCKET=${STORAGE_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
			ES_BACKUP_FILE=$$ES_BACKUP_FILE_ROOT.tar\
			ES_BACKUP_FILE_SNAR=$$ES_BACKUP_FILE_ROOT.snar ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend &&\
			touch backup-push &&\
			SIZE=`cd ${BACKUP_DIR}; du -sh $$ES_BACKUP_FILE_ROOT.tar`;\
			echo pushed $$SIZE to storage ${DATAGOUV_DATASET};\
	fi

repository-push: data-tag
	@set -euo pipefail; \
	if [ ! -f repository-push ];then\
		ES_BACKUP_NAME=esdata_${DATAPREP_VERSION}_$$(cat ${DATA_TAG});\
		rm -f "${REPOSITORY_CHECK}";\
		${MAKE} repository-check ${MAKEOVERRIDES};\
		if [ -s "${REPOSITORY_CHECK}" ]; then\
			echo "snapshot $${ES_BACKUP_NAME} already exists in elasticsearch repository; preserving existing snapshot";\
			touch repository-push;\
		else\
			if [ -d "${INFRA_PATH}" ]; then\
				${MAKE} -C ${INFRA_PATH} elasticsearch-repository-backup\
					REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
					ES_INDEX=${ES_INDEX} ES_BACKUP_NAME=$${ES_BACKUP_NAME} ${MAKEOVERRIDES};\
			else\
				${MAKE} -C ${DATAPREP_BACKEND_PATH} elasticsearch-repository-backup\
					REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
					ES_INDEX=${ES_INDEX} ES_BACKUP_NAME=$${ES_BACKUP_NAME} ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend;\
			fi && touch repository-push;\
		fi;\
	fi

repository-backup-tmp: data-tag
	@ES_BACKUP_NAME=esdata_tmp_${DATAPREP_VERSION}_$$(cat ${DATA_TAG});\
	if [ -d "${INFRA_PATH}" ]; then\
		${MAKE} -C ${INFRA_PATH} elasticsearch-repository-backup\
			REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
			ES_INDEX=${ES_INDEX} ES_BACKUP_NAME=$${ES_BACKUP_NAME} ${MAKEOVERRIDES};\
	else\
		${MAKE} -C ${DATAPREP_BACKEND_PATH} elasticsearch-repository-backup-async\
			REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
			ES_INDEX=${ES_INDEX} ES_BACKUP_NAME=$${ES_BACKUP_NAME} ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend;\
	fi

respository-cleanse:
	@(ES_BACKUP_NAME=esdata_tmp_${DATAPREP_VERSION}_$$(cat ${DATA_TAG});\
	if [ -d "${INFRA_PATH}" ]; then\
		${MAKE} -C ${INFRA_PATH} elasticsearch-repository-delete\
			REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
			ES_INDEX=${ES_INDEX} ES_BACKUP_NAME=$${ES_BACKUP_NAME} > /dev/null 2>&1;\
	else\
		${MAKE} -C ${DATAPREP_BACKEND_PATH} elasticsearch-repository-delete\
			REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
			ES_INDEX=${ES_INDEX} ES_BACKUP_NAME=$${ES_BACKUP_NAME} ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend > /dev/null 2>&1;\
	fi) || exit 0

down:
	@if [ -f config ]; then\
		if [ -d "${FRONTEND_PATH}" ]; then ${MAKE} -C ${FRONTEND_PATH} frontend-dev-stop ${MAKEOVERRIDES}; fi;\
		(${MAKE} -C ${DATAPREP_BACKEND_PATH} backend-stop ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend || true);\
		(${MAKE} -C ${DATAPREP_BACKEND_PATH} backend-dev-stop ${DATAPREP_BACKEND_MAKEOVERRIDES} APP=backend || true);\
		${MAKE} monorepo-elasticsearch-stop ${MAKEOVERRIDES};\
	fi

clean: down
	@rm -rf ${DATA_DIR} data-tag config \
		${RECIPE_RUN_MARKER} ${S3_PULL_MARKER} backup-check datagouv-to-* check-* elasticsearch-restore watch-run full\
		backup backup-pull backup-push repository-push repository-config repository-check no-remote \
		${DATAPREP_BACKEND_PATH}/config ${DATAPREP_BACKEND_PATH}/artifacts ${DATAPREP_BACKEND_PATH}/docker-compose-local.yml \
		${DATAPREP_FRONTEND_PATH}/artifacts

# launch all locally
# configure
all-step0: config

# first step should be 1h30 to 10 hours if not already runned (can't be travis-ed)
ifneq (${EXPECTED_DATA_VERSION},)
# The producer already checked the source bucket. Download only the verified catalog.
.PHONY: snapshot-stage
snapshot-stage: config
	@set -euo pipefail; \
	mkdir -p "${DATA_DIR}"; \
	stage=$$(mktemp -d "${DATA_DIR}/snapshot-stage.XXXXXX"); \
	trap 'rm -rf "$$stage"' EXIT; \
	LC_ALL=C ${MAKE} -C ${MONOREPO_TOOLS_PATH} get-catalog ${MAKEOVERRIDES} \
		STORAGE_BUCKET=${STORAGE_BUCKET} CATALOG="$$stage/death.catalog" \
		FILES_PATTERN='${FILES_TO_PROCESS}'; \
	LC_ALL=C ${MAKE} -C ${MONOREPO_TOOLS_PATH} get-catalog ${MAKEOVERRIDES} \
		STORAGE_BUCKET=${STORAGE_BUCKET} CATALOG="$$stage/opposition.catalog" \
		FILES_PATTERN='${OPPOSITION_FILES_PATTERN}'; \
	if [ ! -s "$$stage/death.catalog" ]; then \
		printf 'No death files matched %s in %s\n' "${FILES_TO_PROCESS}" "${STORAGE_BUCKET}" >&2; exit 1; \
	fi; \
	if [ ! -s "$$stage/opposition.catalog" ]; then \
		printf 'No opposition register matched %s in %s\n' "${OPPOSITION_FILES_PATTERN}" "${STORAGE_BUCKET}" >&2; exit 1; \
	fi; \
	mkdir "$$stage/oppositions"; \
	while IFS= read -r file; do\
		${MAKE} -C ${MONOREPO_TOOLS_PATH} storage-pull ${MAKEOVERRIDES} \
			STORAGE_BUCKET=${STORAGE_BUCKET} FILE="$$file" DATA_DIR="$$stage/oppositions"; \
	done < "$$stage/opposition.catalog"; \
	version=$$(bash "${APP_PATH}/data-version.sh" catalog \
		--death-catalog "$$stage/death.catalog" \
		--opp-catalog "$$stage/opposition.catalog" \
		--opp-dir "$$stage/oppositions"); \
	if [ "$$version" != "${EXPECTED_DATA_VERSION}" ]; then\
		printf 'Expected source data version %s, got %s\n' "${EXPECTED_DATA_VERSION}" "$$version" >&2; exit 1;\
	fi; \
	mkdir "$$stage/inputs"; \
	while IFS= read -r file; do\
		mv "$$stage/oppositions/$$file" "$$stage/inputs/$$file"; \
	done < "$$stage/opposition.catalog"; \
	while IFS= read -r file; do\
		${MAKE} -C ${MONOREPO_TOOLS_PATH} storage-pull ${MAKEOVERRIDES} \
			STORAGE_BUCKET=${STORAGE_BUCKET} FILE="$$file" DATA_DIR="$$stage/inputs"; \
		if [ ! -s "$$stage/inputs/$$file" ]; then\
			printf 'Staged death file is missing or empty: %s\n' "$$file" >&2; exit 1;\
		fi;\
		if [[ "$$file" == *.gz ]] && ! gzip -t "$$stage/inputs/$$file" 2>/dev/null; then\
			printf 'Staged death file is corrupt gzip: %s\n' "$$file" >&2; exit 1;\
		fi;\
	done < "$$stage/death.catalog"; \
	rm -rf "${SNAPSHOT_INPUT_DIR}.prev"; \
	if [ -e "${SNAPSHOT_INPUT_DIR}" ]; then\
		mv -T "${SNAPSHOT_INPUT_DIR}" "${SNAPSHOT_INPUT_DIR}.prev"; \
	fi; \
	mv -T "$$stage/inputs" "${SNAPSHOT_INPUT_DIR}"; \
	rm -rf "${SNAPSHOT_INPUT_DIR}.prev"

all-step1: snapshot-stage
	@set -euo pipefail; \
	rm -f "${REPOSITORY_CHECK}"; \
	${MAKE} repository-check ${MAKEOVERRIDES}; \
	if [ -s "${REPOSITORY_CHECK}" ]; then\
		echo "snapshot $$(cat "${REPOSITORY_CHECK}") already exists in repository; skipping recipe-run and backup";\
		mkdir -p $$(dirname "${RECIPE_RUN_MARKER}") $$(dirname "${S3_PULL_MARKER}");\
		touch "${RECIPE_RUN_MARKER}" "${S3_PULL_MARKER}" watch-run "${BACKUP_METHOD}-push";\
	else\
		${MAKE} recipe-run ${MAKEOVERRIDES};\
	fi
else
all-step1: full
endif

# second step is backup
all-step2: ${BACKUP_METHOD}-push

all: all-step0 all-step1 watch-run all-step2
	@echo ended with succes !!!

# launch remote

remote-config: config $(if ${EXPECTED_DATA_VERSION},,data-tag)
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-config\
		APP=${APP} APP_VERSION=${DATAPREP_VERSION} CLOUD_TAG=data:$(if ${EXPECTED_DATA_VERSION},${EXPECTED_DATA_VERSION},$$(cat ${DATA_TAG}))-prep:${DATAPREP_VERSION}\
		REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_BUCKET=${STORAGE_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
        SCW_IMAGE_ID=${SCW_IMAGE_ID} SCW_FLAVOR=${SCW_FLAVOR} SCW_VOLUME_SIZE=${SCW_VOLUME_SIZE} SCW_VOLUME_TYPE=${SCW_VOLUME_TYPE} \
		GIT_BRANCH=${GIT_BRANCH} ${MAKEOVERRIDES}

remote-deploy:
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-deploy\
		APP=${APP} APP_VERSION=${DATAPREP_VERSION} GIT_BRANCH=${GIT_BRANCH} \
		REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_BUCKET=${STORAGE_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
		${MAKEOVERRIDES}

remote-step1: $(if ${EXPECTED_DATA_VERSION},,data-tag)
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-actions\
		APP=${APP} APP_VERSION=${DATAPREP_VERSION} GIT_BRANCH=${GIT_BRANCH} \
		ACTIONS="all-step1"\
		REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_BUCKET=${STORAGE_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
		CHUNK_SIZE=${CHUNK_SIZE} ES_THREADS=${ES_THREADS} RECIPE_THREADS=${RECIPE_THREADS} ES_MEM=${ES_MEM} RECIPE_QUEUE=${RECIPE_QUEUE} \
		$(if ${EXPECTED_DATA_VERSION},,DATA_VERSION_OVERRIDE=$$(cat ${DATA_TAG})) \
		DECES_BACKEND_APP_VERSION=data-version BACKUP_METHOD=${BACKUP_METHOD} ${MAKEOVERRIDES}

remote-watch:
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-actions\
		APP=${APP} APP_VERSION=${DATAPREP_VERSION} GIT_BRANCH=${GIT_BRANCH} \
		ACTIONS="watch-run"\
		${MAKEOVERRIDES}

remote-step2: $(if ${EXPECTED_DATA_VERSION},,data-tag)
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-actions\
		APP=${APP} APP_VERSION=${DATAPREP_VERSION} GIT_BRANCH=${GIT_BRANCH} \
		ACTIONS="all-step2"\
		REPOSITORY_BUCKET=${REPOSITORY_BUCKET} STORAGE_BUCKET=${STORAGE_BUCKET} STORAGE_ACCESS_KEY=${STORAGE_ACCESS_KEY} STORAGE_SECRET_KEY=${STORAGE_SECRET_KEY}\
		$(if ${EXPECTED_DATA_VERSION},,DATA_VERSION_OVERRIDE=$$(cat ${DATA_TAG})) \
		DECES_BACKEND_APP_VERSION=data-version BACKUP_METHOD=${BACKUP_METHOD} ${MAKEOVERRIDES}

remote-clean:
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-clean\
		APP=${APP} APP_VERSION=${DATAPREP_VERSION} GIT_BRANCH=${GIT_BRANCH} \
		${MAKEOVERRIDES}
	@rm -f ${MONOREPO_TOOLS_PATH}/configured/*.deployed > /dev/null 2>&1

remote-clean-stale:
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} SCW-instance-delete-stale-running\
		APP=${APP} APP_VERSION=${DATAPREP_VERSION} GIT_BRANCH=${GIT_BRANCH} \
		CLOUD_APP=deces-dataprep SCW_STALE_NAME_PREFIX=matchID-deces-dataprep- \
		SCW_STALE_MAX_AGE_SECONDS=${SCW_STALE_MAX_AGE_SECONDS} ${MAKEOVERRIDES}

# Allow the worker's validated runtime files after initial configuration.
remote-all:
	@if [ ! -f "no-remote" ];then\
		set -e; \
		cleanup() { ${MAKE} remote-clean ${MAKEOVERRIDES} || true; }; \
		${MAKE} remote-clean-stale ${MAKEOVERRIDES}; \
		trap cleanup EXIT; \
		${MAKE} remote-config ${MAKEOVERRIDES} REMOTE_GIT_ALLOW_GENERATED_FILES=false; \
		for step in remote-deploy remote-step1 remote-watch remote-step2; do\
			${MAKE} "$$step" ${MAKEOVERRIDES} REMOTE_GIT_ALLOW_GENERATED_FILES=true; \
		done; \
		trap - EXIT; \
		cleanup;\
	fi


# optimize delays
remote-docker-pull-base: config remote-config remote-deploy
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-docker-pull DOCKER_IMAGE=python:3.9-slim-bullseye
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-docker-pull DOCKER_IMAGE=docker.elastic.co/elasticsearch/elasticsearch:${ES_VERSION}
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-docker-pull DOCKER_IMAGE=${DATAPREP_BACKEND_DOCKER_IMAGE}

remote-base-image-prepare: config remote-config remote-deploy remote-docker-pull-base
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="sudo env DEBIAN_FRONTEND=noninteractive apt-get install -yq recode"

remote-base-image-smoke: config remote-config remote-deploy
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="lsb_release -a"
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="command -v docker"
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="docker version"
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="docker compose version"
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="docker-compose version"
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="command -v rclone"
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="command -v recode"
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="docker image inspect python:3.9-slim-bullseye"
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="docker image inspect docker.elastic.co/elasticsearch/elasticsearch:${ES_VERSION}"
	@${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="docker image inspect ${DATAPREP_BACKEND_DOCKER_IMAGE}"

dataprep-backend-base-image:
	@set -e; \
	cleanup() { ${MAKE} remote-clean ${MAKEOVERRIDES} || true; }; \
	trap cleanup EXIT; \
	${MAKE} remote-config remote-deploy remote-base-image-prepare remote-base-image-smoke ${MAKEOVERRIDES}; \
	${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="sync"; \
	${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="rm -rf ${APP_GROUP} && sync"; \
	sleep 5; \
	${MAKE} -C ${MONOREPO_TOOLS_PATH} SCW-instance-snapshot \
		GIT_BRANCH=${GIT_BRANCH} APP=${APP} APP_VERSION=${DATAPREP_BACKEND_DOCKER_IMAGE_VERSION} \
		CLOUD_TAG=data:$$(cat ${DATA_TAG})-prep:${DATAPREP_VERSION} CLOUD_APP=deces-dataprep \
		${MAKEOVERRIDES}; \
	${MAKE} -C ${MONOREPO_TOOLS_PATH} SCW-instance-image \
		GIT_BRANCH=${GIT_BRANCH} APP=${APP} APP_VERSION=${DATAPREP_BACKEND_DOCKER_IMAGE_VERSION} \
		CLOUD_TAG=data:$$(cat ${DATA_TAG})-prep:${DATAPREP_VERSION} CLOUD_APP=deces-dataprep \
		${MAKEOVERRIDES}; \
	SCW_IMAGE_ID=$$(cat ${MONOREPO_TOOLS_PATH}/cloud/SCW.image.id); \
	echo "dataprep-backend base image: $$SCW_IMAGE_ID"; \
	trap - EXIT; \
	cleanup

update-base-image: config remote-config remote-deploy remote-docker-pull-base
	@\
	APP_VERSION=$$(cd ${DATAPREP_BACKEND_PATH} && make version | awk '{print $$NF}');\
	${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="sudo apt upgrade -y"; \
	${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="sync"; \
	${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-cmd REMOTE_CMD="rm -rf ${APP_GROUP} && sync"; \
	sleep 5;\
	${MAKE} -C ${MONOREPO_TOOLS_PATH} SCW-instance-snapshot \
		GIT_BRANCH=${GIT_BRANCH} APP=${APP} APP_VERSION=$${APP_VERSION} CLOUD_TAG=data:$$(cat ${DATA_TAG})-prep:${DATAPREP_VERSION}\
		CLOUD_APP=deces-dataprep;\
	${MAKE} -C ${MONOREPO_TOOLS_PATH} SCW-instance-image \
		CLOUD_APP=deces-dataprep;\
	SCW_IMAGE_ID=$$(cat ${MONOREPO_TOOLS_PATH}/cloud/SCW.image.id)/;\
	cat ${APP_PATH}/Makefile | sed "s/^export SCW_IMAGE_ID=.*/export SCW_IMAGE_ID=$${SCW_IMAGE_ID}" \
		> ${APP_PATH}/Makefile.tmp && mv ${APP_PATH}/Makefile.tmp ${APP_PATH}/Makefile;\
	${MAKE} -C ${MONOREPO_TOOLS_PATH} remote-clean;\
	if [ "$$ALLOW_MAKE_GIT_COMMIT" = "true" ]; then\
		${GIT} add Makefile && ${GIT} commit -m 'chore: update SCW_IMAGE_ID';\
	else\
		echo "SCW_IMAGE_ID updated in Makefile; review and commit manually";\
	fi
