#!/usr/bin/env bash
# ==============================================================================
# Gate ANPR Training Workbench Launcher
# ==============================================================================
# Launches:
# 1. PostgreSQL 16.15 on 127.0.0.1:5433 (via Docker Compose)
# 2. FastAPI Backend on http://127.0.0.1:8000 (with /trainer/* router)
# 3. Standalone Training UI (Vite) on http://localhost:5174
# ==============================================================================

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

echo "========================================================================"
echo "    PEC Campus Vehicle Security — Gate ANPR Training Workbench"
echo "========================================================================"

# 1. Check PostgreSQL container
echo "[1/3] Ensuring PostgreSQL container is running on port 5433..."
if ! docker ps --format '{{.Names}}' | grep -q "campus_postgres"; then
    echo "Starting campus_postgres container..."
    docker compose up -d postgres
    sleep 2
fi

# 2. Check virtual environment
if [ ! -d ".venv" ]; then
    echo "ERROR: Virtual environment .venv not found in $REPO_ROOT"
    exit 1
fi

source .venv/bin/activate
export PYTHONPATH="$REPO_ROOT"

# Run alembic check
echo "Checking database migration status..."
alembic check || alembic upgrade head

# 3. Check if backend port 8000 is running; if not, launch it in background
BACKEND_PID=""
if lsof -Pi :8000 -sTCP:LISTEN -t >/dev/null ; then
    echo "[2/3] Backend API already listening on port 8000."
else
    echo "[2/3] Starting FastAPI backend on http://127.0.0.1:8000..."
    uvicorn backend.app.main:app --host 0.0.0.0 --port 8000 --log-level info &
    BACKEND_PID=$!
    sleep 2
fi

# Cleanup handler on exit
cleanup() {
    echo ""
    echo "Shutting down Gate Training Workbench..."
    if [ -n "$BACKEND_PID" ]; then
        kill "$BACKEND_PID" 2>/dev/null || true
    fi
    exit 0
}
trap cleanup SIGINT SIGTERM EXIT

# 4. Start standalone Training UI on port 5174
echo "[3/3] Starting Standalone Training UI on http://localhost:5174..."
echo ""
echo "========================================================================"
echo "  🚀 Training Workbench Ready:"
echo "     • Workbench UI:  http://localhost:5174"
echo "     • Trainer API:   http://localhost:8000/trainer"
echo "     • API Docs:      http://localhost:8000/docs#/Trainer%20Workbench"
echo "========================================================================"
echo "Press Ctrl+C to stop."
echo ""

cd "$REPO_ROOT/training-ui"
npm run dev -- --host 0.0.0.0 --port 5174
