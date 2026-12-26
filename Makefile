# Shortcuts for building, testing and installing. "make" lists them.
#
# Settings can be given on the command line (make deploy HOST=myibmi) or in the file local.mk,
# which is not part of the repository:
#
#   HOST = myibmi
#   LIB  = IDEBUGGER
#   DIR  = i-debugger

-include local.mk

HOST ?=
LIB  ?= IDEBUGGER
DIR  ?= i-debugger
CODE ?= code

VERSION := $(shell node -p "require('./package.json').version")
VSIX    := i-debugger-$(VERSION).vsix

.DEFAULT_GOAL := help
# The test targets write to the same folders
.NOTPARALLEL:
.PHONY: help deps typecheck build test test-memory check logo package install publish deploy try clean need-host

help: ## Show this list
	@awk -F ':.*## ' '/^[a-z-]+:.*## / { printf "  %-12s %s\n", $$1, $$2 }' $(firstword $(MAKEFILE_LIST))

node_modules: package.json package-lock.json
	npm ci
	@touch node_modules

deps: node_modules ## Install the npm packages

typecheck: node_modules ## Check the types
	npm run typecheck

build: node_modules ## Bundle the extension into out/
	npm run compile

test: node_modules ## Run all tests with the simulated IBM i
	npm test

test-memory: node_modules ## The same with address and undefined behaviour checks in the C code
	SANITIZE=1 npm test

check: test-memory test ## Both test runs, before a commit

# The Marketplace doesn't accept SVG. Run this after a change of the logo
logo: ## Create the PNG of the logo from the SVG. Needs rsvg-convert
	rsvg-convert -w 256 -h 256 images/i-debugger-logo.svg -o images/i-debugger-logo.png

package: node_modules ## Build the VSIX
	npm run package:vsix

install: package ## Build the VSIX and install it in VS Code. Reload the window afterwards
	$(CODE) --install-extension $(VSIX) --force

publish: check ## Publish the version of package.json in the VS Code Marketplace. Needs "npx vsce login andreas-prouza"
	npx vsce publish --no-dependencies

need-host:
	@test -n "$(HOST)" || { echo "Set the IBM i: make $(MAKECMDGOALS) HOST=myibmi, or HOST in local.mk"; exit 2; }

deploy: need-host ## Copy the host program to IBM i and build it (HOST, LIB, DIR). End debug sessions first
	ssh $(HOST) 'mkdir -p "$(DIR)"'
	scp -q host/build.sh host/idbg.c host/try.sh "$(HOST):$(DIR)/"
	ssh $(HOST) 'cd "$(DIR)" && sh build.sh $(LIB)'

try: need-host ## Try the host program without VS Code: make try PGM=MYLIB/MYPGM LINE=25
	@test -n "$(PGM)" && test -n "$(LINE)" || { echo "Usage: make try PGM=MYLIB/MYPGM LINE=25"; exit 2; }
	ssh $(HOST) 'cd "$(DIR)" && sh try.sh $(PGM) $(LINE) $(LIB)'

clean: ## Delete everything that was built
	npm run clean
	rm -rf host/test/out i-debugger-*.vsix
