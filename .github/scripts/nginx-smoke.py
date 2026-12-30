import gzip
import http.client
import io
import json
import subprocess
import tarfile
import time
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from sys import argv

PAGE = b"<html><body>nginx smoke</body></html>\n"
ORIGIN = "https://client.example"
CSP = "default-src 'self'"
FEATURES = {
    "dataprep": "geolocation none;midi none;notifications none;push none;sync-xhr none;"
    "microphone none;camera none;magnetometer none;gyroscope self;speaker self;"
    "vibrate none;fullscreen self;payment none;",
    "deces-ui": "geolocation 'none';midi 'none';sync-xhr 'none';microphone 'none';"
    "camera 'none';magnetometer 'none';gyroscope 'self';accelerometer 'self';"
    "fullscreen 'self';payment 'none';",
}
COMMON_ENV = {
    "BACKEND_HOST": "nginx-smoke-backend",
    "BACKEND_PORT": "9000",
    "API_USER_SCOPE": "http_x_forwarded_for",
    "API_DOWNLOAD_LIMIT_RATE": "30r/m",
}
DATAPREP_ENV = {
    "APP_NAME": "matchID",
    "API_PATH": "/matchID/api/v0",
    "API_USER_LIMIT_RATE": "1r/s",
    "API_USER_BURST": "20 nodelay",
    "API_GLOBAL_LIMIT_RATE": "20r/s",
    "API_GLOBAL_BURST": "200 nodelay",
}
DECES_ENV = {
    "PORT": "8083",
    "ES_HOST": "nginx-smoke-backend",
    "ES_PORT": "9000",
    "BACKEND_PROXY_PATH": "/deces/api/v1",
    "DATAGOUV_PROXY_PATH": "/datagouv",
    "DATAGOUV_RESOURCES_PROXY": "https://www.data.gouv.fr",
    "DATAGOUV_RESOURCES_REWRITE_PATH": "/fr/datasets/r/",
    "NGINX_CSP": CSP,
    "API_BULK_SUBMIT_LIMIT_RATE": "4r/m",
    "API_BULK_SUBMIT_BURST": "4 nodelay",
    "API_READ_TIMEOUT": "3600",
    "API_SEND_TIMEOUT": "1200",
    "API_MAX_BODY": "100m",
    "GOOGLE_ANALYTICS_ID": "analytics-smoke",
    "GOOGLE_ADSENSE_ID": "adsense-smoke",
}
for route in ("SEARCH", "MISC", "AGG"):
    DECES_ENV.update({
        f"API_{route}_LIMIT_RATE": "1r/s",
        f"API_{route}_USER_BURST": "10 nodelay",
        f"API_{route}_GLOBAL_LIMIT_RATE": "20r/s",
        f"API_{route}_GLOBAL_BURST": "20 nodelay",
    })


