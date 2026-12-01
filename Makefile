# JUnit only when the factory asks for it: `factory slot run` sets FACTORY_JUNIT_DIR for the command it runs.
# Read by bun-test, which runs inside the slot that sets it (make expands variables before the slot starts).
JUNIT = $(if $(FACTORY_JUNIT_DIR),--reporter=junit --reporter-outfile=$(FACTORY_JUNIT_DIR)/test.xml)

# The test step runs in a factory test slot where there is one; in CI and a bare local run it runs directly.
slot = $(if $(FACTORY_STEP_CORES),,$(if $(shell command -v factory 2>/dev/null),factory slot run --name "email-gateway $(1)" --,))

.PHONY: dev
dev: ## Run the dev server (secrets-run + bun --watch — see .env.tpl)
	@bun run dev

.PHONY: check
check: ## frozen install + basalt-config pin compare + oxfmt --check + oxlint --type-aware --deny-warnings (+ check-theme) + typecheck (server + client) + test
	@bun install --frozen-lockfile && bun run pins && bun run format:check && bun run lint && bun run typecheck && $(MAKE) --no-print-directory test

.PHONY: test
test: ## bun test in the factory test slot where there is one (JUnit into $FACTORY_JUNIT_DIR when the factory sets it)
	@$(call slot,test) $(MAKE) --no-print-directory bun-test

.PHONY: bun-test
bun-test:
	@bun test $(JUNIT)

.PHONY: build
build: ## Build the client SPA into client/dist
	@bun run build

.PHONY: deploy
deploy: ## Ships the merged default branch — CI deploys on push (RollHook); this confirms that
	@echo "deployed by CI on push"

.PHONY: verify
verify: ## Probe production /health; exit 0 = live and healthy (HEALTH_URL=… probes the public URL)
	@if [ -n "$(HEALTH_URL)" ]; then \
	  curl -fsS "$(HEALTH_URL)" | grep -q '"ok":true' \
	    && echo "email-gateway: healthy ($(HEALTH_URL))" \
	    || { echo "email-gateway: UNHEALTHY ($(HEALTH_URL))"; exit 1; }; \
	else \
	  ssh vps 'docker exec $$(docker ps -q --filter "label=com.docker.compose.service=email-gateway" | head -n1) curl -fsS http://localhost:3010/health' | grep -q '"ok":true' \
	    && echo "email-gateway: healthy (container /health)" \
	    || { echo "email-gateway: UNHEALTHY — ssh vps + container /health probe failed"; exit 1; }; \
	fi

.PHONY: version
version: ## Print the deployed commit sha (the running container's image tag; CI tags each build with the pushed sha). Read-only.
	@ssh vps 'docker inspect --format "{{.Config.Image}}" $$(docker ps -q --filter "label=com.docker.compose.service=email-gateway" | head -n1)' | sed 's/.*://'

.PHONY: logs
logs: ## Bounded tail of the production container logs (last 200 lines, then exits)
	@ssh vps 'docker logs --tail 200 $$(docker ps -q --filter "label=com.docker.compose.service=email-gateway" | head -n1)'

.PHONY: help
help: ## Show this help
	@awk 'BEGIN {FS = ":.*?## "; printf "\n  email-gateway\n\n"} /^[a-zA-Z_-]+:.*?## / { printf "  make %-8s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)
	@echo ""
	@echo "  Production runs on the VPS via RollHook (push to master = deploy)."
	@echo "  See AGENTS.md §Deploy and §Verify & Monitor."
	@echo ""

.DEFAULT_GOAL := help
