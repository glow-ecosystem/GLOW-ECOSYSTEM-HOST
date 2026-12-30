#!/usr/bin/env bash
set -euo pipefail

# Online SQLite WAL + Common-Cut (DB + Ledgers + Checkpoints) Backup, Verify & Atomic Rollback Utility.
# Uses Python stdlib sqlite3.Connection.backup() and sorted exclusive flock() across ledgers/checkpoints.
# Never performs destructive recursive deletes; pre-restore snapshots are preserved atomically.
# ANTI-REPLAY LAW: restore-common-cut REFUSES to roll back over a live checkpoint with a higher seq
# (preventing DB-only or stale-cut restore from resurrecting already-consumed F001 nonces).
#
# Usage:
#   ./ops/backup_and_rollback.sh backup            --db PATH --out-dir DIR
#   ./ops/backup_and_rollback.sh verify            --backup FILE
#   ./ops/backup_and_rollback.sh restore           --db PATH --backup FILE
#   ./ops/backup_and_rollback.sh backup-common-cut --db PATH --ledger-dir DIR --checkpoint-dir DIR --out-dir DIR
#   ./ops/backup_and_rollback.sh verify-common-cut --bundle-dir DIR
#   ./ops/backup_and_rollback.sh restore-common-cut --db PATH --ledger-dir DIR --checkpoint-dir DIR --bundle-dir DIR

CMD="${1:-}"
shift || true

DB_PATH=""
OUT_DIR=""
BACKUP_PATH=""
LEDGER_DIR=""
CHECKPOINT_DIR=""
BUNDLE_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --db) DB_PATH="${2:-}"; shift 2 ;;
    --out-dir) OUT_DIR="${2:-}"; shift 2 ;;
    --backup) BACKUP_PATH="${2:-}"; shift 2 ;;
    --ledger-dir) LEDGER_DIR="${2:-}"; shift 2 ;;
    --checkpoint-dir) CHECKPOINT_DIR="${2:-}"; shift 2 ;;
    --bundle-dir) BUNDLE_DIR="${2:-}"; shift 2 ;;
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

  backup-common-cut)
    : "${DB_PATH:?--db is required}"
    : "${LEDGER_DIR:?--ledger-dir is required}"
    : "${CHECKPOINT_DIR:?--checkpoint-dir is required}"
    : "${OUT_DIR:?--out-dir is required}"
    mkdir -p "${OUT_DIR}"
    chmod 700 "${OUT_DIR}"
    TS="$(date -u +%Y%m%dT%H%M%SZ)"
    CUT_DIR="${OUT_DIR}/common-cut-${TS}"
    python3 -B - "${DB_PATH}" "${LEDGER_DIR}" "${CHECKPOINT_DIR}" "${CUT_DIR}" "${TS}" <<'PY'
import contextlib, fcntl, hashlib, json, os, secrets, sqlite3, sys
from pathlib import Path

db_src = os.path.realpath(sys.argv[1])
ledger_root = Path(os.path.realpath(sys.argv[2]))
ckpt_root = Path(os.path.realpath(sys.argv[3]))
cut_dir = Path(os.path.abspath(sys.argv[4]))
ts = sys.argv[5]

if not os.path.isfile(db_src):
    raise SystemExit(f"ERROR: source DB not found: {db_src}")
if not ledger_root.is_dir() or not ckpt_root.is_dir():
    raise SystemExit("ERROR: --ledger-dir and --checkpoint-dir must both exist")

def _sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()

def _scan_json_files(root: Path) -> dict[str, Path]:
    out = {}
    for p in sorted(root.rglob("*.json")):
        if p.is_symlink() or not p.is_file():
            continue
        rel = p.relative_to(root).as_posix()
        out[rel] = p
    return out

ledgers = _scan_json_files(ledger_root)
ckpts = _scan_json_files(ckpt_root)
if not ledgers or not ckpts:
    raise SystemExit("ERROR: common-cut requires at least one ledger and one checkpoint JSON file")

# Acquire exclusive locks in deterministic total order (checkpoints FIRST, ledgers SECOND)
lock_paths = sorted([Path(str(p) + ".lock") for p in ckpts.values()] + [Path(str(p) + ".lock") for p in ledgers.values()])

