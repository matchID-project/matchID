# Makefile for deces-infra
# Infrastructure services management (elasticsearch, redis, etc.)

SHELL=/bin/bash

# Infrastructure-specific variables
export INFRA_PATH ?= $(shell pwd)
export MONOREPO_ROOT ?= $(abspath ${INFRA_PATH}/../..)
export DC ?= docker compose
export DC_NETWORK ?= matchid
export APP_GROUP ?= matchID
export APP_BACKEND ?= deces-backend
export DATA_DIR ?= $(abspath ${INFRA_PATH}/../../data)
export DATAPREP_VERSION_FILE ?= ${MONOREPO_ROOT}/.dataprep.sha1
export DATA_VERSION_FILE ?= ${MONOREPO_ROOT}/.data.sha1
export SCW_REGION ?= fr-par
export SCW_ENDPOINT ?= s3.fr-par.scw.cloud

# Elasticsearch configuration variables
export ES_HOST ?= elasticsearch
export ES_PORT ?= 9200
export ES_TIMEOUT ?= 60
export ES_RESTORE_TIMEOUT ?= 480
export ES_INDEX ?= deces
export ES_MAX_RESULTS ?= 10000
export ES_DATA ?= ${DATA_DIR}/esdata
export ES_NODES ?= 1
export ES_MEM ?= 512m
export ES_MMAP_DISABLED ?= false
export ES_UID ?= $(shell id -u)
export ES_GID ?= 0
export ES_JAVA_OPTS=$(strip -Xms${ES_MEM} -Xmx${ES_MEM} $(if $(filter true,$(ES_MMAP_DISABLED)),-Dnode.store.allow_mmap=false))
export ES_VERSION = 8.6.1
export ES_BACKUP_BASENAME := esdata
export ES_REPOSITORY_READONLY ?= false
export ES_MEM_KUBE?=$(shell echo -n ${ES_MEM} | sed 's/\s*m/Mi/')
export REDIS_DATA ?= ${DATA_DIR}/redisdata
export REDIS_TIMEOUT ?= 30
export MAILDEV_UI_PORT ?= 1080
export ES_EXPORT_CONTAINER ?= deces-elasticsearch
export ES_COUNT_FILE ?=
export ES_SAMPLE_FILE ?=
export ES_SAMPLE_SIZE ?= 1000
export ES_SAMPLE_SEED ?= 424242
export BACKUP_TIMEOUT ?= 1800

# Elasticsearch targets
elasticsearch-stop:
	@echo docker-compose down matchID elasticsearch
	@if [ -f "${INFRA_PATH}/docker-compose-elasticsearch.yml" ]; then ${DC} -f ${INFRA_PATH}/docker-compose-elasticsearch.yml down;fi

elasticsearch-repository-creds: elasticsearch-start
	@if [ ! -f "elasticsearch-repository-plugin" ]; then\
		echo installing elasticsearch repository plugin;\
		docker exec -i ${USE_TTY} deces-elasticsearch sh -c \
			"echo ${STORAGE_ACCESS_KEY} | bin/elasticsearch-keystore add --stdin --force s3.client.default.access_key";\
		docker exec -i ${USE_TTY} deces-elasticsearch sh -c \
			"echo ${STORAGE_SECRET_KEY} | bin/elasticsearch-keystore add --stdin --force s3.client.default.secret_key";\
		docker restart deces-elasticsearch;\
		timeout=${ES_TIMEOUT} ; ret=1 ; until [ "$$timeout" -le 0 -o "$$ret" -eq "0"  ] ; do (docker exec -i ${USE_TTY} deces-elasticsearch curl -s --fail -XGET localhost:9200/ > /dev/null) ; ret=$$? ; if [ "$$ret" -ne "0" ] ; then echo -en "\rwaiting for elasticsearch to start $$timeout" ; fi ; ((timeout--)); sleep 1 ; done ;\
		if [ "$$ret" -eq "0" ]; then\
			timeout=${ES_TIMEOUT} ; ret=1 ; until [ "$$timeout" -le 0 -o "$$ret" -eq "0"  ] ; do (docker exec -i ${USE_TTY} deces-elasticsearch curl -s --fail -XGET "localhost:9200/_cluster/health?wait_for_status=yellow&timeout=1s" | grep -q '"timed_out":false') ; ret=$$? ; if [ "$$ret" -ne "0" ] ; then echo -en "\rwaiting for elasticsearch cluster health $$timeout" ; fi ; ((timeout--)); sleep 1 ; done ;\
		fi;\
		echo; if [ "$$ret" -eq "0" ]; then touch elasticsearch-repository-plugin elasticsearch-repository-creds; fi ; exit $$ret;\
	fi;

