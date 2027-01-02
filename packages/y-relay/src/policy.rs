use std::borrow::Cow;
use std::collections::HashSet;

use http::{HeaderMap, Method, Uri};
use serde_json::Value;

pub const SEARCH_PATH: &str = "/deces/api/v1/search";
pub const AGG_PATH: &str = "/deces/api/v1/agg";
pub const ID_PREFIX: &str = "/deces/api/v1/id/";

/// Les 10 champs d'agrégation autorisés en v6.1 § 3 (hors dates, 1 seule dimension).
pub const ALLOWED_AGG_DIMENSIONS: &[&str] = &[
    "firstName",
    "lastName",
    "sex",
    "deathAge",
    "birthCity",
    "birthDepartment",
    "birthCountry",
    "deathCity",
    "deathDepartment",
    "deathCountry",
];

/// Clés de query autorisées pour `GET /deces/api/v1/search` (hors `scroll`/`scrollId`, § 3.1).
pub const ALLOWED_SEARCH_QUERY_KEYS: &[&str] = &[
    "q",
    "firstName",
    "lastName",
    "legalName",
    "sex",
    "birthDate",
    "birthCity",
    "birthLocationCode",
    "birthPostalCode",
    "birthDepartment",
    "birthCountry",
    "birthGeoPoint",
    "deathDate",
    "deathCity",
    "deathLocationCode",
    "deathPostalCode",
    "deathDepartment",
    "deathCountry",
    "deathGeoPoint",
    "deathAge",
    "lastSeenAliveDate",
    "source",
    "size",
    "page",
    "fuzzy",
    "sort",
];

/// Clés JSON autorisées pour `POST /deces/api/v1/search` (hors `scroll`/`scrollId`, § 3.1).
pub const ALLOWED_POST_SEARCH_KEYS: &[&str] = &[
    "q",
    "firstName",
    "lastName",
    "legalName",
    "sex",
    "birthDate",
    "birthCity",
    "birthLocationCode",
    "birthDepartment",
    "birthCountry",
    "birthGeoPoint",
    "deathDate",
    "deathCity",
    "deathLocationCode",
    "deathDepartment",
    "deathCountry",
    "deathGeoPoint",
    "deathAge",
    "size",
    "page",
    "fuzzy",
    "sort",
    "lastSeenAliveDate",
    "source",
    "headerLang",
];

/// Clés autorisées pour `GET /deces/api/v1/agg` et `POST /deces/api/v1/agg` (§ 3.1).
pub const ALLOWED_AGG_KEYS: &[&str] = &[
    "q",
    "firstName",
    "lastName",
    "legalName",
    "sex",
    "birthDate",
    "birthCity",
    "birthPostalCode",
    "birthDepartment",
    "birthCountry",
    "deathDate",
    "deathCity",
    "deathPostalCode",
    "deathDepartment",
    "deathCountry",
    "deathAge",
    "fuzzy",
    "aggs",
    "aggsSize",
];

/// Classement d'entrée d'une requête sur la surface fermée de Y.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngressRoute {
    /// Endpoint santé minimal local à Y (`GET /healthz` ou `GET /readyz`).
    Health,
    /// Route appartenant à la surface Ingress candidate de Y (§ 4.1) :
    /// toujours acheminée octet-pour-octet en streaming vers A ;
    /// l'éligibilité copie vers B est décidée séparément par la liste fermée § 3.
    Candidate(CopyDecision),
    /// Toute route hors surface fermée v6.1 § 3 / § 4.1 : refus explicite HTTP 403.
    RefusedOutsideClosedList,
}

/// Les 5 combinaisons lecture seule de la liste fermée v6.1 § 3.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CopyRoute {
    GetSearch,
    PostSearch,
    GetAgg,
    PostAgg,
    GetId,
}

impl CopyRoute {
    pub fn label(self) -> &'static str {
        match self {
            CopyRoute::GetSearch => "GET /deces/api/v1/search",
            CopyRoute::PostSearch => "POST /deces/api/v1/search",
            CopyRoute::GetAgg => "GET /deces/api/v1/agg",
            CopyRoute::PostAgg => "POST /deces/api/v1/agg",
            CopyRoute::GetId => "GET /deces/api/v1/id/:id",
        }
    }
}

/// Motif explicite de refus de copie (la requête continue sur A sans aucune copie vers B).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CopyRefusalReason {
    MethodNotEligible,
    MethodOverrideHeader,
    InvalidIdFormat,
    QueryNotAllowed,
    UnexpectedRequestBody,
    UnsupportedAccept,
    UnsupportedContentType,
    CompressedRequestBody,
    DuplicateQueryKey,
    AmbiguousQueryKey,
    UnknownQueryKey,
    ScrollNotAllowed,
    PaginationOutOfBounds,
    UnsupportedAggDimension,
    InvalidAggSize,
    InvalidJsonBody,
    DuplicateJsonKey,
    UnknownJsonKey,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CopyDecision {
    Eligible(CopyRoute),
    Refused(CopyRefusalReason),
}

