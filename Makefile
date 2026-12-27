.PHONY: all install test cov lint format typecheck web-install web-dev web-build web-preview web-test web-typecheck clean

# Default: full quality gate across Python core and pure-frontend web app.
all: lint typecheck test web-typecheck web-test web-build

# --- Python Core & CLI (src/mvcf) ---
install:
	pip install -e ".[dev]"

test:
	pytest tests/ -v

cov:
	pytest tests/ --cov=src/mvcf --cov-report=term-missing --cov-report=html

lint:
	ruff check src tests

format:
	ruff check src tests --fix
	ruff format src tests

typecheck:
	mypy src/mvcf

# --- Pure-Frontend Static Web App (web/) ---
web-install:
	cd web && npm install

web-dev:
	cd web && npm run dev

web-build:
	cd web && npm run build

web-preview:
	cd web && npm run preview

web-test:
	cd web && npm test

web-typecheck:
	cd web && npm run typecheck

clean:
	rm -rf build dist *.egg-info .pytest_cache .mypy_cache .ruff_cache htmlcov .coverage web/dist web/tsconfig.tsbuildinfo
	find . -type d -name __pycache__ -not -path "./.venv/*" -exec rm -rf {} + 2>/dev/null || true