elasticsearch-repository-config: elasticsearch-repository-creds
	@echo ensuring elasticsearch repository ${APP_GROUP} in s3 bucket ${REPOSITORY_BUCKET}; \
	timeout=${ES_TIMEOUT} ; ret=1 ; \
	until [ "$$timeout" -le 0 -o "$$ret" -eq "0"  ] ; do \
		docker exec -i ${USE_TTY} deces-elasticsearch \
			curl -s -XPUT "localhost:9200/_snapshot/${APP_GROUP}" -H 'Content-Type: application/json' \
			-d '{"type": "s3","settings": {"readonly": ${ES_REPOSITORY_READONLY},"bucket": "${REPOSITORY_BUCKET}","client": "default","region": "${SCW_REGION}","endpoint": "${SCW_ENDPOINT}","path_style_access": true,"protocol": "https"}}' \
			| grep -q '"acknowledged":true'; \
		ret=$$? ; \
		if [ "$$ret" -ne "0" ] ; then echo -en "\rwaiting for elasticsearch repository config $$timeout" ; fi ; \
		((timeout--)); sleep 1 ; \
	done ; echo; if [ "$$ret" -eq "0" ]; then touch elasticsearch-repository-config; fi ; exit $$ret

elasticsearch-freeze: elasticsearch-local
	@docker exec -i ${USE_TTY} deces-elasticsearch \
		curl -s -XPUT "localhost:9200/${ES_INDEX}/_settings" -H 'Content-Type: application/json' \
			-d '{"index":{"blocks.write": true}}' | grep -q '"acknowledged":true' \
	&& echo "index ${ES_INDEX} frozen" \
	|| (echo "index ${ES_INDEX} freeze failed" && exit 1)

