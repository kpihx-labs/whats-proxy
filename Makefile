SHELL := /bin/zsh
export WHATS_PROXY_NO_BROWSER := 1  # suppress xdg-open in tests/CI/pre-commit

PKG_NAME      := whats-proxy
PKG_DIR_NAME  := whats_proxy
PKG_DIR       := src/$(PKG_DIR_NAME)
VERSION       := $(shell grep -m 1 '"version"' package.json | tr -s ' ' | cut -d'"' -f4)

# Tooling
BUN := $(shell command -v bun 2>/dev/null || echo bun)
NODE := $(shell command -v node 2>/dev/null || echo node)

.PHONY: help check typecheck test smoke stress runtime-smoke install install-dev uninstall build publish git-push push git-install-hooks release

help: ## Show help
	@grep -E '^[a-zA-Z_-]+:.*##' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*##"}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'

# ─── Quality ───

check: typecheck test smoke runtime-smoke ## Run all checks (tsc + unit tests + smoke + Node/Baileys runtime smoke)
	@echo "✅ All checks passed (v$(VERSION))"

typecheck: ## TypeScript strict typecheck
	@$(BUN) run typecheck

test: ## Unit tests (bun test)
	@$(BUN) run test

smoke: ## Smoke test — CLI + daemon end-to-end (isolated state dir)
	@$(BUN) run smoke

stress: ## Race stress test — N simultaneous daemon spawns, exactly 1 must survive
	@$(BUN) run scripts/stress.ts

runtime-smoke: ## Verify the packaged CLI runs with the Node.js Baileys-compatible runtime
	@$(NODE) bin/whats-proxy.mjs --version > /dev/null
	@$(NODE) bin/whats-proxy.mjs do --help > /dev/null
	@echo "✅ Node runtime smoke test passed"

# ─── Install / Uninstall (Bun) ───

# Packed tarball + local resolved deps: the @whiskeysockets/baileys git fork
# (ayusc/Baileys) is unavailable for fresh remote resolution, so `bun install -g`
# cannot resolve it from a tarball. Unpacking + copying local node_modules gives
# a stable, offline, non-editable install independent of the repo source tree.
install: ## Install globally as a clean non-editable package (pack tarball + unpack + resolved deps)
	@$(BUN) unlink 2>/dev/null || true
	@$(BUN) remove -g $(PKG_NAME) 2>/dev/null || true
	@$(BUN) pm pack --destination /var/tmp
	@DEST="$(HOME)/.bun/install/global/node_modules/$(PKG_NAME)"; \
	mkdir -p "$$DEST" "$(HOME)/.bun/bin"; \
	tar -xzf "/var/tmp/$(PKG_NAME)-$(VERSION).tgz" -C "$$DEST" --strip-components=1; \
	cp -a node_modules "$$DEST/node_modules"; \
	ln -sf "../install/global/node_modules/$(PKG_NAME)/bin/$(PKG_NAME).mjs" "$(HOME)/.bun/bin/$(PKG_NAME)"; \
	chmod +x "$$DEST/bin/$(PKG_NAME).mjs"
	@echo "✅ $(PKG_NAME) v$(VERSION) installed non-editably to $(HOME)/.bun/bin/$(PKG_NAME)"

install-dev: ## Link globally for local development (editable bun link)
	@$(BUN) link
	@echo "✅ $(PKG_NAME) v$(VERSION) linked globally via Bun (editable)"

uninstall: ## Uninstall the global Bun package (never deletes WhatsApp state)
	@$(BUN) unlink 2>/dev/null || true
	@$(BUN) remove -g $(PKG_NAME) 2>/dev/null || true
	@echo "✅ $(PKG_NAME) uninstalled"

# ─── Build / Publish ───

build: ## Build the npm package tarball
	@$(BUN) pm pack

publish: build ## Publish the npm package (with-env loads interactive secrets)
	@with-env npm publish --access public

# ─── Git ───

git-push: ## Push current branch to gitlab first, then github
	@branch="$$(git branch --show-current)"; git push gitlab "$$branch"; git push github "$$branch"
	@echo "✅ Pushed to gitlab + github"

push: git-push ## Alias for git-push

git-install-hooks: ## Install pre-commit hook
	@echo "#!/bin/sh\nmake check" > .git/hooks/pre-commit
	@chmod +x .git/hooks/pre-commit
	@echo "✅ Pre-commit hook installed"

# ─── Release ───

release: check git-push publish ## Full release: check → push → publish