/// Masquage obligatoire de `/deces/api/v1/id/<UID>` -> `/deces/api/v1/id/:id` (v6.1 § 5 C9).
pub fn mask_path(path: &str) -> Cow<'_, str> {
    if path.starts_with(ID_PREFIX) {
        Cow::Borrowed("/deces/api/v1/id/:id")
    } else {
        Cow::Borrowed(path)
    }
}

/// Vérifie la classification complète en entrée de Y avant transfert vers A.
pub fn classify_request(method: &Method, uri: &Uri, headers: &HeaderMap) -> IngressRoute {
    let raw_path = uri.path();

    // Santé locale de Y uniquement (sans query string).
    if *method == Method::GET && uri.query().is_none() && (raw_path == "/healthz" || raw_path == "/readyz") {
        return IngressRoute::Health;
    }

    // Rejet canonique strict : aucune traversée, échappement de slash/point, double barre, NUL.
    if has_unsafe_path_syntax(raw_path) {
        return IngressRoute::RefusedOutsideClosedList;
    }

    // Vérification de la surface Ingress candidate v6.1 § 4.1 :
    // Exact /deces/api/v1/search, Exact /deces/api/v1/agg, Prefix /deces/api/v1/id/<segment>
    let surface_kind = if raw_path == SEARCH_PATH {
        SurfaceKind::Search
    } else if raw_path == AGG_PATH {
        SurfaceKind::Agg
    } else if let Some(segment) = raw_path.strip_prefix(ID_PREFIX) {
        if segment.is_empty() || segment.contains('/') {
            return IngressRoute::RefusedOutsideClosedList;
        }
        SurfaceKind::Id(segment)
    } else {
        return IngressRoute::RefusedOutsideClosedList;
    };

    // Sur la surface candidate, seules les méthodes valides de ces endpoints passent vers A ;
    // toute autre méthode (PUT, DELETE, PATCH, etc.) reçoit un refus explicite 403.
    let method_allowed_on_surface = matches!(
        *method,
        Method::GET | Method::POST | Method::HEAD | Method::OPTIONS
    );
    if !method_allowed_on_surface {
        return IngressRoute::RefusedOutsideClosedList;
    }

    // Évaluation stricte de l'éligibilité copie selon la liste fermée § 3.
    let copy_decision = evaluate_copy_headers_and_query(method, surface_kind, uri.query(), headers);
    IngressRoute::Candidate(copy_decision)
}

#[derive(Debug, Clone, Copy)]
enum SurfaceKind<'a> {
    Search,
    Agg,
    Id(&'a str),
}

fn has_unsafe_path_syntax(raw_path: &str) -> bool {
    if !raw_path.starts_with('/') {
        return true;
    }
    if raw_path.contains("//")
        || raw_path.contains("..")
        || raw_path.contains('\\')
        || raw_path.contains('\0')
    {
        return true;
    }
    let bytes = raw_path.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return true;
            }
            let hi = bytes[i + 1].to_ascii_lowercase();
            let lo = bytes[i + 2].to_ascii_lowercase();
            // Refuse %2f (/), %2e (.), %5c (\), %00 (NUL)
            if matches!(
                (hi, lo),
                (b'2', b'f') | (b'2', b'e') | (b'5', b'c') | (b'0', b'0')
            ) {
                return true;
            }
        }
    }
    false
}

