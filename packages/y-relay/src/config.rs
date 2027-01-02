use std::env;
use std::fmt;
use std::net::SocketAddr;
use std::time::Duration;

use http::header::HeaderName;
use http::Uri;

/// Configuration complète du relais Y (exclusivement par variables d'environnement,
/// aucun secret en dur ; valeurs par défaut alignées sur conception-v6-1.md § 4.1, § 4.2 et § 8.2).
#[derive(Clone)]
pub struct Config {
    pub listen_addr: SocketAddr,
    pub admin_listen_addr: Option<SocketAddr>,
    pub upstream_a_url: Uri,
    pub upstream_b_url: Option<Uri>,
    /// Pourcentage de copie initial (0..=100). Par défaut : 0 (fail-closed § 3 / § 8.2).
    pub copy_percent: u8,
    /// Nom d'en-tête interne Y -> B (systématiquement retiré en entrée publique § 4.1 / § 4.3).
    pub copy_auth_header: HeaderName,
    /// Jeton interne optionnel injecté vers B (lu depuis l'environnement, jamais journalisé).
    pub copy_auth_token: Option<String>,
    /// Jeton d'administration exigé sur le port admin (:9090).
    /// Obligatoire dès que `admin_listen_addr` est défini (fail-closed § 8.2, constat 15) :
    /// un port admin sans jeton est une configuration invalide, jamais un accès libre.
    pub admin_token: Option<String>,
    /// Nombre max de copies simultanées en vol par réplique Y (v6.1 § 4.2 : 4 par réplique × 2 = 8).
    pub copy_max_inflight: usize,
    /// Capacité du canal interne borné sans attente (`try_send`, v6.1 § 4.2 : 4).
    pub copy_queue_capacity: usize,
    /// Nombre max de tampons de capture actifs pendant le transit A (v6.1 § 4.2 : 32).
    pub capture_max_buffers: usize,
    /// Plafond de capture requête (cible + corps combinés, v6.1 § 3 : 64 Kio).
    pub capture_max_req_bytes: usize,
    /// Plafond de capture réponse A (v6.1 § 3 : 512 Kio).
    pub capture_max_resp_bytes: usize,
    /// Timeout connexion vers A (ms).
    pub a_connect_timeout: Duration,
    /// Timeout lecture amont A : délai max d'obtention des en-têtes A + délai d'inactivité
    /// entre deux frames du corps streamé depuis A (v6.1 § 4.1 : 3 600 s).
    pub a_read_timeout: Duration,
    /// Timeout écriture amont A : délai d'inactivité sur les écritures TCP vers A et sur la
    /// lecture du corps requête streamé vers A (v6.1 § 4.1 : 1 200 s).
    pub a_write_timeout: Duration,
    /// Budget monotone total d'une copie B (v6.1 § 4.2 : 750 ms).
    pub b_total_timeout: Duration,
    /// Timeout connexion vers B (v6.1 § 4.2 : 25 ms).
    pub b_connect_timeout: Duration,
    /// Nombre d'échecs consécutifs de panne ouvrant le coupe-circuit B (v6.1 § 4.2 : 5).
    pub cb_failure_threshold: u32,
    /// Durée d'ouverture du coupe-circuit de panne B avant sonde half-open (v6.1 § 4.2 : 30 s).
    pub cb_open_duration: Duration,
}

impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("listen_addr", &self.listen_addr)
            .field("admin_listen_addr", &self.admin_listen_addr)
            .field("upstream_a_url", &self.upstream_a_url)
            .field("upstream_b_url", &self.upstream_b_url)
            .field("copy_percent", &self.copy_percent)
            .field("copy_auth_header", &self.copy_auth_header)
            .field(
                "copy_auth_token",
                &self.copy_auth_token.as_ref().map(|_| "<redacted>"),
            )
            .field(
                "admin_token",
                &self.admin_token.as_ref().map(|_| "<redacted>"),
            )
            .field("copy_max_inflight", &self.copy_max_inflight)
            .field("copy_queue_capacity", &self.copy_queue_capacity)
            .field("capture_max_buffers", &self.capture_max_buffers)
            .field("capture_max_req_bytes", &self.capture_max_req_bytes)
            .field("capture_max_resp_bytes", &self.capture_max_resp_bytes)
            .field("a_connect_timeout", &self.a_connect_timeout)
            .field("a_read_timeout", &self.a_read_timeout)
            .field("a_write_timeout", &self.a_write_timeout)
            .field("b_total_timeout", &self.b_total_timeout)
            .field("b_connect_timeout", &self.b_connect_timeout)
            .field("cb_failure_threshold", &self.cb_failure_threshold)
            .field("cb_open_duration", &self.cb_open_duration)
            .finish()
    }
}