with contextlib.ExitStack() as stack:
    for lp in lock_paths:
        fh = stack.enter_context(open(lp, "a+"))
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)

    # Index stores by replay_namespace and prove cross-store parity BEFORE writing backup
    by_ns: dict[str, dict] = {}
    for rel, p in ledgers.items():
        doc = json.loads(p.read_text(encoding="utf-8"))
        ns = doc.get("replay_namespace")
        if not ns:
            raise SystemExit(f"ERROR: ledger missing replay_namespace: {rel}")
        by_ns.setdefault(ns, {})["ledger"] = (rel, p, doc)
    for rel, p in ckpts.items():
        doc = json.loads(p.read_text(encoding="utf-8"))
        ns = doc.get("replay_namespace")
        if not ns:
            raise SystemExit(f"ERROR: checkpoint missing replay_namespace: {rel}")
        by_ns.setdefault(ns, {})["checkpoint"] = (rel, p, doc)

    for ns, pair in sorted(by_ns.items()):
        if "ledger" not in pair or "checkpoint" not in pair:
            raise SystemExit(f"ERROR: COMMON_CUT_UNPAIRED_STORE for namespace {ns}")
        _, _, ldoc = pair["ledger"]
        _, _, cdoc = pair["checkpoint"]
        if (
            ldoc.get("seq") != cdoc.get("seq")
            or ldoc.get("consumed_head_hash") != cdoc.get("consumed_head_hash")
            or ldoc.get("consumer_config_sha256") != cdoc.get("consumer_config_sha256")
        ):
            raise SystemExit(f"ERROR: COMMON_CUT_DIVERGENCE detected for namespace {ns} (ledger vs checkpoint mismatch)")

    tmp_cut = Path(f"{cut_dir}.partial.{secrets.token_hex(4)}")
    (tmp_cut / "ledgers").mkdir(parents=True, mode=0o700)
    (tmp_cut / "checkpoints").mkdir(parents=True, mode=0o700)

    # 1. WAL-safe SQLite backup inside the same locked window
    db_dst = tmp_cut / "gmaf_ops.sqlite3"
    src_conn = sqlite3.connect(f"file:{db_src}?mode=ro", uri=True, timeout=30.0)
    dst_conn = sqlite3.connect(str(db_dst))
    try:
        src_conn.backup(dst_conn)
        dst_conn.commit()
        chk = dst_conn.execute("PRAGMA integrity_check").fetchone()[0]
        if chk != "ok":
            raise SystemExit(f"ERROR: DB backup integrity_check failed: {chk}")
    finally:
        dst_conn.close()
        src_conn.close()
    os.chmod(db_dst, 0o600)

    # 2. Copy paired ledgers & checkpoints atomically
    stores_manifest = []
    for ns, pair in sorted(by_ns.items()):
        l_rel, l_src, ldoc = pair["ledger"]
        c_rel, c_src, cdoc = pair["checkpoint"]
        l_dst = tmp_cut / "ledgers" / l_rel
        c_dst = tmp_cut / "checkpoints" / c_rel
        l_dst.parent.mkdir(parents=True, exist_ok=True)
        c_dst.parent.mkdir(parents=True, exist_ok=True)
        l_bytes = l_src.read_bytes()
        c_bytes = c_src.read_bytes()
        l_dst.write_bytes(l_bytes)
        c_dst.write_bytes(c_bytes)
        os.chmod(l_dst, 0o600)
        os.chmod(c_dst, 0o600)
        stores_manifest.append({
            "replay_namespace": ns,
            "consumer_config_sha256": ldoc["consumer_config_sha256"],
            "epoch": int(ldoc.get("epoch", 1)),
            "seq": int(ldoc["seq"]),
            "consumed_head_hash": ldoc["consumed_head_hash"],
            "ledger_rel": l_rel,
            "ledger_sha256": hashlib.sha256(l_bytes).hexdigest(),
            "checkpoint_rel": c_rel,
            "checkpoint_sha256": hashlib.sha256(c_bytes).hexdigest(),
        })

    manifest = {
        "schema_version": "gmaf-common-cut-backup-v1",
        "created_at_utc": ts,
        "db_file": "gmaf_ops.sqlite3",
        "db_sha256": _sha(db_dst),
        "stores": stores_manifest,
    }
    man_bytes = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8")
    man_path = tmp_cut / "common_cut_manifest.json"
    man_path.write_bytes(man_bytes)
    os.chmod(man_path, 0o600)
    man_sha = hashlib.sha256(man_bytes).hexdigest()
    sha_path = tmp_cut / "common_cut_manifest.json.sha256"
    sha_path.write_text(f"{man_sha}  common_cut_manifest.json\n", encoding="utf-8")
    os.chmod(sha_path, 0o600)
    os.chmod(tmp_cut, 0o700)
    os.replace(tmp_cut, cut_dir)