fn evaluate_copy_headers_and_query(
    method: &Method,
    surface: SurfaceKind<'_>,
    query: Option<&str>,
    headers: &HeaderMap,
) -> CopyDecision {
    // Aucune réécriture de méthode autorisée en copie (§ 3.1).
    for override_hdr in [
        "x-http-method-override",
        "x-method-override",
        "x-http-method",
    ] {
        if headers.contains_key(override_hdr) {
            return CopyDecision::Refused(CopyRefusalReason::MethodOverrideHeader);
        }
    }

    // Liste fermée des 5 combinaisons méthode + chemin (§ 3).
    let route = match (method, surface) {
        (&Method::GET, SurfaceKind::Search) => CopyRoute::GetSearch,
        (&Method::POST, SurfaceKind::Search) => CopyRoute::PostSearch,
        (&Method::GET, SurfaceKind::Agg) => CopyRoute::GetAgg,
        (&Method::POST, SurfaceKind::Agg) => CopyRoute::PostAgg,
        (&Method::GET, SurfaceKind::Id(seg)) => {
            if !is_valid_uid(seg) {
                return CopyDecision::Refused(CopyRefusalReason::InvalidIdFormat);
            }
            CopyRoute::GetId
        }
        // Notamment POST /deces/api/v1/id/{id} (100 Mo PDF), OPTIONS, HEAD :
        // pass-through vers A uniquement, refus explicite de copie vers B.
        _ => return CopyDecision::Refused(CopyRefusalReason::MethodNotEligible),
    };

    // Parsing Accept RFC 9110 (v6.1 § 3.2 + C11 + M2c).
    if !accept_allows_json_copy(headers) {
        return CopyDecision::Refused(CopyRefusalReason::UnsupportedAccept);
    }

    match route {
        CopyRoute::GetId => {
            if query.is_some() {
                return CopyDecision::Refused(CopyRefusalReason::QueryNotAllowed);
            }
            if has_nonzero_body_headers(headers) {
                return CopyDecision::Refused(CopyRefusalReason::UnexpectedRequestBody);
            }
            CopyDecision::Eligible(CopyRoute::GetId)
        }
        CopyRoute::GetSearch => {
            if has_nonzero_body_headers(headers) {
                return CopyDecision::Refused(CopyRefusalReason::UnexpectedRequestBody);
            }
            if let Some(q) = query {
                if let Err(reason) = validate_search_query(q) {
                    return CopyDecision::Refused(reason);
                }
            }
            CopyDecision::Eligible(CopyRoute::GetSearch)
        }
        CopyRoute::GetAgg => {
            if has_nonzero_body_headers(headers) {
                return CopyDecision::Refused(CopyRefusalReason::UnexpectedRequestBody);
            }
            match query {
                Some(q) => match validate_agg_query(q) {
                    Ok(()) => CopyDecision::Eligible(CopyRoute::GetAgg),
                    Err(reason) => CopyDecision::Refused(reason),
                },
                None => CopyDecision::Refused(CopyRefusalReason::UnsupportedAggDimension),
            }
        }
        CopyRoute::PostSearch | CopyRoute::PostAgg => {
            if query.is_some() {
                return CopyDecision::Refused(CopyRefusalReason::QueryNotAllowed);
            }
            if headers.contains_key(http::header::CONTENT_ENCODING) {
                return CopyDecision::Refused(CopyRefusalReason::CompressedRequestBody);
            }
            if !is_json_content_type(headers) {
                return CopyDecision::Refused(CopyRefusalReason::UnsupportedContentType);
            }
            CopyDecision::Eligible(route)
        }
    }
}