elasticsearch-repository-backup: elasticsearch-repository-config elasticsearch-freeze
	@if [ -z "${ES_BACKUP_NAME}" ]; then\
		echo "ES_BACKUP_NAME is required";\
		exit 1;\
	fi
	@set -euo pipefail; \
	check_snapshot() { \
		docker exec -i ${USE_TTY} deces-elasticsearch curl -s -w '\n%{http_code}' -XGET "localhost:9200/_snapshot/${APP_GROUP}/${ES_BACKUP_NAME}"; \
	}; \
	RESP=$$(check_snapshot); \
	STATUS=$$(printf '%s\n' "$$RESP" | tail -n 1 | tr -d '\r'); \
	BODY=$$(printf '%s\n' "$$RESP" | sed '$$d' | tr -d '\r'); \
	NEED_WAIT=false; \
	if [ "$$STATUS" = "200" ]; then\
		STATE=$$(printf '%s\n' "$$BODY" | jq -r '.snapshots[0].state // empty'); \
		if [ "$$STATE" = "SUCCESS" ]; then\
			echo "snapshot ${ES_BACKUP_NAME} already exists with state SUCCESS in elasticsearch repository; preserving existing snapshot"; \
			exit 0; \
		elif [ "$$STATE" = "IN_PROGRESS" ]; then\
			echo "snapshot ${ES_BACKUP_NAME} already in progress in elasticsearch repository; waiting for completion"; \
			NEED_WAIT=true; \
		else\
			echo "snapshot ${ES_BACKUP_NAME} already exists with state $${STATE:-unknown}; refusing to overwrite or delete"; \
			exit 1; \
		fi; \
	elif [ "$$STATUS" = "404" ]; then\
		PUT_RESP=$$(docker exec -i ${USE_TTY} deces-elasticsearch \
			curl -s -w '\n%{http_code}' -XPUT "localhost:9200/_snapshot/${APP_GROUP}/${ES_BACKUP_NAME}" -H 'Content-Type: application/json' \
				-d '{"indices": "${ES_INDEX}", "ignore_unavailable": true, "include_global_state": false}'); \
		PUT_STATUS=$$(printf '%s\n' "$$PUT_RESP" | tail -n 1 | tr -d '\r'); \
		PUT_BODY=$$(printf '%s\n' "$$PUT_RESP" | sed '$$d' | tr -d '\r'); \
		if [ "$$PUT_STATUS" = "200" ] && printf '%s\n' "$$PUT_BODY" | jq -e '.accepted == true' > /dev/null 2>&1; then\
			echo -n "creating snapshot ${ES_BACKUP_NAME} in elasticsearch repository"; \
			NEED_WAIT=true; \
		else\
			RECHECK_RESP=$$(check_snapshot); \
			RECHECK_STATUS=$$(printf '%s\n' "$$RECHECK_RESP" | tail -n 1 | tr -d '\r'); \
			RECHECK_BODY=$$(printf '%s\n' "$$RECHECK_RESP" | sed '$$d' | tr -d '\r'); \
			if [ "$$RECHECK_STATUS" = "200" ]; then\
				RECHECK_STATE=$$(printf '%s\n' "$$RECHECK_BODY" | jq -r '.snapshots[0].state // empty'); \
				if [ "$$RECHECK_STATE" = "SUCCESS" ]; then\
					echo "snapshot ${ES_BACKUP_NAME} completed by another producer; preserving existing snapshot"; \
					exit 0; \
				elif [ "$$RECHECK_STATE" = "IN_PROGRESS" ]; then\
					echo -n "snapshot ${ES_BACKUP_NAME} started by another producer; waiting for completion"; \
					NEED_WAIT=true; \
				fi; \
			fi; \
			if [ "$$NEED_WAIT" != "true" ]; then\
				[[ "$$PUT_STATUS" =~ ^[0-9]{3}$$ ]] || PUT_STATUS=unknown; \
				echo "snapshot ${ES_BACKUP_NAME} creation failed (HTTP $$PUT_STATUS)"; \
				jq -r '${es_error_type}' <<< "$$PUT_BODY" >&2 2>/dev/null || true; \
				exit 1; \
			fi; \
		fi; \
	else\
		echo "snapshot ${ES_BACKUP_NAME} check failed with HTTP $$STATUS"; \
		exit 1; \
	fi; \
	if [ "$$NEED_WAIT" = "true" ]; then\
		timeout=${BACKUP_TIMEOUT} ; ret=1 ; dot_count=0 ; \
		until [ "$$timeout" -le 0 ] || [ "$$ret" -eq 0 ] ; do \
			POLL_RESP=$$(check_snapshot); \
			POLL_STATUS=$$(printf '%s\n' "$$POLL_RESP" | tail -n 1 | tr -d '\r'); \
			POLL_BODY=$$(printf '%s\n' "$$POLL_RESP" | sed '$$d' | tr -d '\r'); \
			POLL_STATE=""; \
			if [ "$$POLL_STATUS" = "200" ]; then\
				POLL_STATE=$$(printf '%s\n' "$$POLL_BODY" | jq -r '.snapshots[0].state // empty'); \
			fi; \
			if [ "$$POLL_STATE" = "SUCCESS" ]; then\
				ret=0; \
				break; \
			elif [ "$$POLL_STATE" = "FAILED" ] || [ "$$POLL_STATE" = "PARTIAL" ] || [ "$$POLL_STATE" = "INCOMPATIBLE" ]; then\
				echo; \
				echo "snapshot ${ES_BACKUP_NAME} ended in state $$POLL_STATE"; \
				exit 1; \
			fi; \
			echo -en "." ; \
			dot_count=$$((dot_count + 1)); \
			if [ "$$dot_count" -gt 10 ]; then\
				echo -en "\rwaiting for snapshot ${ES_BACKUP_NAME} to complete $$timeout" ; \
				dot_count=0; \
			fi; \
			timeout=$$((timeout - 2)); sleep 2; \
		done ; echo ; \
		if [ "$$ret" -ne 0 ]; then\
			echo "snapshot ${ES_BACKUP_NAME} creation failed"; \
			exit $$ret; \
		fi; \
		echo "snapshot ${ES_BACKUP_NAME} created in elasticsearch repository"; \
	fi

