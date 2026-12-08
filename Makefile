# JUnit only when the factory asks for it: `factory slot run` sets FACTORY_JUNIT_DIR for the command it runs.
# Read by bun-test, which runs inside the slot that sets it (make expands variables before the slot starts).
JUNIT = $(if $(FACTORY_JUNIT_DIR),--reporter=junit --reporter-outfile=$(FACTORY_JUNIT_DIR)/test.xml)

# Both suites run their files in four workers: the wall time, which is what a test slot is held for, drops by a third
# (server) and by half (mail-core). Coverage floors and the JUnit file are the same as in a serial run.
PARALLEL = --parallel=4

# The test step runs in a factory test slot where there is one; in CI and a bare local run it runs directly.
slot = $(if $(FACTORY_STEP_CORES),,$(if $(shell command -v factory 2>/dev/null),factory slot run --name "email-gateway $(1)" --,))

.PHONY: dev
dev: ## Run the dev server (secrets-run + bun --watch — see .env.tpl)
	@bun run dev

.PHONY: check
check: ## frozen install + basalt-config pin compare + basalt-server doctor + oxfmt --check + oxlint --type-aware --deny-warnings (+ basalt-ui lint) + typecheck (server + client) + dead-exports (fallow: unused exports) + test + core-check (apps/mail-core)
	@bun install --frozen-lockfile && bun run pins && bunx --no-install basalt-server doctor . && bun run format:check && bun run lint && bun run dead-exports && bun run typecheck && $(MAKE) --no-print-directory test && $(MAKE) --no-print-directory core-check

.PHONY: test
test: ## bun test in the factory test slot where there is one (JUnit into $FACTORY_JUNIT_DIR when the factory sets it)
	@$(call slot,test) $(MAKE) --no-print-directory bun-test

.PHONY: bun-test
bun-test:
	@bun test --path-ignore-patterns='apps/**' $(PARALLEL) $(JUNIT)

.PHONY: build
build: ## Build the client SPA into client/dist
	@bun run build

.PHONY: deploy
deploy: ## Mini: release origin/master via scripts/mail-core-deploy.sh. The VPS is deployed by CI on push, not here
	@./scripts/mail-core-deploy.sh
	@echo "VPS: deployed by CI on push (RollHook); make verify-vps confirms it"

.PHONY: verify
verify: verify-vps verify-writes ## Probe VPS and mini health, then exercise live mail-core writes and clean up

.PHONY: verify-vps
verify-vps: ## Probe production /health; exit 0 = status ok on the build the container runs (HEALTH_URL=… probes the public URL, status only)
	@if [ -n "$(HEALTH_URL)" ]; then \
	  curl -fsS "$(HEALTH_URL)" | grep -q '"status":"ok"' \
	    && echo "email-gateway: healthy ($(HEALTH_URL))" \
	    || { echo "email-gateway: UNHEALTHY ($(HEALTH_URL))"; exit 1; }; \
	else \
	  body=$$(ssh vps 'docker exec $$(docker ps -q --filter "label=com.docker.compose.service=email-gateway" | head -n1) curl -fsS http://localhost:3010/health') \
	    && sha=$$($(MAKE) --no-print-directory version-vps) \
	    && echo "$$body" | grep -q '"status":"ok"' \
	    && echo "$$body" | grep -q "\"version\":\"$$sha\"" \
	    && echo "email-gateway: healthy on $$sha (container /health)" \
	    || { echo "email-gateway: UNHEALTHY — container /health is not status ok on the image sha (got: $$body)"; exit 1; }; \
	fi

.PHONY: verify-mini
verify-mini: ## Probe the mini: mail core loaded, healthy on its recorded sha, /accounts needs a token, CLI linked (read-only)
	@./scripts/mail-core-deploy.sh verify

.PHONY: verify-writes
verify-writes: verify-mini ## Check live drafts and labels on Proton and Gmail, and events on Google Calendar (mini only)
	@secrets-run run --env-file="$$HOME/.mail-core/env.tpl" -- bun scripts/mail-core-verify-writes.js "$$(./scripts/mail-core-deploy.sh version)"

.PHONY: version
version: version-mini ## Print the deployed commit sha the mini runs (the recorded release). Read-only.

.PHONY: version-mini
version-mini: ## Print the mini's recorded release sha (scripts/mail-core-deploy.sh version). Read-only.
	@./scripts/mail-core-deploy.sh version

.PHONY: version-vps
version-vps: ## Print the VPS deployed commit sha (the running container's image tag; CI tags each build with the pushed sha). Read-only.
	@ssh vps 'docker inspect --format "{{.Config.Image}}" $$(docker ps -q --filter "label=com.docker.compose.service=email-gateway" | head -n1)' | sed 's/.*://'

.PHONY: logs
logs: ## Bounded tail of the production container logs (last 200 lines, then exits)
	@ssh vps 'docker logs --tail 200 $$(docker ps -q --filter "label=com.docker.compose.service=email-gateway" | head -n1)'

.PHONY: logs-mini
logs-mini: ## Bounded tail of the mini's mail-core logs (last 50 lines of each, then exits)
	@tail -n 50 "$$HOME/Library/Logs/mail-core.out.log" "$$HOME/Library/Logs/mail-core.err.log"

.PHONY: core-check
core-check: ## apps/mail-core: no import leaves the app, oxlint (type-aware), tsc, basalt-server doctor, bun test
	@cd apps/mail-core && ./scripts/no-parent-src.sh && ../../node_modules/.bin/oxlint --type-aware --deny-warnings && ../../node_modules/.bin/tsc --noEmit -p tsconfig.json && bunx --no-install basalt-server doctor . && $(call slot,test) bun test $(PARALLEL)

.PHONY: help
help: ## Show this help
	@awk 'BEGIN {FS = ":.*?## "; printf "\n  email-gateway\n\n"} /^[a-zA-Z_-]+:.*?## / { printf "  make %-8s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)
	@echo ""
	@echo "  VPS: RollHook (push to master = deploy). Mini (mail core): make deploy runs scripts/mail-core-deploy.sh."
	@echo "  See AGENTS.md §Deploy and §Verify & Monitor."
	@echo ""

.DEFAULT_GOAL := help