/// Validation complémentaire du corps JSON capturé pour `POST /search` et `POST /agg`
/// (exécutée dans l'exécuteur détaché hors du chemin client, sans jamais impacter A).
/// Refuse de façon déterministe tout doublon de clé JSON (y compris après déséchappement
/// Unicode ou collision de casse) ainsi que toute clé inconnue (§ 3.1).
pub fn validate_post_copy_body(route: CopyRoute, body: &[u8]) -> Result<(), CopyRefusalReason> {
    let val = parse_strict_json_value(body)?;
    let obj = val.as_object().ok_or(CopyRefusalReason::InvalidJsonBody)?;

    let allowed_keys = match route {
        CopyRoute::PostSearch => ALLOWED_POST_SEARCH_KEYS,
        CopyRoute::PostAgg => ALLOWED_AGG_KEYS,
        _ => return Ok(()),
    };

    // Aucun scroll / scrollId ni clé inconnue sur aucune route copiée (§ 3.1).
    for key in obj.keys() {
        if is_scroll_key(key) {
            return Err(CopyRefusalReason::ScrollNotAllowed);
        }
        if !allowed_keys.contains(&key.as_str()) {
            return Err(CopyRefusalReason::UnknownJsonKey);
        }
    }

    match route {
        CopyRoute::PostSearch => {
            let size = match obj.get("size") {
                None | Some(Value::Null) => 20u64,
                Some(v) => parse_json_u64(v).ok_or(CopyRefusalReason::PaginationOutOfBounds)?,
            };
            let page = match obj.get("page") {
                None | Some(Value::Null) => 1u64,
                Some(v) => parse_json_u64(v).ok_or(CopyRefusalReason::PaginationOutOfBounds)?,
            };
            validate_pagination(page, size)
        }
        CopyRoute::PostAgg => {
            // Dimension unique parmi les 10 champs autorisés (§ 3.4).
            let aggs = obj
                .get("aggs")
                .ok_or(CopyRefusalReason::UnsupportedAggDimension)?;
            let dim = match aggs {
                Value::String(s) => s.as_str(),
                Value::Array(arr) if arr.len() == 1 => arr[0]
                    .as_str()
                    .ok_or(CopyRefusalReason::UnsupportedAggDimension)?,
                _ => return Err(CopyRefusalReason::UnsupportedAggDimension),
            };
            if !ALLOWED_AGG_DIMENSIONS.contains(&dim) {
                return Err(CopyRefusalReason::UnsupportedAggDimension);
            }
            if let Some(v) = obj.get("aggsSize") {
                if !v.is_null() {
                    let aggs_size =
                        parse_json_u64(v).ok_or(CopyRefusalReason::InvalidAggSize)?;
                    if !(1..=250).contains(&aggs_size) {
                        return Err(CopyRefusalReason::InvalidAggSize);
                    }
                }
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Parsing JSON strict refusant de manière déterministe toute clé dupliquée
/// (exacte, déséchappée `\uXXXX`, ou en collision de casse) à tous les niveaux.
fn parse_strict_json_value(body: &[u8]) -> Result<Value, CopyRefusalReason> {
    use serde::de::DeserializeSeed;

    struct StrictSeed<'a> {
        saw_duplicate: &'a mut bool,
    }

    impl<'de> DeserializeSeed<'de> for StrictSeed<'_> {
        type Value = Value;

        fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            struct StrictVisitor<'a> {
                saw_duplicate: &'a mut bool,
            }

            impl<'de> serde::de::Visitor<'de> for StrictVisitor<'_> {
                type Value = Value;

                fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    f.write_str("a JSON value without duplicate object keys")
                }

                fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
                    Ok(Value::Bool(v))
                }

                fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                    Ok(Value::from(v))
                }

                fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                    Ok(Value::from(v))
                }

                fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E>
                where
                    E: serde::de::Error,
                {
                    serde_json::Number::from_f64(v)
                        .map(Value::Number)
                        .ok_or_else(|| E::custom("non-finite JSON number"))
                }

                fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                    Ok(Value::String(v.to_owned()))
                }

                fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                    Ok(Value::String(v))
                }

                fn visit_none<E>(self) -> Result<Self::Value, E> {
                    Ok(Value::Null)
                }

                fn visit_unit<E>(self) -> Result<Self::Value, E> {
                    Ok(Value::Null)
                }

                fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
                where
                    A: serde::de::SeqAccess<'de>,
                {
                    let mut vec = Vec::new();
                    while let Some(elem) = seq.next_element_seed(StrictSeed {
                        saw_duplicate: self.saw_duplicate,
                    })? {
                        vec.push(elem);
                    }
                    Ok(Value::Array(vec))
                }

                fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
                where
                    A: serde::de::MapAccess<'de>,
                {
                    let mut obj = serde_json::Map::new();
                    let mut seen_lower = HashSet::new();
                    while let Some(key) = map.next_key::<String>()? {
                        let lower = key.to_ascii_lowercase();
                        if obj.contains_key(&key) || !seen_lower.insert(lower) {
                            *self.saw_duplicate = true;
                            return Err(serde::de::Error::custom("duplicate JSON object key"));
                        }
                        let val = map.next_value_seed(StrictSeed {
                            saw_duplicate: self.saw_duplicate,
                        })?;
                        obj.insert(key, val);
                    }
                    Ok(Value::Object(obj))
                }
            }

            deserializer.deserialize_any(StrictVisitor {
                saw_duplicate: self.saw_duplicate,
            })
        }
    }

    let mut saw_duplicate = false;
    let mut de = serde_json::Deserializer::from_slice(body);
    let value = match (StrictSeed {
        saw_duplicate: &mut saw_duplicate,
    })
    .deserialize(&mut de)
    {
        Ok(v) => v,
        Err(_) if saw_duplicate => return Err(CopyRefusalReason::DuplicateJsonKey),
        Err(_) => return Err(CopyRefusalReason::InvalidJsonBody),
    };
    if de.end().is_err() {
        return Err(CopyRefusalReason::InvalidJsonBody);
    }
    Ok(value)
}

/// Vrai si la valeur racine `msg` signale une erreur métier cachée côté A.
/// Forme réelle de `deces-backend` en HTTP 200 (vérifiée en `1227f92b`,
/// `B/models/result.ts:242-254`) : sur échec moteur intercepté, `buildResult`
/// remplace `request` par `{"msg": result.statusText, ...}` (ex.
/// `\"Elasticsearch request failed\"`) avec une `response` vide — aucun champ
/// `error`. Les réponses 200 saines portent `request` et jamais `msg` racine.
fn msg_is_hidden_error(v: &Value) -> bool {
    match v {
        Value::Null | Value::Bool(false) => false,
        Value::String(s) => !s.is_empty(),
        Value::Array(items) => !items.is_empty(),
        _ => true,
    }
}

/// Vérifie qu'une réponse A (déjà livrée au client) est bien JSON et sans erreur métier cachée (§ 5.1).
pub fn is_valid_json_response_for_copy(headers: &HeaderMap, body: &[u8]) -> bool {
    if !is_json_content_type(headers) {
        return false;
    }
    if headers.contains_key(http::header::CONTENT_ENCODING) {
        return false;
    }
    let Ok(val) = serde_json::from_slice::<Value>(body) else {
        return false;
    };
    if let Some(obj) = val.as_object() {
        if let Some(msg) = obj.get("msg") {
            if msg_is_hidden_error(msg) {
                return false;
            }
        }
        if let Some(err) = obj.get("error") {
            if !err.is_null() && *err != Value::Bool(false) {
                return false;
            }
        }
        if let Some(resp) = obj.get("response").and_then(Value::as_object) {
            if let Some(err) = resp.get("error") {
                if !err.is_null() && *err != Value::Bool(false) {
                    return false;
                }
            }
        }
    }
    true
}