elasticsearch-repository-delete: elasticsearch-repository-config
	@STATUS=$$(docker exec -i ${USE_TTY} deces-elasticsearch curl -s -o /dev/null -w '%{http_code}' -XDELETE "localhost:9200/_snapshot/${APP_GROUP}/${ES_BACKUP_NAME}");\
	if [ "$$STATUS" = "200" ] || [ "$$STATUS" = "404" ]; then\
		echo "snapshot ${ES_BACKUP_NAME} deleted or absent from elasticsearch repository";\
	else\
		echo "snapshot ${ES_BACKUP_NAME} delete failed with HTTP $$STATUS";\
		exit 1;\
	fi

elasticsearch-repository-list: elasticsearch-repository-config
	@set -o pipefail; \
	docker exec -i ${USE_TTY} deces-elasticsearch \
		curl -fsS -XGET "localhost:9200/_snapshot/${APP_GROUP}/_all" \
	| jq -r '(.snapshots // [])[] | select(.state == "SUCCESS") | .snapshot'

# Treat every free-form response field as sensitive, including nested causes.
es_error_type = .error.type | strings | select(test("^[a-z][a-z0-9_]{0,79}\\z"))
restore_complete = .snapshot | (.indices | arrays | index($$index) != null) and \
	(.shards | (.total | type == "number" and . > 0 and floor == .) and \
	.successful == .total and .failed == 0)

restore_valid = length == 1 and (.[0] | (has("error") | not) and \
	(if has("snapshot") then (${restore_complete}) \
	else $$mode == "elasticsearch-restore-async" and .accepted == true end))

.PHONY: elasticsearch-restore elasticsearch-restore-async clear-restore-marker
elasticsearch-restore: restore_marker = elasticsearch-restore
elasticsearch-restore-async: restore_marker = elasticsearch-repository-restore
clear-restore-marker:
	@rm -f "${restore_marker}"

