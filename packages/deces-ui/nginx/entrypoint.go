package main

import (
	_ "embed"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"syscall"
)

//go:embed nginx-run.template
var nginxTemplate string

//go:embed default-run.template
var serverTemplate string

var placeholder = regexp.MustCompile(`<[A-Z][A-Z0-9_]*>`)

func writeConfig(path, template string) error {
	var missing string
	config := placeholder.ReplaceAllStringFunc(template, func(token string) string {
		name := token[1 : len(token)-1]
		value, ok := os.LookupEnv(name)
		if !ok && missing == "" {
			missing = name
		}
		return value
	})
	if missing != "" {
		return fmt.Errorf("missing nginx environment variable %s", missing)
	}
	return os.WriteFile(path, []byte(config), 0600)
}

func main() {
	const dir = "/tmp/deces-ui-nginx"
	if err := os.MkdirAll(dir, 0700); err != nil {
		log.Fatal(err)
	}
	configPath := filepath.Join(dir, "nginx.conf")
	if err := writeConfig(configPath, nginxTemplate); err != nil {
		log.Fatal(err)
	}
	if err := writeConfig(filepath.Join(dir, "default.conf"), serverTemplate); err != nil {
		log.Fatal(err)
	}

	const nginx = "/usr/sbin/nginx"
	args := append([]string{nginx, "-e", "stderr", "-c", configPath}, os.Args[1:]...)
	if err := syscall.Exec(nginx, args, os.Environ()); err != nil {
		log.Fatal(err)
	}
}