fn is_valid_uid(seg: &str) -> bool {
    seg.len() == 12
        && seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn has_nonzero_body_headers(headers: &HeaderMap) -> bool {
    if headers.contains_key(http::header::TRANSFER_ENCODING) {
        return true;
    }
    for v in headers.get_all(http::header::CONTENT_LENGTH) {
        match v.to_str().ok().and_then(|s| s.trim().parse::<u64>().ok()) {
            Some(0) => {}
            _ => return true,
        }
    }
    false
}

fn is_json_content_type(headers: &HeaderMap) -> bool {
    let mut iter = headers.get_all(http::header::CONTENT_TYPE).iter();
    let Some(first) = iter.next() else {
        return false;
    };
    if iter.next().is_some() {
        return false;
    }
    let Ok(raw) = first.to_str() else {
        return false;
    };
    let mut parts = raw.split(';');
    let Some(media_type) = parts.next() else {
        return false;
    };
    if !media_type.trim().eq_ignore_ascii_case("application/json") {
        return false;
    }
    for param in parts {
        let param = param.trim();
        if param.is_empty() {
            continue;
        }
        if let Some((k, v)) = param.split_once('=') {
            if k.trim().eq_ignore_ascii_case("charset") {
                let cs = v.trim().trim_matches('"');
                if !cs.eq_ignore_ascii_case("utf-8") && !cs.eq_ignore_ascii_case("utf8") {
                    return false;
                }
            }
        }
    }
    true
}

/// Parsing RFC 9110 des media-ranges de `Accept` (v6.1 § 3.2 + C11 + M2c).
/// - Absent : accepté.
/// - Tout `text/csv` avec `q > 0` : refusé.
/// - `application/json; q=0` ou media-range non-JSON strictement prioritaire (`other_q > json_q`) : refusé.
/// - Listes navigateurs/`axios` (`application/json, text/plain, */*`) et `*/*` : acceptées.
pub fn accept_allows_json_copy(headers: &HeaderMap) -> bool {
    let values: Vec<&str> = headers
        .get_all(http::header::ACCEPT)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();

    if values.is_empty() {
        return true;
    }

    let mut saw_any = false;
    let mut json_q: Option<f32> = None;
    let mut app_wild_q: Option<f32> = None;
    let mut wild_q: Option<f32> = None;
    let mut max_non_json_q: f32 = 0.0;

    for raw in values {
        for item in raw.split(',') {
            let item = item.trim();
            if item.is_empty() {
                continue;
            }
            saw_any = true;
            let mut parts = item.split(';');
            let Some(media_raw) = parts.next() else {
                return false;
            };
            let media = media_raw.trim().to_ascii_lowercase();
            let Some((ty, sub)) = media.split_once('/') else {
                return false;
            };
            let ty = ty.trim();
            let sub = sub.trim();
            if ty.is_empty() || sub.is_empty() {
                return false;
            }

            let mut q: f32 = 1.0;
            for param in parts {
                let param = param.trim();
                if param.is_empty() {
                    continue;
                }
                if let Some((k, v)) = param.split_once('=') {
                    if k.trim().eq_ignore_ascii_case("q") {
                        let parsed = v.trim().parse::<f32>().ok();
                        match parsed {
                            Some(val) if (0.0..=1.0).contains(&val) && !val.is_nan() => q = val,
                            _ => return false,
                        }
                    }
                }
            }

            if ty == "text" && sub == "csv" && q > 0.0 {
                return false;
            }

            if ty == "application" && sub == "json" {
                json_q = Some(json_q.map_or(q, |cur| cur.max(q)));
            } else if ty == "application" && sub == "*" {
                app_wild_q = Some(app_wild_q.map_or(q, |cur| cur.max(q)));
            } else if ty == "*" && sub == "*" {
                wild_q = Some(wild_q.map_or(q, |cur| cur.max(q)));
            } else if q > max_non_json_q {
                max_non_json_q = q;
            }
        }
    }

    if !saw_any {
        return true;
    }

    // Spécificité RFC 9110 : `application/json` prime sur `application/*` puis `*/*`.
    let effective_json_q = json_q.or(app_wild_q).or(wild_q).unwrap_or(0.0);
    if effective_json_q <= 0.0 {
        return false;
    }
    if max_non_json_q > effective_json_q {
        return false;
    }
    true
}

fn is_scroll_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower == "scroll" || lower == "scrollid" || lower == "scroll_id"
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn strict_percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                if i + 2 >= bytes.len() {
                    return None;
                }
                let hi = hex_val(bytes[i + 1])?;
                let lo = hex_val(bytes[i + 2])?;
                let byte = (hi << 4) | lo;
                if byte == 0 {
                    return None;
                }
                out.push(byte);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            0 => return None,
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn parse_strict_query_pairs<'a>(
    query: &'a str,
    allowed_keys: &[&str],
) -> Result<Vec<(&'a str, &'a str)>, CopyRefusalReason> {
    if query.is_empty() {
        return Err(CopyRefusalReason::AmbiguousQueryKey);
    }

    let mut seen_lower = HashSet::new();
    let mut pairs = Vec::new();

    for pair in query.split('&') {
        if pair.is_empty() {
            return Err(CopyRefusalReason::AmbiguousQueryKey);
        }
        let Some((raw_k, raw_v)) = pair.split_once('=') else {
            if let Some(decoded) = strict_percent_decode(pair) {
                if is_scroll_key(&decoded) {
                    return Err(CopyRefusalReason::ScrollNotAllowed);
                }
            }
            return Err(CopyRefusalReason::AmbiguousQueryKey);
        };

        if raw_k.is_empty() {
            return Err(CopyRefusalReason::AmbiguousQueryKey);
        }

        // Refuse toute clé hors [A-Za-z0-9_] (dont toute clé encodée %XX comme %73croll,
        // %73ize, aggs[], etc.) après décodage strict pour qualifier scroll/doublon (§ 3.1).
        let is_plain_ascii_key = raw_k
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_');
        if !is_plain_ascii_key {
            if let Some(decoded) = strict_percent_decode(raw_k) {
                if is_scroll_key(&decoded) {
                    return Err(CopyRefusalReason::ScrollNotAllowed);
                }
                if seen_lower.contains(&decoded.to_ascii_lowercase()) {
                    return Err(CopyRefusalReason::DuplicateQueryKey);
                }
            }
            return Err(CopyRefusalReason::AmbiguousQueryKey);
        }

        if is_scroll_key(raw_k) {
            return Err(CopyRefusalReason::ScrollNotAllowed);
        }

        let lower = raw_k.to_ascii_lowercase();
        if !seen_lower.insert(lower) {
            return Err(CopyRefusalReason::DuplicateQueryKey);
        }

        if !allowed_keys.contains(&raw_k) {
            return Err(CopyRefusalReason::UnknownQueryKey);
        }

        if strict_percent_decode(raw_v).is_none() {
            return Err(CopyRefusalReason::AmbiguousQueryKey);
        }

        pairs.push((raw_k, raw_v));
    }

    Ok(pairs)
}