class EchoHeaders(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({name.lower(): value for name, value in self.headers.items()}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def docker(*args, capture=False, check=True):
    return subprocess.run(
        ("docker", *args), check=check, text=True, capture_output=capture,
    ).stdout


def build_image(profile, context, archive, top_dir, *build_args):
    archive.parent.mkdir(exist_ok=True)
    page = tarfile.TarInfo(f"{top_dir}/index.html")
    page.size = len(PAGE)
    page.mode = 0o644
    with archive.open("xb") as output:
        try:
            with tarfile.open(fileobj=output, mode="w:gz") as bundle:
                bundle.addfile(page, io.BytesIO(PAGE))
            output.flush()
            docker(
                "build", "--target", "production", "--tag", f"nginx-smoke-{profile}",
                "--build-context", "nginx-launcher=packages/nginx-launcher",
                "--build-arg", "app_ver=nginx-smoke", *build_args, str(context),
            )
        finally:
            archive.unlink()


def request(port, path, headers=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        connection.request("GET", path, headers=headers or {})
        response = connection.getresponse()
        return response.status, response.headers, response.read()
    finally:
        connection.close()


def check_headers(headers, expected):
    for name, value in expected.items():
        actual = headers.get_all(name)
        assert actual == ([value] if value is not None else None), (name, actual, value)


def verify(profile, port, page_path, api_path, security, expected_proto):
    for attempt in range(30):
        try:
            status, headers, body = request(port, page_path, {"Accept-Encoding": "gzip"})
            break
        except (OSError, http.client.HTTPException):
            if attempt == 29:
                raise
            time.sleep(1)
    assert status == 200, (page_path, status, body)
    check_headers(headers, {**security, "Content-Encoding": "gzip"})
    assert gzip.decompress(body) == PAGE, page_path

    status, headers, body = request(port, api_path, {
        "Host": "nginx-smoke.example:1234",
        "Origin": ORIGIN,
        "X-Forwarded-For": "192.0.2.10, 198.51.100.5",
        "X-Forwarded-Host": "original.example",
        "X-Forwarded-Proto": "https",
        "Upgrade": "websocket",
        "Connection": "Upgrade",
    })
    assert status == 200, (api_path, status, body)
    # The API locations' own add_header overrides inheritance from http.
    check_headers(headers, {
        **dict.fromkeys(security),
        "Access-Control-Allow-Origin": ORIGIN,
    })
    upstream = json.loads(body)
    expected_upstream = {
        "host": "nginx-smoke.example:1234",
        "x-forwarded-for": "192.0.2.10, 198.51.100.5",
        "x-forwarded-host": "192.0.2.10, 198.51.100.5",
        "x-forwarded-proto": expected_proto,
        "upgrade": "websocket",
        "connection": "upgrade",
    }
    assert {name: upstream.get(name) for name in expected_upstream} == expected_upstream, upstream
    if profile == "deces-ui":
        status, _, body = request(port, "/liveConfig.json")
        assert status == 200 and json.loads(body) == {
            "googleAnalyticsId": DECES_ENV["GOOGLE_ANALYTICS_ID"],
            "googleAdsenseId": DECES_ENV["GOOGLE_ADSENSE_ID"],
        }, body


def run_image(profile, env, listen_port, page_path, api_path, csp, expected_proto):
    image = f"nginx-smoke-{profile}"
    env_args = [arg for pair in (COMMON_ENV | env).items() for arg in ("--env", "=".join(pair))]
    docker(
        "run", "--detach", "--name", image, "--network", "nginx-smoke",
        "--user", "65532:65532", "--publish", f"127.0.0.1::{listen_port}",
        *env_args, image,
    )
    try:
        binding = docker("port", image, f"{listen_port}/tcp", capture=True).strip()
        security = {
            "X-Frame-Options": "SAMEORIGIN",
            "X-Content-Type-Options": "nosniff",
            "X-XSS-Protection": "1; mode=block",
            "Referrer-Policy": "same-origin",
            "Content-Security-Policy": csp,
            "Feature-Policy": FEATURES[profile],
        }
        verify(profile, int(binding.rsplit(":", 1)[1]), page_path, api_path, security, expected_proto)
    finally:
        docker("logs", image, check=False)
        docker("rm", "-f", image, check=False)


def main():
    assets = Path(".github/tests/fixtures/nginx-smoke/dataprep")
    # Supply the same /assets/dist tree as the production archive stage.
    docker(
        "build", "--target", "production", "--tag", "nginx-smoke-dataprep",
        "--build-context", "nginx-launcher=packages/nginx-launcher",
        "--build-context", f"frontend-assets={assets}",
        "packages/dataprep-frontend/nginx",
    )
    context = Path("packages/deces-ui/nginx")
    build_image(
        "deces-ui", context, context / "deces-ui-nginx-smoke-frontend-dist.tar.gz",
        "public", "--build-arg", "app_name=deces-ui",
    )
    with ExitStack() as cleanup:
        docker("network", "create", "nginx-smoke")
        cleanup.callback(docker, "network", "rm", "nginx-smoke", check=False)
        docker(
            "run", "--detach", "--name", "nginx-smoke-backend", "--network", "nginx-smoke",
            "--mount", f"type=bind,src={Path(__file__).resolve()},dst=/smoke.py,readonly",
            "python:3.12-alpine", "python", "/smoke.py", "backend",
        )
        cleanup.callback(docker, "rm", "-f", "nginx-smoke-backend", check=False)
        docker(
            "exec", "nginx-smoke-backend", "python", "-c",
            "import socket, time\n"
            "for attempt in range(30):\n"
            "    try:\n"
            "        socket.create_connection(('127.0.0.1', 9000), timeout=1).close()\n"
            "        break\n"
            "    except OSError:\n"
            "        if attempt == 29:\n"
            "            raise\n"
            "        time.sleep(1)\n",
        )
        run_image(
            "dataprep", DATAPREP_ENV, 80, "/matchID/index.html", "/matchID/api/v0/version",
            "default-src https: 'self' 'unsafe-inline' 'unsafe-eval';", "https",
        )
        run_image("deces-ui", DECES_ENV, 8083, "/", "/deces/api/v1/version", CSP, "https")


if __name__ == "__main__":
    if argv[1:] == ["backend"]:
        ThreadingHTTPServer(("0.0.0.0", 9000), EchoHeaders).serve_forever()
    else:
        main()
