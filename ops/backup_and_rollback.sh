#!/usr/bin/env bash
set -euo pipefail

# Online SQLite WAL Backup, Integrity Verification & Atomic Rollback Utility.
# Uses Python stdlib sqlite3.Connection.backup() so backups are WAL-safe under live traffic.
# Never performs destructive recursive deletes; pre-restore snapshots are preserved atomically.
#
# Usage:
#   ./ops/backup_and_rollback.sh backup  --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 --out-dir /var/backups/glow-gmaf
#   ./ops/backup_and_rollback.sh verify  --backup /var/backups/glow-gmaf/gmaf_ops-YYYYMMDDTHHMMSSZ.sqlite3
#   ./ops/backup_and_rollback.sh restore --db /var/lib/glow-gmaf/gmaf_ops.sqlite3 --backup /var/backups/glow-gmaf/gmaf_ops-...sqlite3

CMD="${1:-}"
shift || true

DB_PATH=""
OUT_DIR=""
BACKUP_PATH=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --db) DB_PATH="${2:-}"; shift 2 ;;
    --out-dir) OUT_DIR="${2:-}"; shift 2 ;;
    --backup) BACKUP_PATH="${2:-}"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "${CMD}" in
  backup)
    : "${DB_PATH:?--db is required}"
    : "${OUT_DIR:?--out-dir is required}"
    mkdir -p "${OUT_DIR}"
    chmod 700 "${OUT_DIR}"
    TS="$(date -u +%Y%m%dT%H%M%SZ)"
    TARGET="${OUT_DIR}/gmaf_ops-${TS}.sqlite3"
    python3 -B - "${DB_PATH}" "${TARGET}" <<'PY'
import hashlib, json, os, secrets, sqlite3, sys
src_path, dst_path = os.path.realpath(sys.argv[1]), os.path.abspath(sys.argv[2])
if not os.path.isfile(src_path):
    raise SystemExit(f"ERROR: source DB not found: {src_path}")
tmp_path = f"{dst_path}.partial.{secrets.token_hex(4)}"
src = sqlite3.connect(f"file:{src_path}?mode=ro", uri=True, timeout=30.0)
dst = sqlite3.connect(tmp_path)
try:
    src.backup(dst)
    dst.commit()
    chk = dst.execute("PRAGMA integrity_check").fetchone()[0]
    if chk != "ok":
        raise SystemExit(f"ERROR: backup integrity_check failed: {chk}")
finally:
    dst.close()
    src.close()
os.chmod(tmp_path, 0o600)
os.replace(tmp_path, dst_path)
with open(dst_path, "rb") as fh:
    digest = hashlib.sha256(fh.read()).hexdigest()
sha_file = dst_path + ".sha256"
tmp_sha = sha_file + ".partial"
with open(tmp_sha, "w", encoding="utf-8") as sfh:
    sfh.write(f"{digest}  {os.path.basename(dst_path)}\n")
os.chmod(tmp_sha, 0o600)
os.replace(tmp_sha, sha_file)
print(json.dumps({"action": "backup", "status": "OK", "backup_path": dst_path, "sha256": digest, "integrity_check": "ok"}, indent=2))
PY
    ;;

  verify)
    : "${BACKUP_PATH:?--backup is required}"
    python3 -B - "${BACKUP_PATH}" <<'PY'
import hashlib, json, os, sqlite3, sys
bpath = os.path.realpath(sys.argv[1])
if not os.path.isfile(bpath):
    raise SystemExit(f"ERROR: backup file missing: {bpath}")
with open(bpath, "rb") as fh:
    actual = hashlib.sha256(fh.read()).hexdigest()
sha_file = bpath + ".sha256"
if not os.path.isfile(sha_file):
    raise SystemExit(f"ERROR: sidecar sha256 missing: {sha_file}")
expected = open(sha_file, "r", encoding="utf-8").read().strip().split()[0]
if actual != expected:
    raise SystemExit(f"ERROR: SHA256 mismatch (expected {expected}, got {actual})")
conn = sqlite3.connect(f"file:{bpath}?mode=ro", uri=True)
try:
    chk = conn.execute("PRAGMA integrity_check").fetchone()[0]
    if chk != "ok":
        raise SystemExit(f"ERROR: sqlite integrity_check failed: {chk}")
finally:
    conn.close()
print(json.dumps({"action": "verify", "status": "OK", "backup_path": bpath, "sha256": actual, "integrity_check": "ok"}, indent=2))
PY
    ;;

  restore)
    : "${DB_PATH:?--db is required}"
    : "${BACKUP_PATH:?--backup is required}"
    "$0" verify --backup "${BACKUP_PATH}" >/dev/null
    TS="$(date -u +%Y%m%dT%H%M%SZ)"
    python3 -B - "${DB_PATH}" "${BACKUP_PATH}" "${TS}" <<'PY'
import hashlib, json, os, secrets, sqlite3, sys
db_path = os.path.abspath(sys.argv[1])
bpath = os.path.realpath(sys.argv[2])
ts = sys.argv[3]
os.makedirs(os.path.dirname(db_path), mode=0o700, exist_ok=True)
pre_backup = None
if os.path.isfile(db_path):
    pre_backup = f"{db_path}.pre_restore_{ts}.sqlite3"
    tmp_pre = f"{pre_backup}.partial.{secrets.token_hex(4)}"
    cur_src = sqlite3.connect(db_path, timeout=30.0)
    pre_dst = sqlite3.connect(tmp_pre)
    try:
        cur_src.backup(pre_dst)
        pre_dst.commit()
    finally:
        pre_dst.close()
        cur_src.close()
    os.chmod(tmp_pre, 0o600)
    os.replace(tmp_pre, pre_backup)
src = sqlite3.connect(f"file:{bpath}?mode=ro", uri=True)
dst = sqlite3.connect(db_path, timeout=30.0)
try:
    src.backup(dst)
    dst.commit()
    chk = dst.execute("PRAGMA integrity_check").fetchone()[0]
    if chk != "ok":
        raise SystemExit(f"ERROR: post-restore integrity_check failed: {chk}")
finally:
    dst.close()
    src.close()
with open(bpath, "rb") as fh:
    digest = hashlib.sha256(fh.read()).hexdigest()
print(json.dumps({
    "action": "restore",
    "status": "OK",
    "db_path": db_path,
    "restored_from": bpath,
    "sha256": digest,
    "pre_restore_snapshot": pre_backup,
    "integrity_check": "ok",
}, indent=2))
PY
    ;;

  *)
    echo "Usage: $0 {backup|verify|restore} [--db PATH] [--out-dir DIR] [--backup FILE]" >&2
    exit 2
    ;;
esac