fn parse_strict_u64_digits(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u64>().ok()
}

fn validate_search_query(query: &str) -> Result<(), CopyRefusalReason> {
    let pairs = parse_strict_query_pairs(query, ALLOWED_SEARCH_QUERY_KEYS)?;
    let mut page: u64 = 1;
    let mut size: u64 = 20;

    for (k, v) in pairs {
        if k == "size" {
            size = parse_strict_u64_digits(v).ok_or(CopyRefusalReason::PaginationOutOfBounds)?;
        } else if k == "page" {
            page = parse_strict_u64_digits(v).ok_or(CopyRefusalReason::PaginationOutOfBounds)?;
        }
    }

    validate_pagination(page, size)
}

fn validate_agg_query(query: &str) -> Result<(), CopyRefusalReason> {
    let pairs = parse_strict_query_pairs(query, ALLOWED_AGG_KEYS)?;
    let mut aggs_dim: Option<&str> = None;

    for (k, v) in pairs {
        if k == "aggs" {
            aggs_dim = Some(v);
        } else if k == "aggsSize" {
            let sz = parse_strict_u64_digits(v).ok_or(CopyRefusalReason::InvalidAggSize)?;
            if !(1..=250).contains(&sz) {
                return Err(CopyRefusalReason::InvalidAggSize);
            }
        }
    }

    match aggs_dim {
        Some(dim) if ALLOWED_AGG_DIMENSIONS.contains(&dim) => Ok(()),
        _ => Err(CopyRefusalReason::UnsupportedAggDimension),
    }
}

fn validate_pagination(page: u64, size: u64) -> Result<(), CopyRefusalReason> {
    if !(1..=50).contains(&size) || page < 1 {
        return Err(CopyRefusalReason::PaginationOutOfBounds);
    }
    match page.checked_mul(size) {
        Some(total) if total <= 10_000 => Ok(()),
        _ => Err(CopyRefusalReason::PaginationOutOfBounds),
    }
}

