.PHONY: help install test test-app test-server check up down dev design

help: ## list targets (default); app/ and server/ have their own Makefiles with more
	@grep -E '^[a-z0-9-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-12s %s\n", $$1, $$2}'

install: ## install the app's npm dependencies
	$(MAKE) -C app install

design: ## the app's real UI in a browser on sample data at http://localhost:5199 (no server needed)
	$(MAKE) -C app design

test: test-app test-server ## both sides' full suites, against the shared protocol/ data

test-app: ## fmt, clippy, lint, types, unit tests, and the e2e suite against the real server
	$(MAKE) -C app test

test-server: ## the server's format, vet, lint, vulnerability scan and tests (needs Docker and golangci-lint)
	$(MAKE) -C server check

check: test-app ## everything CI gates on, both sides
	$(MAKE) -C server check

up: ## the server and PostgreSQL in local Docker on :8080
	$(MAKE) -C server up

down: ## stop the local server stack
	$(MAKE) -C server down

dev: up ## the desktop app against the local server stack
	$(MAKE) -C app dev