print(json.dumps({
    "action": "backup-common-cut",
    "status": "OK",
    "bundle_dir": str(cut_dir),
    "manifest_sha256": man_sha,
    "db_sha256": manifest["db_sha256"],
    "stores_count": len(stores_manifest),
}, indent=2))
PY
    ;;

  verify-common-cut)
    : "${BUNDLE_DIR:?--bundle-dir is required}"
    python3 -B - "${BUNDLE_DIR}" <<'PY'
import hashlib, json, os, sqlite3, sys
from pathlib import Path

bdir = Path(os.path.realpath(sys.argv[1]))
man_path = bdir / "common_cut_manifest.json"
sha_path = bdir / "common_cut_manifest.json.sha256"
if not man_path.is_file() or not sha_path.is_file():
    raise SystemExit("ERROR: common_cut_manifest.json or sidecar .sha256 missing")

man_bytes = man_path.read_bytes()
actual_man_sha = hashlib.sha256(man_bytes).hexdigest()
exp_man_sha = sha_path.read_text(encoding="utf-8").strip().split()[0]
if actual_man_sha != exp_man_sha:
    raise SystemExit("ERROR: COMMON_CUT_MANIFEST_SHA256_MISMATCH")

man = json.loads(man_bytes.decode("utf-8"))
if man.get("schema_version") != "gmaf-common-cut-backup-v1":
    raise SystemExit("ERROR: unsupported common-cut manifest schema")

db_file = bdir / man["db_file"]
if not db_file.is_file() or hashlib.sha256(db_file.read_bytes()).hexdigest() != man["db_sha256"]:
    raise SystemExit("ERROR: COMMON_CUT_DB_SHA256_MISMATCH")
conn = sqlite3.connect(f"file:{db_file}?mode=ro", uri=True)
try:
    if conn.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
        raise SystemExit("ERROR: COMMON_CUT_DB_INTEGRITY_FAILED")
finally:
    conn.close()

stores = man.get("stores") or []
if not stores:
    raise SystemExit("ERROR: COMMON_CUT_NO_STORES")
for st in stores:
    lp = bdir / "ledgers" / st["ledger_rel"]
    cp = bdir / "checkpoints" / st["checkpoint_rel"]
    if not lp.is_file() or not cp.is_file():
        raise SystemExit(f"ERROR: missing ledger/checkpoint in bundle for {st['replay_namespace']}")
    if hashlib.sha256(lp.read_bytes()).hexdigest() != st["ledger_sha256"]:
        raise SystemExit(f"ERROR: ledger SHA mismatch for {st['replay_namespace']}")
    if hashlib.sha256(cp.read_bytes()).hexdigest() != st["checkpoint_sha256"]:
        raise SystemExit(f"ERROR: checkpoint SHA mismatch for {st['replay_namespace']}")
    ldoc = json.loads(lp.read_text(encoding="utf-8"))
    cdoc = json.loads(cp.read_text(encoding="utf-8"))
    if (
        int(ldoc["seq"]) != int(st["seq"])
        or int(cdoc["seq"]) != int(st["seq"])
        or ldoc["consumed_head_hash"] != st["consumed_head_hash"]
        or cdoc["consumed_head_hash"] != st["consumed_head_hash"]
    ):
        raise SystemExit(f"ERROR: ledger/checkpoint seq/head parity mismatch for {st['replay_namespace']}")

print(json.dumps({
    "action": "verify-common-cut",
    "status": "OK",
    "bundle_dir": str(bdir),
    "manifest_sha256": actual_man_sha,
    "stores_verified": len(stores),
}, indent=2))
PY
    ;;

  restore-common-cut)
    : "${DB_PATH:?--db is required}"
    : "${LEDGER_DIR:?--ledger-dir is required}"
    : "${CHECKPOINT_DIR:?--checkpoint-dir is required}"
    : "${BUNDLE_DIR:?--bundle-dir is required}"
    "$0" verify-common-cut --bundle-dir "${BUNDLE_DIR}" >/dev/null
    TS="$(date -u +%Y%m%dT%H%M%SZ)"
    python3 -B - "${DB_PATH}" "${LEDGER_DIR}" "${CHECKPOINT_DIR}" "${BUNDLE_DIR}" "${TS}" <<'PY'
import contextlib, fcntl, json, os, secrets, sqlite3, sys
from pathlib import Path

db_dst = os.path.abspath(sys.argv[1])
ledger_root = Path(os.path.abspath(sys.argv[2]))
ckpt_root = Path(os.path.abspath(sys.argv[3]))
bdir = Path(os.path.realpath(sys.argv[4]))
ts = sys.argv[5]

