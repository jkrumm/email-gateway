# JUnit only when the factory asks for it: `factory slot run` sets FACTORY_JUNIT_DIR for the command it runs.
# Read by bun-test, which runs inside the slot that sets it (make expands variables before the slot starts).
JUNIT = $(if $(FACTORY_JUNIT_DIR),--reporter=junit --reporter-outfile=$(FACTORY_JUNIT_DIR)/test.xml)

# The suite runs its files in four workers: the wall time, which is what a test slot is held for, drops by a third.
# The JUnit file is the same as in a serial run.
PARALLEL = --parallel=4

# The test step runs in a factory test slot where there is one; in CI and a bare local run it runs directly.
slot = $(if $(FACTORY_STEP_CORES),,$(if $(shell command -v factory 2>/dev/null),factory slot run --name "email-gateway $(1)" --,))

# RollHook service name; ROLLHOOK_URL and ROLLHOOK_TOKEN (a read token) say where and who. The public probe URL is overridable.
SERVICE = email-gateway
HEALTH_URL ?= https://email-gateway.jkrumm.com/health

.PHONY: dev
dev: ## Run the dev server (secrets-run + bun --watch — see .env.tpl)
	@bun run dev

.PHONY: check
check: ## frozen install + basalt-config pin compare + basalt-server doctor + bun fmt --check + bun lint --type-aware --deny-warnings (+ basalt-ui lint) + bun check (server + client) + dead-exports (fallow: unused exports) + test
	@bun install --frozen-lockfile && bun run pins && bunx --no-install basalt-server doctor . && bun run format:check && bun run lint && bun run dead-exports && bun run typecheck && $(MAKE) --no-print-directory test

.PHONY: test
test: ## bun test in the factory test slot where there is one (JUnit into $FACTORY_JUNIT_DIR when the factory sets it)
	@$(call slot,test) $(MAKE) --no-print-directory bun-test

.PHONY: bun-test
bun-test:
	@bun test $(PARALLEL) $(JUNIT)

.PHONY: build
build: ## Build the client SPA into client/dist
	@bun run build

.PHONY: deploy
deploy: ## Nothing to run: CI deploys the VPS on push
	@echo "VPS: deployed by CI on push (RollHook); make verify-vps confirms it"

.PHONY: verify
verify: verify-vps ## Probe VPS health

.PHONY: verify-vps
verify-vps: ## Exit 0 = RollHook reports the running sha healthy and the public /health is status ok on that sha (HEALTH_URL overrides the probe URL)
	@sha=$$($(MAKE) --no-print-directory version-vps) || exit 1; \
	  rollhook verify $(SERVICE) --sha "$$sha" --format plain >/dev/null \
	    || { echo "$(SERVICE): UNHEALTHY — rollhook verify failed for $$sha"; exit 1; }; \
	  body=$$(curl -fsS --max-time 10 "$(HEALTH_URL)") \
	    && echo "$$body" | grep -q '"status":"ok"' \
	    && echo "$$body" | grep -q "\"version\":\"$$sha\"" \
	    && echo "$(SERVICE): healthy on $$sha (rollhook verify + $(HEALTH_URL))" \
	    || { echo "$(SERVICE): UNHEALTHY — $(HEALTH_URL) is not status ok on $$sha (got: $$body)"; exit 1; }

.PHONY: version
version: version-vps ## Print the deployed commit sha, as RollHook reports it (ROLLHOOK_URL, ROLLHOOK_TOKEN). Read-only.

.PHONY: version-vps
version-vps: ## Print the deployed commit sha from `rollhook status` (CI tags each build with the pushed sha). Read-only.
	@out=$$(rollhook status $(SERVICE) --format json) || { echo "$(SERVICE): rollhook status failed (ROLLHOOK_URL=$$ROLLHOOK_URL)" >&2; exit 1; }; \
	  sha=$$(echo "$$out" | jq -r 'if type=="array" then .[0] else . end | .version // empty'); \
	  [ -n "$$sha" ] || { echo "$(SERVICE): rollhook reports no running version" >&2; exit 1; }; \
	  echo "$$sha"

.PHONY: logs
logs: ## Bounded tail of the production container logs (last 200 lines, then exits)
	@ssh vps 'docker logs --tail 200 $$(docker ps -q --filter "label=com.docker.compose.service=email-gateway" | head -n1)'

.PHONY: help
help: ## Show this help
	@awk 'BEGIN {FS = ":.*?## "; printf "\n  email-gateway\n\n"} /^[a-zA-Z_-]+:.*?## / { printf "  make %-8s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)
	@echo ""
	@echo "  VPS: RollHook (push to master = deploy)."
	@echo "  See AGENTS.md §Deploy and §Verify & Monitor."
	@echo ""

.DEFAULT_GOAL := help
