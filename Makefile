.DEFAULT_GOAL := help

AUTO_TAGGING_HOST       ?= musedam-auto-tagging.test.tezign.com
PORTLESS_PORT           ?= 1359
PORTLESS_STATE_DIR      ?= $(HOME)/.portless-auto-tagging
TRAEFIK_DIR             ?= $(HOME)/Documents/traefik
TRAEFIK_CERTS_DIR       ?= $(TRAEFIK_DIR)/certs
TRAEFIK_UPSTREAM_HOST   ?= host.docker.internal
TRAEFIK_CONTAINER_CERTS ?= /traefik/certs
TRAEFIK_CONTAINER_NAME  ?= traefik
TRAEFIK_API_URL         ?= http://127.0.0.1:8088
RESTART_TRAEFIK         ?= 0
FORCE                   ?= 0

.PHONY: dev dev-direct setup-cert setup-traefik reload-traefik setup-local check-local help

help:
	@echo "Local development (Portless + mkcert + Traefik):"
	@echo "  make setup-local           Generate mkcert cert and register Traefik route for https://$(AUTO_TAGGING_HOST)"
	@echo "  make setup-cert            Generate mkcert cert in $(TRAEFIK_CERTS_DIR) (FORCE=1 to overwrite)"
	@echo "  make setup-traefik         Merge $(AUTO_TAGGING_HOST) route/service/TLS into $(TRAEFIK_DIR)/fileConfig.yml"
	@echo "  make reload-traefik        Restart local Traefik container if file watching did not pick up changes"
	@echo "  make dev                   Start Auto-Tagging via Portless (gateway :$(PORTLESS_PORT) -> https://$(AUTO_TAGGING_HOST))"
	@echo "  make dev-direct            Start Next.js directly on :3001"
	@echo "  make check-local           Verify hosts resolution, Portless gateway, and Traefik HTTPS routing"

dev:
	pnpm dev:portless

dev-direct:
	pnpm dev --port 3001

setup-cert:
	@set -eu; \
	if ! command -v mkcert >/dev/null 2>&1; then \
		echo "error: mkcert is not installed. Run: brew install mkcert" >&2; \
		exit 1; \
	fi; \
	mkdir -p "$(TRAEFIK_CERTS_DIR)"; \
	cert="$(TRAEFIK_CERTS_DIR)/$(AUTO_TAGGING_HOST).pem"; \
	key="$(TRAEFIK_CERTS_DIR)/$(AUTO_TAGGING_HOST)-key.pem"; \
	if [ -f "$$cert" ] && [ -f "$$key" ] && [ "$(FORCE)" != "1" ]; then \
		echo "Certificate already exists: $$cert (set FORCE=1 to regenerate)"; \
		exit 0; \
	fi; \
	mkcert -install; \
	mkcert -cert-file "$$cert" -key-file "$$key" "$(AUTO_TAGGING_HOST)"; \
	echo "Generated certificate: $$cert"

setup-traefik:
	@TRAEFIK_DIR="$(TRAEFIK_DIR)" \
	AUTO_TAGGING_HOST="$(AUTO_TAGGING_HOST)" \
	PORTLESS_PORT="$(PORTLESS_PORT)" \
	TRAEFIK_UPSTREAM_HOST="$(TRAEFIK_UPSTREAM_HOST)" \
	TRAEFIK_CONTAINER_CERTS="$(TRAEFIK_CONTAINER_CERTS)" \
	node scripts/setup-local-traefik.mjs
	@if [ "$(RESTART_TRAEFIK)" = "1" ]; then \
		docker restart "$(TRAEFIK_CONTAINER_NAME)"; \
	elif ! curl --noproxy '*' --silent --fail "$(TRAEFIK_API_URL)/api/http/routers/musedam-auto-tagging-https@file" >/dev/null 2>&1; then \
		echo "Note: Traefik has not loaded musedam-auto-tagging-https@file yet. Run: make reload-traefik"; \
	fi

reload-traefik:
	docker restart "$(TRAEFIK_CONTAINER_NAME)"

setup-local: setup-cert setup-traefik
	@echo ""
	@echo "Local HTTPS proxy setup complete for https://$(AUTO_TAGGING_HOST)"
	@echo ""
	@echo "To route $(AUTO_TAGGING_HOST) to your local dev server, add to /etc/hosts:"
	@echo "  127.0.0.1 $(AUTO_TAGGING_HOST)"
	@echo ""
	@echo "To switch back to the remote test environment, comment out that line in /etc/hosts"
	@echo "and flush DNS cache:"
	@echo "  sudo dscacheutil -flushcache && sudo killall -HUP mDNSResponder"
	@echo ""
	@echo "Next: run 'make dev' and verify with 'make check-local'."

check-local:
	@set -eu; \
	echo "=== 1. System host resolution ==="; \
	dscacheutil -q host -a name "$(AUTO_TAGGING_HOST)" || true; \
	echo ""; \
	echo "=== 2. Portless routes ($(PORTLESS_STATE_DIR)) ==="; \
	PORTLESS_STATE_DIR="$(PORTLESS_STATE_DIR)" portless list || true; \
	echo ""; \
	echo "=== 3. Portless HTTP gateway (127.0.0.1:$(PORTLESS_PORT)) ==="; \
	curl --noproxy '*' --silent --show-error --fail \
		-H "Host: $(AUTO_TAGGING_HOST)" \
		"http://127.0.0.1:$(PORTLESS_PORT)/api/auth/providers"; \
	echo ""; \
	echo ""; \
	echo "=== 4. Traefik router status ==="; \
	curl --noproxy '*' --silent --show-error --fail \
		"$(TRAEFIK_API_URL)/api/http/routers/musedam-auto-tagging-https@file" | head -c 400; \
	echo ""; \
	echo ""; \
	echo "=== 5. Traefik HTTPS (forced to 127.0.0.1:443) ==="; \
	curl --noproxy '*' --silent --show-error --fail \
		--resolve "$(AUTO_TAGGING_HOST):443:127.0.0.1" \
		"https://$(AUTO_TAGGING_HOST)/api/auth/providers"; \
	echo ""