elasticsearch-restore elasticsearch-restore-async: clear-restore-marker elasticsearch-repository-config
	@set -euo pipefail; \
	if [ -z "$${ES_BACKUP_NAME:-}" ]; then \
		${MAKE} -C ${MONOREPO_ROOT} ${DATAPREP_VERSION_FILE} ${DATA_VERSION_FILE}; \
		ES_BACKUP_NAME=${ES_BACKUP_BASENAME}_$$(cat ${DATAPREP_VERSION_FILE})_$$(cat ${DATA_VERSION_FILE}); \
	fi; \
	url="localhost:9200/_snapshot/${APP_GROUP}/$$ES_BACKUP_NAME/_restore"; \
	if [ "$@" = elasticsearch-restore ]; then url+="?wait_for_completion=true"; fi; \
	echo "restoring snapshot $$ES_BACKUP_NAME from elasticsearch repository"; \
	if ! response=$$(docker exec -i ${USE_TTY} deces-elasticsearch \
		curl -s -w '\n%{http_code}' -XPOST "$$url" -H 'Content-Type: application/json' \
		-d '{"indices": "${ES_INDEX}","ignore_unavailable": false,"include_global_state": false}' 2>/dev/null | tr -d '\r'); then \
		echo "snapshot $$ES_BACKUP_NAME restore transport failed" >&2; exit 1; \
	fi; \
	status=$${response##*$$'\n'}; \
	body=$${response%$$'\n'*}; \
	if [[ ! "$$status" =~ ^2[0-9]{2}$$ ]] || ! jq -es --arg index "${ES_INDEX}" \
		--arg mode "$@" '${restore_valid}' \
		<<< "$$body" >/dev/null 2>&1; then \
		[[ "$$status" =~ ^[0-9]{3}$$ ]] || status=unknown; \
		echo "snapshot $$ES_BACKUP_NAME restore failed (HTTP $$status)" >&2; \
		jq -r '${es_error_type}' <<< "$$body" >&2 2>/dev/null || true; \
		exit 1; \
	fi; \
	touch "${restore_marker}"

elasticsearch-clean: elasticsearch-stop
	@rm -rf elasticsearch-repository-* ${ES_DATA} > /dev/null 2>&1 || true

elasticsearch-start: infra-network vm_max
	@echo docker-compose up matchID elasticsearch with ${ES_NODES} nodes
	@if docker ps --format '{{.Names}}' | grep -qx 'deces-elasticsearch'; then\
		echo "reusing running elasticsearch deces-elasticsearch";\
	else\
		(if [ ! -d ${ES_DATA}/node1 ]; then mkdir -p ${ES_DATA}/node1 ; chmod 2775 ${ES_DATA}/node1/. ; chown $(shell id -u):$(shell id -g) ${ES_DATA}/node1/. ; fi);\
		${DC} -f ${INFRA_PATH}/docker-compose-elasticsearch.yml up -d;\
	fi

elasticsearch-local: elasticsearch-start
	@timeout=${ES_TIMEOUT} ; ret=1 ; until [ "$$timeout" -le 0 -o "$$ret" -eq "0"  ] ; do (docker exec -i ${USE_TTY} deces-elasticsearch curl -s --fail -XGET localhost:9200/ > /dev/null) ; ret=$$? ; if [ "$$ret" -ne "0" ] ; then echo -en "\rwaiting for elasticsearch API to start $$timeout" ; fi ; ((timeout--)); sleep 1 ; done ; echo ; if [ "$$ret" -ne "0" ] ; then ${MAKE} --no-print-directory -C ${INFRA_PATH} elasticsearch-debug-info ; fi ; exit $$ret

elasticsearch-debug-info:
	@echo "elasticsearch status:"
	@docker ps -a --filter "name=^/deces-elasticsearch$$" --format 'table {{.Names}}\t{{.Status}}\t{{.RunningFor}}'
	@if docker inspect deces-elasticsearch > /dev/null 2>&1; then\
		echo "elasticsearch inspect:";\
		docker inspect -f 'status={{.State.Status}} exit={{.State.ExitCode}} restarting={{.State.Restarting}} oomkilled={{.State.OOMKilled}} error={{.State.Error}} restart_count={{.RestartCount}}' deces-elasticsearch;\
		echo "elasticsearch recent logs:";\
		docker logs --tail=200 deces-elasticsearch || true;\
	fi

elasticsearch-check: elasticsearch-start
	@timeout=${ES_TIMEOUT} ; ret=1 ; until [ "$$timeout" -le 0 -o "$$ret" -eq "0"  ] ; do (docker exec -i ${USE_TTY} deces-elasticsearch curl -s --fail -XGET localhost:9200/ > /dev/null) ; ret=$$? ; if [ "$$ret" -ne "0" ] ; then echo -en "\rwaiting for elasticsearch API to start $$timeout" ; fi ; ((timeout--)); sleep 1 ; done ; echo ; exit $$ret

elasticsearch: elasticsearch-check

elasticsearch-index-readiness:
	@timeout=${ES_RESTORE_TIMEOUT} ; ret=1 ; until [ "$$timeout" -le 0 -o "$$ret" -eq "0"  ] ; do (docker exec -i ${USE_TTY} deces-elasticsearch curl -s --fail -XGET localhost:9200/_cat/indices | grep -q green > /dev/null) ; ret=$$? ; if [ "$$ret" -ne "0" ] ; then echo -en "\rwaiting for elasticsearch index to be ready $$timeout" ; fi ; ((timeout--)); sleep 1 ; done ; echo ; exit $$ret

elasticsearch-index-delete: elasticsearch-local
	@STATUS=$$(docker exec -i ${USE_TTY} deces-elasticsearch curl -s -o /dev/null -w '%{http_code}' -XDELETE localhost:9200/${ES_INDEX});\
	if [ "$$STATUS" = "200" ] || [ "$$STATUS" = "404" ]; then\
		echo "index ${ES_INDEX} deleted or absent";\
	else\
		echo "failed to delete index ${ES_INDEX} (HTTP $$STATUS)";\
		exit 1;\
	fi

elasticsearch-index-delete-local:
	@STATUS=$$(docker exec -i ${USE_TTY} deces-elasticsearch curl -s -o /dev/null -w '%{http_code}' -XDELETE localhost:9200/${ES_INDEX});\
	if [ "$$STATUS" = "200" ] || [ "$$STATUS" = "404" ]; then\
		echo "index ${ES_INDEX} deleted or absent";\
	else\
		echo "failed to delete index ${ES_INDEX} (HTTP $$STATUS)";\
		exit 1;\
	fi

elasticsearch-index-export: elasticsearch-local
	@if [ -z "${ES_COUNT_FILE}" ] || [ -z "${ES_SAMPLE_FILE}" ]; then\
		echo "ES_COUNT_FILE and ES_SAMPLE_FILE are required";\
		exit 1;\
	fi
	@python3 ${MONOREPO_ROOT}/scripts/export_es_index_snapshot.py \
		--container ${ES_EXPORT_CONTAINER} \
		--index ${ES_INDEX} \
		--count-file ${ES_COUNT_FILE} \
		--sample-file ${ES_SAMPLE_FILE} \
		--sample-size ${ES_SAMPLE_SIZE} \
		--seed ${ES_SAMPLE_SEED}

# Utility targets
vm_max:
	@sysctl vm.max_map_count | awk '($$NF >= 262144){print "ok"}' | grep -q 'ok' ||  sudo sysctl -w vm.max_map_count=262144

infra-network:
	@docker network create ${DC_NETWORK_OPT} ${DC_NETWORK} 2> /dev/null; true

redis-stop:
	@echo docker-compose down matchID redis
	@if [ -f "${INFRA_PATH}/docker-compose-redis.yml" ]; then ${DC} -f ${INFRA_PATH}/docker-compose-redis.yml down;fi
	@docker rm -f ${APP_BACKEND}-redis > /dev/null 2>&1 || true

redis: infra-network
	@echo docker-compose up matchID redis
	@mkdir -p ${REDIS_DATA}
	@docker rm -f ${APP_BACKEND}-redis > /dev/null 2>&1 || true
	${DC} -f ${INFRA_PATH}/docker-compose-redis.yml up -d
	@timeout=${REDIS_TIMEOUT} ; ret=1 ; until [ "$$timeout" -le 0 -o "$$ret" -eq "0"  ] ; do \
		(docker exec -i ${USE_TTY} ${APP_BACKEND}-redis redis-cli PING 2> /dev/null | grep -q PONG) ; \
		ret=$$? ; \
		if [ "$$ret" -ne "0" ] ; then \
			echo -en "\rwaiting for redis to start $$timeout" ; \
		fi ; \
		((timeout--)); sleep 1 ; \
	done ; echo ; exit $$ret

smtp-stop:
	@echo docker-compose down matchID smtp
	@if [ -f "${INFRA_PATH}/docker-compose-smtp.yml" ]; then ${DC} -f ${INFRA_PATH}/docker-compose-smtp.yml down;fi
	@docker rm -f deces-smtp-fake > /dev/null 2>&1 || true

smtp: infra-network
	@echo docker-compose up matchID smtp
	@docker rm -f deces-smtp-fake > /dev/null 2>&1 || true
	${DC} -f ${INFRA_PATH}/docker-compose-smtp.yml up -d