#[derive(Debug)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

impl Config {
    /// Construit une configuration minimale valide (utilisée en tests et comme base par défaut).
    pub fn with_upstreams(
        listen_addr: SocketAddr,
        upstream_a_url: Uri,
        upstream_b_url: Option<Uri>,
    ) -> Result<Self, ConfigError> {
        let cfg = Self {
            listen_addr,
            admin_listen_addr: None,
            upstream_a_url,
            upstream_b_url,
            copy_percent: 0,
            copy_auth_header: HeaderName::from_static("x-matchid-copy-auth"),
            copy_auth_token: None,
            admin_token: None,
            copy_max_inflight: 4,
            copy_queue_capacity: 4,
            capture_max_buffers: 32,
            capture_max_req_bytes: 64 * 1024,
            capture_max_resp_bytes: 512 * 1024,
            a_connect_timeout: Duration::from_millis(5_000),
            a_read_timeout: Duration::from_secs(3_600),
            a_write_timeout: Duration::from_secs(1_200),
            b_total_timeout: Duration::from_millis(750),
            b_connect_timeout: Duration::from_millis(25),
            cb_failure_threshold: 5,
            cb_open_duration: Duration::from_secs(30),
        };
        cfg.validate()?;
        Ok(cfg)
    }

    /// Charge la configuration depuis les variables d'environnement.
    pub fn from_env() -> Result<Self, ConfigError> {
        let listen_addr = parse_env_or("Y_LISTEN_ADDR", "127.0.0.1:8080")?
            .parse::<SocketAddr>()
            .map_err(|e| ConfigError(format!("Y_LISTEN_ADDR invalide: {e}")))?;

        let admin_listen_addr = match env_opt("Y_ADMIN_LISTEN_ADDR") {
            Some(v) => Some(
                v.parse::<SocketAddr>()
                    .map_err(|e| ConfigError(format!("Y_ADMIN_LISTEN_ADDR invalide: {e}")))?,
            ),
            None => None,
        };

        let upstream_a_raw = env_opt("Y_UPSTREAM_A_URL").ok_or_else(|| {
            ConfigError("Y_UPSTREAM_A_URL obligatoire (ex. http://127.0.0.1:8081)".into())
        })?;
        let upstream_a_url = parse_http_base_uri("Y_UPSTREAM_A_URL", &upstream_a_raw)?;

        let upstream_b_url = match env_opt("Y_UPSTREAM_B_URL") {
            Some(raw) => Some(parse_http_base_uri("Y_UPSTREAM_B_URL", &raw)?),
            None => None,
        };

        let copy_percent = parse_env_num::<u8>("Y_COPY_PERCENT", 0)?;
        let copy_auth_header_raw = parse_env_or("Y_COPY_AUTH_HEADER", "x-matchid-copy-auth")?;
        let copy_auth_header = HeaderName::from_bytes(copy_auth_header_raw.as_bytes())
            .map_err(|e| ConfigError(format!("Y_COPY_AUTH_HEADER invalide: {e}")))?;

        let copy_auth_token = env_opt("Y_COPY_AUTH_TOKEN");
        let admin_token = env_opt("Y_ADMIN_TOKEN");

        let copy_max_inflight = parse_env_num::<usize>("Y_COPY_MAX_INFLIGHT", 4)?;
        let copy_queue_capacity = parse_env_num::<usize>("Y_COPY_QUEUE_CAPACITY", 4)?;
        let capture_max_buffers = parse_env_num::<usize>("Y_CAPTURE_MAX_BUFFERS", 32)?;
        let capture_max_req_bytes = parse_env_num::<usize>("Y_CAPTURE_MAX_REQ_BYTES", 64 * 1024)?;
        let capture_max_resp_bytes =
            parse_env_num::<usize>("Y_CAPTURE_MAX_RESP_BYTES", 512 * 1024)?;

        let a_connect_timeout =
            Duration::from_millis(parse_env_num::<u64>("Y_A_CONNECT_TIMEOUT_MS", 5_000)?);
        let a_read_timeout =
            Duration::from_secs(parse_env_num::<u64>("Y_A_READ_TIMEOUT_SECS", 3_600)?);
        let a_write_timeout =
            Duration::from_secs(parse_env_num::<u64>("Y_A_WRITE_TIMEOUT_SECS", 1_200)?);

        let b_total_timeout =
            Duration::from_millis(parse_env_num::<u64>("Y_B_TOTAL_TIMEOUT_MS", 750)?);
        let b_connect_timeout_raw =
            Duration::from_millis(parse_env_num::<u64>("Y_B_CONNECT_TIMEOUT_MS", 25)?);
        let b_connect_timeout = b_connect_timeout_raw.min(b_total_timeout);

        let cb_failure_threshold = parse_env_num::<u32>("Y_CB_FAILURE_THRESHOLD", 5)?;
        let cb_open_duration =
            Duration::from_millis(parse_env_num::<u64>("Y_CB_OPEN_DURATION_MS", 30_000)?);

        let cfg = Self {
            listen_addr,
            admin_listen_addr,
            upstream_a_url,
            upstream_b_url,
            copy_percent,
            copy_auth_header,
            copy_auth_token,
            admin_token,
            copy_max_inflight,
            copy_queue_capacity,
            capture_max_buffers,
            capture_max_req_bytes,
            capture_max_resp_bytes,
            a_connect_timeout,
            a_read_timeout,
            a_write_timeout,
            b_total_timeout,
            b_connect_timeout,
            cb_failure_threshold,
            cb_open_duration,
        };
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn validate(&self) -> Result<(), ConfigError> {
        validate_http_base_uri("upstream_a_url", &self.upstream_a_url)?;
        if let Some(ref b) = self.upstream_b_url {
            validate_http_base_uri("upstream_b_url", b)?;
        }
        if self.copy_percent > 100 {
            return Err(ConfigError(
                "Y_COPY_PERCENT doit être compris entre 0 et 100".into(),
            ));
        }
        if self.copy_max_inflight == 0 {
            return Err(ConfigError("Y_COPY_MAX_INFLIGHT doit être >= 1".into()));
        }
        if self.copy_queue_capacity == 0 {
            return Err(ConfigError("Y_COPY_QUEUE_CAPACITY doit être >= 1".into()));
        }
        if self.capture_max_buffers == 0 {
            return Err(ConfigError("Y_CAPTURE_MAX_BUFFERS doit être >= 1".into()));
        }
        if self.capture_max_req_bytes == 0 || self.capture_max_resp_bytes == 0 {
            return Err(ConfigError(
                "Y_CAPTURE_MAX_REQ_BYTES et Y_CAPTURE_MAX_RESP_BYTES doivent être >= 1".into(),
            ));
        }
        if self.a_connect_timeout.is_zero()
            || self.a_read_timeout.is_zero()
            || self.a_write_timeout.is_zero()
        {
            return Err(ConfigError(
                "Y_A_CONNECT_TIMEOUT_MS, Y_A_READ_TIMEOUT_SECS et Y_A_WRITE_TIMEOUT_SECS doivent être >= 1"
                    .into(),
            ));
        }
        if self.b_total_timeout.is_zero() || self.b_connect_timeout.is_zero() {
            return Err(ConfigError(
                "Y_B_TOTAL_TIMEOUT_MS et Y_B_CONNECT_TIMEOUT_MS doivent être >= 1".into(),
            ));
        }
        if self.cb_failure_threshold == 0 {
            return Err(ConfigError(
                "Y_CB_FAILURE_THRESHOLD doit être >= 1".into(),
            ));
        }
        if self.b_connect_timeout > self.b_total_timeout {
            return Err(ConfigError(
                "Y_B_CONNECT_TIMEOUT_MS doit être <= Y_B_TOTAL_TIMEOUT_MS".into(),
            ));
        }
        // Constat 15 (§ 8.2) : le port admin ne doit jamais être ouvert sans jeton.
        // Fail-closed sur toute combinaison invalide (adresse sans jeton, jeton vide).
        if self.admin_listen_addr.is_some() {
            match self.admin_token.as_deref().map(str::trim) {
                Some(t) if !t.is_empty() => {}
                _ => {
                    return Err(ConfigError(
                        "Y_ADMIN_TOKEN obligatoire (non vide) quand Y_ADMIN_LISTEN_ADDR est défini"
                            .into(),
                    ));
                }
            }
        }
        Ok(())
    }
}

fn env_opt(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn parse_env_or(name: &str, default: &str) -> Result<String, ConfigError> {
    Ok(env_opt(name).unwrap_or_else(|| default.to_string()))
}

fn parse_env_num<T>(name: &str, default: T) -> Result<T, ConfigError>
where
    T: std::str::FromStr,
    T::Err: fmt::Display,
{
    match env_opt(name) {
        // La valeur brute n'est jamais réémise dans le message (constat 19) :
        // seul le nom de la variable et l'erreur de parsing partent en stderr.
        Some(raw) => raw
            .parse::<T>()
            .map_err(|e| ConfigError(format!("{name} invalide: {e}"))),
        None => Ok(default),
    }
}

fn parse_http_base_uri(name: &str, raw: &str) -> Result<Uri, ConfigError> {
    let uri = raw
        .parse::<Uri>()
        .map_err(|e| ConfigError(format!("{name} URI invalide: {e}")))?;
    validate_http_base_uri(name, &uri)?;
    Ok(uri)
}

fn validate_http_base_uri(name: &str, uri: &Uri) -> Result<(), ConfigError> {
    match uri.scheme_str() {
        Some("http") => {}
        _ => {
            return Err(ConfigError(format!(
                "{name} doit utiliser le schéma http://"
            )));
        }
    }
    if uri.authority().is_none() {
        return Err(ConfigError(format!(
            "{name} doit contenir un hôte valide (authority)"
        )));
    }
    if let Some(pq) = uri.path_and_query() {
        if pq.query().is_some() || (pq.path() != "/" && !pq.path().is_empty()) {
            return Err(ConfigError(format!(
                "{name} doit être une base sans chemin ni query (ex. http://127.0.0.1:8081)"
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_matches_v61_bounds_and_redacts_secrets() {
        let mut cfg = Config::with_upstreams(
            "127.0.0.1:0".parse().unwrap(),
            "http://127.0.0.1:8081".parse().unwrap(),
            Some("http://127.0.0.1:8082".parse().unwrap()),
        )
        .unwrap();
        cfg.copy_auth_token = Some("super-secret-copy-token".into());
        cfg.admin_token = Some("super-secret-admin-token".into());

        assert_eq!(cfg.copy_percent, 0);
        assert_eq!(cfg.copy_max_inflight, 4);
        assert_eq!(cfg.copy_queue_capacity, 4);
        assert_eq!(cfg.capture_max_buffers, 32);
        assert_eq!(cfg.capture_max_req_bytes, 65_536);
        assert_eq!(cfg.capture_max_resp_bytes, 524_288);
        assert_eq!(cfg.b_total_timeout, Duration::from_millis(750));
        assert_eq!(cfg.b_connect_timeout, Duration::from_millis(25));
        assert_eq!(cfg.a_read_timeout, Duration::from_secs(3_600));
        assert_eq!(cfg.a_write_timeout, Duration::from_secs(1_200));
        assert_eq!(cfg.cb_failure_threshold, 5);
        assert_eq!(cfg.cb_open_duration, Duration::from_secs(30));

        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("super-secret-copy-token"));
        assert!(!dbg.contains("super-secret-admin-token"));
        assert!(dbg.contains("<redacted>"));
    }

    #[test]
    fn rejects_invalid_base_uri_or_bounds() {
        assert!(parse_http_base_uri("Y_UPSTREAM_A_URL", "https://example.com").is_err());
        assert!(parse_http_base_uri("Y_UPSTREAM_A_URL", "http://127.0.0.1:8081/extra").is_err());
        let mut cfg = Config::with_upstreams(
            "127.0.0.1:0".parse().unwrap(),
            "http://127.0.0.1:8081".parse().unwrap(),
            None,
        )
        .unwrap();
        cfg.copy_percent = 101;
        assert!(cfg.validate().is_err());

        cfg.copy_percent = 0;
        cfg.a_read_timeout = Duration::ZERO;
        assert!(cfg.validate().is_err());

        cfg.a_read_timeout = Duration::from_secs(1);
        cfg.a_write_timeout = Duration::ZERO;
        assert!(cfg.validate().is_err());
    }

    #[test]
    fn admin_listen_without_token_is_invalid_fail_closed() {
        // Constat 15 : adresse admin sans jeton = configuration invalide (jamais ouverte).
        let mut cfg = Config::with_upstreams(
            "127.0.0.1:0".parse().unwrap(),
            "http://127.0.0.1:8081".parse().unwrap(),
            None,
        )
        .unwrap();

        cfg.admin_listen_addr = Some("127.0.0.1:9090".parse().unwrap());
        assert!(cfg.validate().is_err(), "admin sans jeton doit être refusé");

        cfg.admin_token = Some(String::new());
        assert!(cfg.validate().is_err(), "jeton admin vide doit être refusé");

        cfg.admin_token = Some("   ".into());
        assert!(cfg.validate().is_err(), "jeton admin blanc doit être refusé");

        cfg.admin_token = Some("jeton-admin".into());
        assert!(cfg.validate().is_ok(), "admin avec jeton doit être accepté");

        // Jeton sans adresse admin : inoffensif (aucun listener), accepté.
        cfg.admin_listen_addr = None;
        assert!(cfg.validate().is_ok());

        // Garde constat 19 : connexion B bornée par le budget total.
        cfg.b_connect_timeout = Duration::from_millis(751);
        assert!(cfg.validate().is_err());
    }
}
