#!/usr/bin/env bash
# 백엔드를 PyInstaller로 한 폴더(onedir)에 묶는다 → dist/editor-server/ (Electron 앱의 resources/backend로 들어간다)
set -euo pipefail
cd "$(dirname "$0")/.."
PYTHON_VERSION=$(cat ../desktop/scripts/python-version.txt)
uv sync --quiet --frozen --managed-python --python "$PYTHON_VERSION"
rm -rf build/editor-server dist/editor-server
# uv는 런타임을 설치하면서 sysconfig 자료(_sysconfigdata_*.py)의 경로를 실제 설치 자리로 고쳐 쓴다. 그 자리는 보통 홈 폴더
# 아래라서, 그대로 묶으면 빌드한 사람의 사용자 이름이 배포 파일에 실린다. 경로를 배포판 원래의 자리표시(/install)로 되돌린
# 사본을 만들어 PyInstaller가 그것을 먼저 찾게 한다. 런타임 자체는 건드리지 않는다.
SYSCONFIG_DIR=build/sysconfig-neutral
rm -rf "$SYSCONFIG_DIR" && mkdir -p "$SYSCONFIG_DIR"
uv run --frozen python - "$SYSCONFIG_DIR" <<'PY'
import importlib.util, pathlib, sys, sysconfig

name = sysconfig._get_sysconfigdata_name()
source = pathlib.Path(importlib.util.find_spec(name).origin).read_text(encoding="utf8")
neutral = source.replace(sys.base_prefix, "/install")
home = str(pathlib.Path.home())
if home in neutral:
    raise SystemExit(f"{name} still names the home folder after replacing the runtime prefix")
compile(neutral, name, "exec")
pathlib.Path(sys.argv[1], f"{name}.py").write_text(neutral, encoding="utf8")
PY
uv run --frozen pyinstaller --noconfirm --clean --onedir --name editor-server \
  --paths "$SYSCONFIG_DIR" --paths . \
  --hidden-import app.main --hidden-import app.mcp_stdio \
  --hidden-import uvicorn.logging --hidden-import uvicorn.loops.auto --hidden-import uvicorn.loops.asyncio \
  --hidden-import uvicorn.protocols.http.auto --hidden-import uvicorn.protocols.http.h11_impl --hidden-import uvicorn.protocols.http.httptools_impl \
  --hidden-import uvicorn.protocols.websockets.auto --hidden-import uvicorn.lifespan.on --hidden-import uvicorn.lifespan.off \
  --collect-all jsonschema --collect-all jsonschema_specifications --collect-submodules sqlalchemy.dialects.sqlite \
  --exclude-module psycopg --exclude-module psycopg_binary --exclude-module psycopg_c \
  --exclude-module psycopg2 --exclude-module psycopg2cffi --exclude-module asyncpg --exclude-module pg8000 \
  --exclude-module jwt --exclude-module cryptography \
  --add-data 'app/engine/rhwp_convert.mjs:app/engine' \
  desktop_entry.py
uv run --frozen python ../desktop/scripts/collect-python-licenses.py --write
echo "→ dist/editor-server/editor-server"