fn parse_json_u64(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => parse_strict_u64_digits(s.trim()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::header::HeaderValue;

    #[test]
    fn closed_list_allows_five_routes_and_refuses_others() {
        let h_empty = HeaderMap::new();
        let mut h_json = HeaderMap::new();
        h_json.insert(
            http::header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );

        assert_eq!(
            classify_request(&Method::GET, &"/healthz".parse().unwrap(), &h_empty),
            IngressRoute::Health
        );
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?q=dupont".parse().unwrap(),
                &h_empty
            ),
            IngressRoute::Candidate(CopyDecision::Eligible(CopyRoute::GetSearch))
        );
        assert_eq!(
            classify_request(&Method::POST, &"/deces/api/v1/search".parse().unwrap(), &h_json),
            IngressRoute::Candidate(CopyDecision::Eligible(CopyRoute::PostSearch))
        );
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/agg?aggs=sex&aggsSize=10".parse().unwrap(),
                &h_empty
            ),
            IngressRoute::Candidate(CopyDecision::Eligible(CopyRoute::GetAgg))
        );
        assert_eq!(
            classify_request(&Method::POST, &"/deces/api/v1/agg".parse().unwrap(), &h_json),
            IngressRoute::Candidate(CopyDecision::Eligible(CopyRoute::PostAgg))
        );
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/id/AbCdEf0123_-".parse().unwrap(),
                &h_empty
            ),
            IngressRoute::Candidate(CopyDecision::Eligible(CopyRoute::GetId))
        );

        // POST /id/{id} (100 Mo PDF) : pass-through A, mais refus explicite de copie B
        assert_eq!(
            classify_request(
                &Method::POST,
                &"/deces/api/v1/id/AbCdEf0123_-".parse().unwrap(),
                &h_empty
            ),
            IngressRoute::Candidate(CopyDecision::Refused(CopyRefusalReason::MethodNotEligible))
        );

        // Routes hors liste fermée § 3 -> refus explicite HTTP 403
        for forbidden in [
            "/deces/api/v1/auth",
            "/deces/api/v1/register",
            "/deces/api/v1/search/csv",
            "/deces/api/v1/queue",
            "/deces/api/v1/webhook",
            "/deces/api/v1/compare",
            "/_search",
            "/_msearch",
            "/deces/api/v1/search/",
            "/deces/api/v1/id/../auth",
            "/deces/api/v1/id/abc%2fdef",
            "/deces/api/v1/id/a/b",
        ] {
            assert_eq!(
                classify_request(&Method::GET, &forbidden.parse().unwrap(), &h_empty),
                IngressRoute::RefusedOutsideClosedList,
                "route {forbidden} doit être refusée"
            );
        }
    }

    #[test]
    fn pagination_and_scroll_and_accept_rules() {
        let mut h_csv = HeaderMap::new();
        h_csv.insert(http::header::ACCEPT, HeaderValue::from_static("text/csv"));
        assert!(!accept_allows_json_copy(&h_csv));

        let mut h_axios = HeaderMap::new();
        h_axios.insert(
            http::header::ACCEPT,
            HeaderValue::from_static("application/json, text/plain, */*"),
        );
        assert!(accept_allows_json_copy(&h_axios));

        let mut h_html = HeaderMap::new();
        h_html.insert(
            http::header::ACCEPT,
            HeaderValue::from_static("text/html, application/xml;q=0.9, */*;q=0.8"),
        );
        assert!(!accept_allows_json_copy(&h_html));

        let mut h_q0 = HeaderMap::new();
        h_q0.insert(
            http::header::ACCEPT,
            HeaderValue::from_static("application/json; q=0, */*"),
        );
        assert!(!accept_allows_json_copy(&h_q0));

        let h = HeaderMap::new();
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?page=200&size=50".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Eligible(CopyRoute::GetSearch))
        );
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?page=201&size=50".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Refused(
                CopyRefusalReason::PaginationOutOfBounds
            ))
        );
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?scroll=1m".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Refused(CopyRefusalReason::ScrollNotAllowed))
        );
    }

    #[test]
    fn hidden_msg_error_form_from_buildresult_is_not_copyable() {
        // Forme réelle de deces-backend en HTTP 200 sur échec moteur (1227f92b,
        // B/models/result.ts:242-254) : erreur métier cachée à exclure de la copie.
        let mut h = HeaderMap::new();
        h.insert(
            http::header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        assert!(!is_valid_json_response_for_copy(
            &h,
            br#"{"msg":"Elasticsearch request failed","response":{"total":0,"maxScoreES":0,"size":20,"page":1,"delay":0,"persons":[]}}"#
        ));
        assert!(!is_valid_json_response_for_copy(
            &h,
            br#"{"msg":"error - empty request"}"#
        ));
        // Réponse 200 saine : `request` présent, jamais `msg` racine.
        assert!(is_valid_json_response_for_copy(
            &h,
            br#"{"request":{"q":"dupont"},"response":{"total":0,"persons":[]}}"#
        ));
        // Corps du socle confirmé (mock {"ok":true}) : inchangé, toujours éligible.
        assert!(is_valid_json_response_for_copy(&h, br#"{"ok":true}"#));
        // `msg` vide ou nul : aucun signal d'erreur, comparaison normale possible.
        assert!(is_valid_json_response_for_copy(
            &h,
            br#"{"msg":"","response":{"total":1,"persons":[]}}"#
        ));
        assert!(is_valid_json_response_for_copy(
            &h,
            br#"{"msg":null,"response":{"total":1,"persons":[]}}"#
        ));
        // Formes synthétiques préexistantes : toujours exclues.
        assert!(!is_valid_json_response_for_copy(
            &h,
            br#"{"error":"boom","response":{"total":0,"persons":[]}}"#
        ));
    }

    #[test]
    fn masks_uid_in_id_paths() {
        assert_eq!(mask_path("/deces/api/v1/id/AbCdEf0123_-"), "/deces/api/v1/id/:id");
        assert_eq!(mask_path("/deces/api/v1/search"), "/deces/api/v1/search");
    }

    #[test]
    fn rejects_encoded_ambiguous_unknown_and_duplicate_query_keys() {
        let h = HeaderMap::new();

        // %73croll et %73crollId ne doivent pas contourner l'anti-scroll
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?%73croll=1m".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Refused(CopyRefusalReason::ScrollNotAllowed))
        );
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?%73crollId=abc".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Refused(CopyRefusalReason::ScrollNotAllowed))
        );

        // Doublons (bruts, collision de casse, encodés) refusés
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?size=1&size=50".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Refused(CopyRefusalReason::DuplicateQueryKey))
        );
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?size=1&SIZE=50".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Refused(CopyRefusalReason::DuplicateQueryKey))
        );
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?size=1&%73ize=50".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Refused(CopyRefusalReason::DuplicateQueryKey))
        );

        // Clé encodée seule, syntaxe crochets, clé inconnue, encodage valeur invalide
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?%73ize=20".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Refused(CopyRefusalReason::AmbiguousQueryKey))
        );
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/agg?aggs%5B%5D=sex".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Refused(CopyRefusalReason::AmbiguousQueryKey))
        );
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?q=dupont&unknownParam=1".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Refused(CopyRefusalReason::UnknownQueryKey))
        );
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?q=bad%ZZ".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Refused(CopyRefusalReason::AmbiguousQueryKey))
        );
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?size=+10".parse().unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Refused(
                CopyRefusalReason::PaginationOutOfBounds
            ))
        );

        // Valeur légitime percent-encodée UTF-8 reste éligible
        assert_eq!(
            classify_request(
                &Method::GET,
                &"/deces/api/v1/search?q=Jean%20L%C3%A9on&size=20&page=1"
                    .parse()
                    .unwrap(),
                &h
            ),
            IngressRoute::Candidate(CopyDecision::Eligible(CopyRoute::GetSearch))
        );
    }

    #[test]
    fn rejects_duplicate_and_unknown_json_post_keys_deterministically() {
        assert_eq!(
            validate_post_copy_body(
                CopyRoute::PostSearch,
                br#"{"lastName":"Dupont","size":10,"size":50}"#
            ),
            Err(CopyRefusalReason::DuplicateJsonKey)
        );
        assert_eq!(
            validate_post_copy_body(
                CopyRoute::PostSearch,
                br#"{"lastName":"Dupont","size":10,"SIZE":50}"#
            ),
            Err(CopyRefusalReason::DuplicateJsonKey)
        );
        assert_eq!(
            validate_post_copy_body(
                CopyRoute::PostSearch,
                br#"{"\u0073ize":10,"size":50}"#
            ),
            Err(CopyRefusalReason::DuplicateJsonKey)
        );
        assert_eq!(
            validate_post_copy_body(
                CopyRoute::PostSearch,
                br#"{"birthGeoPoint":{"lat":48.8,"lat":49.0}}"#
            ),
            Err(CopyRefusalReason::DuplicateJsonKey)
        );
        assert_eq!(
            validate_post_copy_body(CopyRoute::PostSearch, br#"{"\u0073croll":"1m"}"#),
            Err(CopyRefusalReason::ScrollNotAllowed)
        );
        assert_eq!(
            validate_post_copy_body(
                CopyRoute::PostSearch,
                br#"{"lastName":"Dupont","unknownField":1}"#
            ),
            Err(CopyRefusalReason::UnknownJsonKey)
        );
        assert_eq!(
            validate_post_copy_body(
                CopyRoute::PostAgg,
                br#"{"aggs":"sex","aggs":"lastName"}"#
            ),
            Err(CopyRefusalReason::DuplicateJsonKey)
        );
        assert_eq!(
            validate_post_copy_body(CopyRoute::PostAgg, br#"{"aggs":"sex","extra":1}"#),
            Err(CopyRefusalReason::UnknownJsonKey)
        );
        assert_eq!(
            validate_post_copy_body(
                CopyRoute::PostSearch,
                br#"{"lastName":"Dupont","size":20,"page":1}"#
            ),
            Ok(())
        );
        assert_eq!(
            validate_post_copy_body(CopyRoute::PostAgg, br#"{"aggs":"sex","aggsSize":10}"#),
            Ok(())
        );
    }
}