man = json.loads((bdir / "common_cut_manifest.json").read_text(encoding="utf-8"))
ledger_root.mkdir(parents=True, exist_ok=True)
ckpt_root.mkdir(parents=True, exist_ok=True)
os.makedirs(os.path.dirname(db_dst), mode=0o700, exist_ok=True)

lock_paths = []
for st in man["stores"]:
    l_target = ledger_root / st["ledger_rel"]
    c_target = ckpt_root / st["checkpoint_rel"]
    l_target.parent.mkdir(parents=True, exist_ok=True)
    c_target.parent.mkdir(parents=True, exist_ok=True)
    lock_paths.append(Path(str(c_target) + ".lock"))
    lock_paths.append(Path(str(l_target) + ".lock"))

with contextlib.ExitStack() as stack:
    for lp in sorted(set(lock_paths)):
        fh = stack.enter_context(open(lp, "a+"))
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)

    # ANTI-REPLAY MONOTONICITY GUARD: NEVER allow stale backup restore to resurrect consumed nonces!
    for st in man["stores"]:
        c_live = ckpt_root / st["checkpoint_rel"]
        if c_live.is_file():
            live_ckpt = json.loads(c_live.read_text(encoding="utf-8"))
            live_epoch = int(live_ckpt.get("epoch", 1))
            live_seq = int(live_ckpt.get("seq", 0))
            bak_epoch = int(st.get("epoch", 1))
            bak_seq = int(st.get("seq", 0))
            if (live_epoch > bak_epoch) or (live_epoch == bak_epoch and live_seq > bak_seq):
                raise SystemExit(
                    f"NONCE_ROLLBACK_FORBIDDEN_BY_COMMON_CUT: live checkpoint for {st['replay_namespace']} "
                    f"(epoch={live_epoch}, seq={live_seq}) is ahead of backup cut (epoch={bak_epoch}, seq={bak_seq}); "
                    "refusing restore so consumed nonces cannot be resurrected"
                )
            if (
                live_epoch == bak_epoch
                and live_seq == bak_seq
                and live_ckpt.get("consumed_head_hash") != st["consumed_head_hash"]
            ):
                raise SystemExit(
                    f"NONCE_ROLLBACK_FORBIDDEN_BY_COMMON_CUT: live checkpoint head hash diverges from backup cut for {st['replay_namespace']}"
                )

    # Preserve pre-restore DB snapshot atomically
    pre_db = None
    if os.path.isfile(db_dst):
        pre_db = f"{db_dst}.pre_restore_{ts}.sqlite3"
        tmp_pre = f"{pre_db}.partial.{secrets.token_hex(4)}"
        s_cur = sqlite3.connect(db_dst, timeout=30.0)
        d_pre = sqlite3.connect(tmp_pre)
        try:
            s_cur.backup(d_pre)
            d_pre.commit()
        finally:
            d_pre.close()
            s_cur.close()
        os.chmod(tmp_pre, 0o600)
        os.replace(tmp_pre, pre_db)

    # Restore checkpoints FIRST, ledgers SECOND, DB THIRD (fail-safe rollback order)
    for st in man["stores"]:
        c_src = bdir / "checkpoints" / st["checkpoint_rel"]
        c_dst = ckpt_root / st["checkpoint_rel"]
        c_tmp = Path(f"{c_dst}.partial.{secrets.token_hex(4)}")
        c_tmp.write_bytes(c_src.read_bytes())
        os.chmod(c_tmp, 0o600)
        os.replace(c_tmp, c_dst)

        l_src = bdir / "ledgers" / st["ledger_rel"]
        l_dst = ledger_root / st["ledger_rel"]
        l_tmp = Path(f"{l_dst}.partial.{secrets.token_hex(4)}")
        l_tmp.write_bytes(l_src.read_bytes())
        os.chmod(l_tmp, 0o600)
        os.replace(l_tmp, l_dst)

    db_src = bdir / man["db_file"]
    s_bak = sqlite3.connect(f"file:{db_src}?mode=ro", uri=True)
    d_live = sqlite3.connect(db_dst, timeout=30.0)
    try:
        s_bak.backup(d_live)
        d_live.commit()
        if d_live.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise SystemExit("ERROR: post-restore DB integrity_check failed")
    finally:
        d_live.close()
        s_bak.close()

print(json.dumps({
    "action": "restore-common-cut",
    "status": "OK",
    "db_path": db_dst,
    "restored_from": str(bdir),
    "pre_restore_db_snapshot": pre_db,
    "stores_restored": len(man["stores"]),
}, indent=2))
PY
    ;;

  *)
    echo "Usage: $0 {backup|verify|restore|backup-common-cut|verify-common-cut|restore-common-cut} [OPTIONS]" >&2
    exit 2
    ;;
esac
