package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"unicode"
)

var (
	placeholder = regexp.MustCompile(`<[A-Z][A-Z0-9_]*>`)
	dnsLabel    = regexp.MustCompile(`^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$`)
	variable    = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*$`)
	rate        = regexp.MustCompile(`^[1-9][0-9]{0,8}r/[sm]$`)
	burst       = regexp.MustCompile(`^[1-9][0-9]{0,8}(?: (?:nodelay|delay=[0-9]{1,9}))?$`)
	duration    = regexp.MustCompile(`^(?:[0-9]+(?:ms|[yMwdhms])?)+$`)
	size        = regexp.MustCompile(`^[0-9]+[kKmMgG]?$`)
	pathLiteral = regexp.MustCompile(`^/[a-zA-Z0-9._~/-]*$`)
)

func validPort(value string) bool {
	port, err := strconv.ParseUint(value, 10, 16)
	return err == nil && port > 0
}

func validHost(value string) bool {
	if strings.HasPrefix(value, "[") && strings.HasSuffix(value, "]") {
		address := net.ParseIP(value[1 : len(value)-1])
		return address != nil && strings.Contains(value, ":")
	}
	host := strings.TrimSuffix(value, ".")
	if len(host) > 253 {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if !dnsLabel.MatchString(label) {
			return false
		}
	}
	return true
}

// Data.gouv rewrites use a local path or an absolute URL when Compose uses an HTTP proxy.
func validResourceURL(value string, allowPath bool) bool {
	parsed, err := url.Parse(value)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") ||
		parsed.User != nil || strings.ContainsAny(value, "?#%") {
		return false
	}
	host := parsed.Hostname()
	if strings.HasPrefix(parsed.Host, "[") {
		host = "[" + host + "]"
	}
	if !validHost(host) || (parsed.Host != host && !validPort(parsed.Port())) {
		return false
	}
	return parsed.Path == "" || (allowPath && pathLiteral.MatchString(parsed.Path))
}

func nginxValue(name, value string) (string, error) {
	var valid bool
	switch name {
	case "PORT", "BACKEND_PORT", "ES_PORT", "FRONTEND_DEV_PORT":
		valid = validPort(value)
	case "BACKEND_HOST", "ES_HOST", "FRONTEND_DEV_HOST":
		valid = validHost(value)
	case "APP_NAME":
		valid = dnsLabel.MatchString(value) || variable.MatchString(value)
	case "API_PATH":
		valid = pathLiteral.MatchString(value)
	case "API_USER_SCOPE":
		valid = variable.MatchString(value)
	case "API_SEARCH_LIMIT_RATE", "API_SEARCH_GLOBAL_LIMIT_RATE", "API_AGG_LIMIT_RATE",
		"API_AGG_GLOBAL_LIMIT_RATE", "API_MISC_LIMIT_RATE", "API_MISC_GLOBAL_LIMIT_RATE",
		"API_DOWNLOAD_LIMIT_RATE", "API_BULK_SUBMIT_LIMIT_RATE", "API_USER_LIMIT_RATE", "API_GLOBAL_LIMIT_RATE":
		valid = rate.MatchString(value)
	case "API_SEARCH_USER_BURST", "API_SEARCH_GLOBAL_BURST", "API_AGG_USER_BURST",
		"API_AGG_GLOBAL_BURST", "API_MISC_USER_BURST", "API_MISC_GLOBAL_BURST", "API_BULK_SUBMIT_BURST", "API_USER_BURST", "API_GLOBAL_BURST":
		valid = burst.MatchString(value)
	case "API_READ_TIMEOUT", "API_SEND_TIMEOUT":
		valid = duration.MatchString(value)
	case "API_MAX_BODY":
		valid = size.MatchString(value)
	case "BACKEND_PROXY_PATH", "DATAGOUV_PROXY_PATH":
		if pathLiteral.MatchString(value) {
			return regexp.QuoteMeta(value), nil
		}
	case "DATAGOUV_RESOURCES_PROXY":
		valid = validResourceURL(value, false)
	case "DATAGOUV_RESOURCES_REWRITE_PATH":
		valid = pathLiteral.MatchString(value) || validResourceURL(value, true)
	case "NGINX_CSP":
		if strings.IndexFunc(value, unicode.IsControl) == -1 && !strings.Contains(value, "$") {
			return strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(value), nil
		}
	}
	if !valid {
		return "", fmt.Errorf("invalid nginx environment variable %s", name)
	}
	return value, nil
}

func writeConfig(path, templatePath string, adapt func(string) string) error {
	template, err := os.ReadFile(templatePath)
	if err != nil {
		return err
	}
	var configErr error
	config := placeholder.ReplaceAllStringFunc(string(template), func(token string) string {
		if configErr != nil {
			return ""
		}
		name := token[1 : len(token)-1]
		value, ok := os.LookupEnv(name)
		if !ok {
			configErr = fmt.Errorf("missing nginx environment variable %s", name)
			return ""
		}
		rendered, err := nginxValue(name, value)
		configErr = err
		return rendered
	})
	if configErr != nil {
		return configErr
	}
	if adapt != nil {
		config = adapt(config)
	}
	return os.WriteFile(path, []byte(config), 0600)
}

// Adapt the dataprep configuration for the unprivileged image while keeping
// the mounted templates and their HTTP directives intact.
func dataprepConfig(config string) string {
	return strings.NewReplacer(
		"user  nginx;\n", "",
		"/var/log/nginx/error.log", "/dev/stderr",
		"/var/log/nginx/access.log", "/dev/stdout",
		"/var/run/nginx.pid", "/tmp/dataprep-nginx/nginx.pid",
		"/etc/nginx/conf.d/*.conf", "default.conf",
		"http {", `http {
    client_body_temp_path /tmp/dataprep-nginx/client_temp;
    proxy_temp_path       /tmp/dataprep-nginx/proxy_temp;
    fastcgi_temp_path     /tmp/dataprep-nginx/fastcgi_temp;
    uwsgi_temp_path       /tmp/dataprep-nginx/uwsgi_temp;
    scgi_temp_path        /tmp/dataprep-nginx/scgi_temp;
`,
	).Replace(config)
}

func writeLiveConfig(dir string) error {
	liveConfig, err := json.Marshal(map[string]string{
		"googleAnalyticsId": os.Getenv("GOOGLE_ANALYTICS_ID"),
		"googleAdsenseId":   os.Getenv("GOOGLE_ADSENSE_ID"),
	})
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "liveConfig.json"), liveConfig, 0600)
}

func main() {
	var dir string
	var adapt func(string) string
	profile := os.Getenv("NGINX_LAUNCHER_PROFILE")
	switch profile {
	case "dataprep":
		dir = "/tmp/dataprep-nginx"
		adapt = dataprepConfig
	case "deces-ui":
		dir = "/tmp/deces-ui-nginx"
	default:
		log.Fatalf("unknown nginx launcher profile %q", profile)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		log.Fatal(err)
	}
	configPath := filepath.Join(dir, "nginx.conf")
	if err := writeConfig(configPath, os.Getenv("NGINX_MAIN_TEMPLATE"), adapt); err != nil {
		log.Fatal(err)
	}
	if err := writeConfig(filepath.Join(dir, "default.conf"), os.Getenv("NGINX_SERVER_TEMPLATE"), nil); err != nil {
		log.Fatal(err)
	}
	if profile == "deces-ui" {
		if err := writeLiveConfig(dir); err != nil {
			log.Fatal(err)
		}
	}

	const nginx = "/usr/sbin/nginx"
	args := append([]string{nginx, "-e", "stderr", "-c", configPath}, os.Args[1:]...)
	check := exec.Command(nginx, append(args[1:], "-t")...)
	check.Stdout, check.Stderr = os.Stdout, os.Stderr
	if err := check.Run(); err != nil {
		log.Fatalf("nginx configuration test failed: %v", err)
	}
	if err := syscall.Exec(nginx, args, os.Environ()); err != nil {
		log.Fatal(err)
	}
}
