#!/bin/sh
BACKEND_TEST_HOST=${BACKEND_TEST_HOST:-localhost}
BACKEND_PORT=${BACKEND_PORT:-8080}

request() {
    response=$(curl --silent --show-error --connect-timeout 3 --max-time 15 --noproxy '*' "$@") || return
    printf '%s\n' "$response"
}

echo "GET--->"
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&firstName=Harry | grep -q 'name":{"first":\["Harry'; then
    echo "firstName: OK"
else
    echo -e "\e[31mfirstName: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&lastName=Pottier | grep -q 'last":"Pottier"'; then
    echo "lastName: OK"
else
    echo -e "\e[31mlastName: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&birthCountry=France | grep -q 'country":"France"'; then
    echo "birthCountry: OK"
else
    echo -e "\e[31mbirthCountry: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&deathCountry=Argentine | grep -q 'country":"Argentine"'; then
    echo "deathCountry: OK"
else
    echo -e "\e[31mdeathCountry: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&birthDate=23/01/1928 | grep -q '20200128'; then
    echo "birthDate: OK"
else
    echo -e "\e[31mbirthDate: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=22/01/2020 | grep -q '20200122'; then
    echo "deathDate: OK"
else
    echo -e "\e[31mdeathDate: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=22/01/2020-30/01/2020 | grep -q 'persons":\[{'; then
    echo "dateRangeDate: OK"
else
    echo -e "\e[31mdateRangeDate: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&birthCity=Metz | grep -q '"city":"Metz"'; then
    echo "birthCity: OK"
else
    echo -e "\e[31mbirthCity: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&deathCity=Nice | grep -q 'city":"Nice"'; then
    echo "deathCity: OK"
else
    echo -e "\e[31mdeathCity: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&birthDepartment=57 | grep -q 'departmentCode":"57"'; then
    echo "birthDepartment: OK"
else
    echo -e "\e[31mbirthDepartement: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&deathDepartment=75 | grep -q 'departmentCode":"75"'; then
    echo "deathDepartment: OK"
else
    echo -e "\e[31mdeathDepartement: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&firstName=Ana\&fuzzy=false | grep -Eq '"response":\{"total":[1-9][0-9]*' ; then
    echo "fuzzy: OK"
else
    echo -e "\e[31mfuzzy: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?q=Michel+Rojo+02%2F08%2F2020 | grep -q 'Rojo' ; then
    echo "fullText: OK"
else
    echo -e "\e[31mfullText: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'error' ; then
    echo "empty request: OK"
else
    echo -e "\e[31mempty request: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?bob=pop | grep -q 'error' ; then
    echo "wrong field: OK"
else
    echo -e "\e[31mwrong field: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?birthDate=19 | grep -q 'invalid birthDate' ; then
    echo "field content error: OK"
else
    echo -e "\e[31mfield content error: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?birthDate=2020\&q=Georges | grep -q 'simple and complex request' ; then
    echo "simple and complex request error: OK"
else
    echo -e "\e[31msimple and complex request error: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&deathAge=20 | grep -q 'persons":\[{'; then
    echo "DeathAge: OK"
else
    echo -e "\e[31mDeathAge: KO!\e[0m"
    exit 1
fi
if request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&sex=M | grep -q -v 'sex":"F"'; then
    echo "sex: OK"
else
    echo -e "\e[31msex: KO!\e[0m"
    exit 1
fi
if request -g -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?deathDate=2020\&sort=[{\"sex\":\"asc\"}] | grep -q -v 'sex":"M"'; then
    echo "sort: OK"
else
    echo -e "\e[31msort: KO!\e[0m"
    exit 1
fi
scrollId=$(request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?firstName=Jean\&scroll=1m | grep -Eo 'scrollId":"(.+)"' |  sed -En "s/scrollId\":\"(.*)\"/\1/p")
echo First scrollId is $scrollId
if [ ! -z "$scrollId" ]; then \
    #while [ -n "$scrollId" ]; do
    #    scrollId=$(request -XGET http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search?scrollId=$scrollId\&scroll=1m | grep -Po 'scrollId":"\K.*?(?=")')
    #    echo Token $scrollId
    #done
    echo "scroll: OK"
else
    echo -e "\e[31mscroll: KO!\e[0m"
fi
echo "POST--->"
if request -X POST -H "Content-Type: application/json" -d '{"deathDate": 2020,"firstName": "Harry"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'name":{"first":\["Harry'; then
    echo "firstName: OK"
else
    echo -e "\e[31mfirstName: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2020","lastName": "Pottier"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'last":"Pottier"'; then
    echo "lastName: OK"
else
    echo -e "\e[31mlastName: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2020","birthCountry": "France"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'country":"France"'; then
    echo "birthCountry: OK"
else
    echo -e "\e[31mbirthCountry: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2019", "birthGeoPoint":{"latitude":49.6,"longitude":2.98,"distance":"10km"}}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q '"city":"Dijon"'; then
    echo "birthGeoPoint: OK"
else
    echo -e "\e[31mbirthGeoPoint: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2020","deathCountry": "Argentine"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'country":"Argentine"'; then
    echo "deathCountry: OK"
else
    echo -e "\e[31mdeathCountry: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2020","deathGeoPoint":{"latitude":48.5,"longitude":3.4,"distance":"10km"}}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'code":"10268"'; then
    echo "deathGeoPoint: OK"
else
    echo -e "\e[31mdeathGeoPoint: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2020","birthDate": "23/01/1928"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q '20200128'; then
    echo "birthDate: OK"
else
    echo -e "\e[31mbirthDate: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate": "22/01/2020"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q '20200122'; then
    echo "deathDate: OK"
else
    echo -e "\e[31mdeathDate: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2020","birthCity": "Metz"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q '"city":"Metz"'; then
    echo "birthCity: OK"
else
    echo -e "\e[31mbirthCity: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2020","deathCity": "Nice"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'city":"Nice"'; then
    echo "deathCity: OK"
else
    echo -e "\e[31mdeathCity: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2020","birthDepartment": "57"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'departmentCode":"57"'; then
    echo "birthDepartment: OK"
else
    echo -e "\e[31mbirthDepartement: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2020","deathDepartment": "75"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'departmentCode":"75"'; then
    echo "deathDepartment: OK"
else
    echo -e "\e[31mdeathDepartement: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"20/01/2020-31/01/2020"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'persons":\[{'; then
    echo "deathRangeDate: OK"
else
    echo -e "\e[31mdeathRangeDate: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2020", "deathAge": "20-22"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'persons":\[{'; then
    echo "DeathAge: OK"
else
    echo -e "\e[31mDeathAge: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: text/plain" -d '{"deathDate": "2020", "sex": "M"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q -v 'sex":"F"'; then
    echo "sex: OK"
else
    echo -e "\e[31msex: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2020","firstName": "Ana", "fuzzy": "false"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -Eq '"response":\{"total":[1-9][0-9]*' ; then
    echo "fuzzy: OK"
else
    echo -e "\e[31mfuzzy: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"q": "Michel Rojo 02/08/2020"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'Rojo'; then
    echo "fullText: OK"
else
    echo -e "\e[31mfullText: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate":"2020","lastName": "Rojo", "sort": [{"firstName": "asc"}]}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'Rojo'; then
    echo "sort: OK"
else
    echo -e "\e[31msort: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'error'; then
    echo "empty query: OK"
else
    echo -e "\e[31mempty query: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'error'; then
    echo "empty query: OK"
else
    echo -e "\e[31mempty query: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: text/plain" -d '{"q": "Georges"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -q 'error'; then
    echo "wrong content type: OK"
else
    echo -e "\e[31mwrong content type: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"q: "Georges"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -qi 'bad json'; then
    echo "bad JSON format: OK"
else
    echo -e "\e[31mbad JSON format: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"bob": "pop"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -qi 'unknown field'; then
    echo "unknown field: OK"
else
    echo -e "\e[31munknown field: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate": "19"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -qi 'invalid deathDate'; then
    echo "field content error: OK"
else
    echo -e "\e[31mfield content error: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"deathDate": "2020", "q": "Georges"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -qi 'simple and complex request'; then
    echo "simple and complex request: OK"
else
    echo -e "\e[31msimple and complex request: KO!\e[0m"
    exit 1
fi
if request -X POST -H "Content-Type: application/json" -d '{"firstName": "Inconnu"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -qi 'persons":\[\]'; then
    echo "inconnu: OK"
else
    echo -e "\e[31minconnu: KO!\e[0m"
    exit 1
fi
scrollId=$(request -X POST -H "Content-Type: application/json" -d '{"firstName": "Jean", "scroll": "1m"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -Eo 'scrollId":"(.+)"' |  sed -En "s/scrollId\":\"(.*)\"/\1/p")
if [ ! -z "$scrollId" ]; then \
    #    while [ -n "$scrollId" ]; do
    #        scrollId=$(request -X POST -H "Content-Type: application/json" -d '{"scroll": "1m", "scrollId": "$scrollId"}' http://${BACKEND_TEST_HOST}:${BACKEND_PORT}/deces/api/v1/search | grep -Po 'scrollId":"\K.*?(?=")')
    #        echo Token $scrollId
    #done
    echo "scroll: OK"
else
    echo -e "\e[31mscroll: KO!\e[0m"
fi
