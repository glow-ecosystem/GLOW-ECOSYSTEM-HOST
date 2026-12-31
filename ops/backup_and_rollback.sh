#!/usr/bin/env bash
set -euo pipefail

# Online SQLite WAL + Common-Cut (DB Business-State Proof + Ledgers + Checkpoints + Independent Anti-Rollback Anchor)
# Backup, Verify, Live Audit, Atomic Restore & Crash-Safe Controlled Recovery Utility.
#
# Key Invariants Enforced:
# 1. Business-State Evolution Proof (NOT just COUNT(*)): binds DB `db_instance_id`,
#    monotonic transactional `db_state_meta.state_rev`, and canonical `business_state_sha256`
#    across all business tables (`tenants`, `accounts`, `sessions`, `jobs`, `job_publications`,
#    `reviewer_receipts`, `usage_events`, `audit_events`). Turning COMPLETED->QUEUED, reverting
#    quotas/roles/publications, or same-count row replacement FAILS CLOSED (`HOLD`).
# 2. Coordinated Real Writer Drain: writes `<db>.maintenance_drain.json` (blocking new jobs
#    in live Core API/workers with HTTP 503), acquires sorted exclusive `flock(LOCK_EX)` over
#    `<db>.common_cut.lock` (draining all in-flight Core `LOCK_SH` writers), runs SQLite
#    `PRAGMA wal_checkpoint(FULL)` + `BEGIN IMMEDIATE`, and reopens service ONLY after full
#    post-action readback of DB + ledgers + checkpoints + anchor succeeds.
# 3. Tamper-Evident Independent Anti-Rollback Anchor (`--anchor-file`, optional `--anchor-key-file`
#    / `GMAF_ANCHOR_HMAC_KEY`): hash-chained (`prev_anchor_sha256`, `anchor_sha256`, optional
#    `anchor_hmac_sha256`). Missing, corrupted, or forged anchor FAILS CLOSED (`HOLD`).
# 4. Crash-Safe 3-Write Recovery Journal (`<db>.restore_journal.json`): preserves complete
#    pre-restore snapshot (`DB + surviving ledgers + checkpoints`), tracks every write stage
#    (`CHECKPOINTS_WRITTEN`, `LEDGERS_WRITTEN`, `DB_WRITTEN`, `COMMITTED`), blocks new jobs
#    while `IN_PROGRESS`, and recovers cleanly via `recover-common-cut` without rolling back
#    either DB or nonces.
#
# Usage:
#   ./ops/backup_and_rollback.sh backup                 --db PATH --out-dir DIR
#   ./ops/backup_and_rollback.sh verify                 --backup FILE
#   ./ops/backup_and_rollback.sh restore                --db PATH --backup FILE
#   ./ops/backup_and_rollback.sh backup-common-cut      --db PATH --ledger-dir DIR --checkpoint-dir DIR --out-dir DIR [--anchor-file PATH] [--anchor-key-file PATH]
#   ./ops/backup_and_rollback.sh verify-common-cut      --bundle-dir DIR
#   ./ops/backup_and_rollback.sh verify-live-common-cut --db PATH --ledger-dir DIR --checkpoint-dir DIR [--anchor-file PATH] [--anchor-key-file PATH]
#   ./ops/backup_and_rollback.sh restore-common-cut     --db PATH --ledger-dir DIR --checkpoint-dir DIR --bundle-dir DIR [--anchor-file PATH] [--anchor-key-file PATH]
#   ./ops/backup_and_rollback.sh recover-common-cut     --db PATH --ledger-dir DIR --checkpoint-dir DIR --bundle-dir DIR [--anchor-file PATH] [--anchor-key-file PATH]

CMD="${1:-}"
shift || true

DB_PATH=""
OUT_DIR=""
BACKUP_PATH=""
LEDGER_DIR=""
CHECKPOINT_DIR=""
BUNDLE_DIR=""
ANCHOR_FILE=""
ANCHOR_KEY_FILE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --db) DB_PATH="${2:-}"; shift 2 ;;
    --out-dir) OUT_DIR="${2:-}"; shift 2 ;;
    --backup) BACKUP_PATH="${2:-}"; shift 2 ;;
    --ledger-dir) LEDGER_DIR="${2:-}"; shift 2 ;;
    --checkpoint-dir) CHECKPOINT_DIR="${2:-}"; shift 2 ;;
    --bundle-dir) BUNDLE_DIR="${2:-}"; shift 2 ;;
    --anchor-file) ANCHOR_FILE="${2:-}"; shift 2 ;;
    --anchor-key-file) ANCHOR_KEY_FILE="${2:-}"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

_default_anchor() {
  local dbp="$1"
  if [[ -n "${ANCHOR_FILE}" ]]; then
    printf '%s' "${ANCHOR_FILE}"
  else
    printf '%s/.gmaf_anti_rollback_anchor.json' "$(dirname "${dbp}")"
  fi
}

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

  backup-common-cut|verify-common-cut|verify-live-common-cut|restore-common-cut|recover-common-cut)
    TS="$(date -u +%Y%m%dT%H%M%SZ)"
    if [[ "${CMD}" != "verify-common-cut" ]]; then
      : "${DB_PATH:?--db is required}"
      : "${LEDGER_DIR:?--ledger-dir is required}"
      : "${CHECKPOINT_DIR:?--checkpoint-dir is required}"
      EFF_ANCHOR="$(_default_anchor "${DB_PATH}")"
    else
      EFF_ANCHOR=""
    fi
    if [[ "${CMD}" == "backup-common-cut" ]]; then
      : "${OUT_DIR:?--out-dir is required}"
      mkdir -p "${OUT_DIR}"
      chmod 700 "${OUT_DIR}"
      BUNDLE_DIR="${OUT_DIR}/common-cut-${TS}"
    elif [[ "${CMD}" != "verify-live-common-cut" ]]; then
      : "${BUNDLE_DIR:?--bundle-dir is required}"
    fi

    python3 -B - "${CMD}" "${DB_PATH}" "${LEDGER_DIR}" "${CHECKPOINT_DIR}" "${BUNDLE_DIR}" "${EFF_ANCHOR}" "${ANCHOR_KEY_FILE}" "${TS}" <<'PY'
import contextlib, fcntl, hashlib, hmac, json, os, re, secrets, sqlite3, sys
from pathlib import Path

CMD = sys.argv[1]
DB_PATH = os.path.abspath(sys.argv[2]) if sys.argv[2] else ""
LEDGER_ROOT = Path(os.path.abspath(sys.argv[3])) if sys.argv[3] else None
CKPT_ROOT = Path(os.path.abspath(sys.argv[4])) if sys.argv[4] else None
BUNDLE_DIR = Path(os.path.abspath(sys.argv[5])) if sys.argv[5] else None
ANCHOR_PATH = Path(os.path.abspath(sys.argv[6])) if sys.argv[6] else None
ANCHOR_KEY_FILE = sys.argv[7]
TS = sys.argv[8]

_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_BUSINESS_TABLES = (
    "tenants",
    "accounts",
    "sessions",
    "jobs",
    "job_publications",
    "reviewer_receipts",
    "usage_events",
    "audit_events",
)


def _hold(code: str, msg: str) -> None:
    print(json.dumps({"action": CMD, "status": "HOLD", "code": code, "message": msg}, indent=2), file=sys.stderr)
    raise SystemExit(2)


def _canon_bytes(obj: object) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")


def _load_anchor_hmac_key() -> bytes | None:
    if ANCHOR_KEY_FILE:
        kf = Path(os.path.realpath(ANCHOR_KEY_FILE))
        if not kf.is_file():
            _hold("ANCHOR_KEY_MISSING", f"anchor key file missing: {kf}")
        raw = kf.read_bytes().strip()
        if len(raw) < 16:
            _hold("ANCHOR_KEY_INVALID", "anchor key must be at least 16 bytes")
        return raw
    env_k = os.environ.get("GMAF_ANCHOR_HMAC_KEY", "").strip()
    if env_k:
        raw = env_k.encode("utf-8")
        if len(raw) < 16:
            _hold("ANCHOR_KEY_INVALID", "GMAF_ANCHOR_HMAC_KEY must be at least 16 bytes")
        return raw
    return None


def _atomic_write_json(path: Path, obj: dict) -> str:
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    raw = (json.dumps(obj, indent=2, sort_keys=True) + "\n").encode("utf-8")
    tmp = Path(f"{path}.partial.{secrets.token_hex(4)}")
    with open(tmp, "wb") as fh:
        fh.write(raw)
        fh.flush()
        os.fsync(fh.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    return hashlib.sha256(raw).hexdigest()


def _atomic_write_bytes(path: Path, raw: bytes) -> None:
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    tmp = Path(f"{path}.partial.{secrets.token_hex(4)}")
    with open(tmp, "wb") as fh:
        fh.write(raw)
        fh.flush()
        os.fsync(fh.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def _scan_json_files(root: Path) -> dict[str, Path]:
    out: dict[str, Path] = {}
    if not root or not root.is_dir():
        return out
    for p in sorted(root.rglob("*.json")):
        if p.is_symlink() or not p.is_file():
            continue
        if p.name.startswith("."):
            continue
        rel = p.relative_to(root).as_posix()
        out[rel] = p
    return out


def _validate_store_doc(doc: object, kind: str, label: str) -> dict:
    if not isinstance(doc, dict):
        _hold("LIVE_STORE_CORRUPTED", f"{kind} {label} is not a JSON object")
    ns = doc.get("replay_namespace")
    cfg = doc.get("consumer_config_sha256")
    epoch = doc.get("epoch", 1)
    seq = doc.get("seq")
    head = doc.get("consumed_head_hash")
    if not isinstance(ns, str) or not ns.strip():
        _hold("LIVE_STORE_CORRUPTED", f"{kind} {label} missing valid replay_namespace")
    if not isinstance(cfg, str) or not _HEX64.fullmatch(cfg):
        _hold("LIVE_STORE_CORRUPTED", f"{kind} {label} missing valid 64-hex consumer_config_sha256")
    if isinstance(epoch, bool) or not isinstance(epoch, int) or epoch < 1:
        _hold("LIVE_STORE_CORRUPTED", f"{kind} {label} missing valid integer epoch >= 1")
    if isinstance(seq, bool) or not isinstance(seq, int) or seq < 0:
        _hold("LIVE_STORE_CORRUPTED", f"{kind} {label} missing valid integer seq >= 0")
    if not isinstance(head, str) or not head.strip():
        _hold("LIVE_STORE_CORRUPTED", f"{kind} {label} missing valid consumed_head_hash")
    return {
        "replay_namespace": ns,
        "consumer_config_sha256": cfg,
        "epoch": epoch,
        "seq": seq,
        "consumed_head_hash": head,
        "ledger_sha256": doc.get("ledger_sha256") if isinstance(doc.get("ledger_sha256"), str) else None,
    }


def _load_store_file(path: Path, kind: str, rel: str) -> tuple[dict, bytes, str]:
    try:
        raw = path.read_bytes()
        doc = json.loads(raw.decode("utf-8"))
    except Exception as exc:
        _hold("LIVE_STORE_CORRUPTED", f"failed reading/parsing {kind} {rel}: {type(exc).__name__}")
    meta = _validate_store_doc(doc, kind, rel)
    meta["canonical_sha256"] = hashlib.sha256(_canon_bytes(doc)).hexdigest()
    return meta, raw, hashlib.sha256(raw).hexdigest()


def _read_db_state_proof(db_file: str) -> dict:
    """Compute canonical transactional business-state proof from SQLite DB.

    Requires `db_state_meta(singleton_id=1)` (`db_instance_id`, monotonic `state_rev`)
    plus deterministic `business_state_sha256` across ALL business tables.
    Fails closed (`DB_FRESHNESS_UNPROVEN`) when `db_state_meta` is missing/corrupted.
    """
    if not db_file or not os.path.isfile(db_file):
        _hold("LIVE_DB_MISSING", f"SQLite DB missing: {db_file}")
    conn = sqlite3.connect(f"file:{db_file}?mode=ro", uri=True, timeout=30.0)
    conn.row_factory = sqlite3.Row
    try:
        chk = conn.execute("PRAGMA integrity_check").fetchone()[0]
        if chk != "ok":
            _hold("DB_INTEGRITY_FAILED", f"SQLite integrity_check failed on {db_file}: {chk}")
        tabs = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "db_state_meta" not in tabs:
            _hold("DB_FRESHNESS_UNPROVEN", f"DB {db_file} lacks db_state_meta transactional revision table")
        meta_row = conn.execute(
            "SELECT db_instance_id, state_rev, updated_at FROM db_state_meta WHERE singleton_id=1"
        ).fetchone()
        if meta_row is None:
            _hold("DB_FRESHNESS_UNPROVEN", f"DB {db_file} missing singleton db_state_meta row")
        inst_id = meta_row["db_instance_id"]
        state_rev = meta_row["state_rev"]
        if not isinstance(inst_id, str) or not inst_id.strip():
            _hold("DB_FRESHNESS_UNPROVEN", "db_instance_id invalid")
        if isinstance(state_rev, bool) or not isinstance(state_rev, int) or state_rev < 0:
            _hold("DB_FRESHNESS_UNPROVEN", "state_rev invalid")

        h = hashlib.sha256()
        counts: dict[str, int] = {}
        for tbl in _BUSINESS_TABLES:
            if tbl not in tabs:
                counts[f"{tbl}_count"] = 0
                continue
            cols = [r["name"] for r in conn.execute(f"PRAGMA table_info({tbl})").fetchall()]
            if not cols:
                counts[f"{tbl}_count"] = 0
                continue
            order_col = cols[0]
            rows = conn.execute(f"SELECT * FROM {tbl} ORDER BY {order_col} ASC, rowid ASC").fetchall()
            counts[f"{tbl}_count"] = len(rows)
            h.update(f"TABLE:{tbl}\n".encode("utf-8"))
            for r in rows:
                rec = {c: r[c] for c in cols}
                h.update(_canon_bytes(rec) + b"\n")
        return {
            "db_instance_id": inst_id,
            "state_rev": int(state_rev),
            "business_state_sha256": h.hexdigest(),
            "table_counts": counts,
        }
    finally:
        conn.close()


def _validate_db_proof_dict(proof: object, label: str) -> dict:
    if not isinstance(proof, dict):
        _hold("DB_FRESHNESS_UNPROVEN", f"{label} missing db_state_proof")
    inst = proof.get("db_instance_id")
    rev = proof.get("state_rev")
    bsha = proof.get("business_state_sha256")
    cnts = proof.get("table_counts")
    if (
        not isinstance(inst, str)
        or not inst.strip()
        or isinstance(rev, bool)
        or not isinstance(rev, int)
        or rev < 0
        or not isinstance(bsha, str)
        or not _HEX64.fullmatch(bsha)
        or not isinstance(cnts, dict)
    ):
        _hold("DB_FRESHNESS_UNPROVEN", f"{label} db_state_proof malformed or incomplete")
    return {
        "db_instance_id": inst,
        "state_rev": rev,
        "business_state_sha256": bsha,
        "table_counts": {str(k): int(v) for k, v in cnts.items()},
    }


def _check_db_not_regressed(ref_proof: dict, cand_proof: dict, ref_label: str) -> None:
    rp = _validate_db_proof_dict(ref_proof, ref_label)
    cp = _validate_db_proof_dict(cand_proof, "candidate")
    if rp["db_instance_id"] != cp["db_instance_id"]:
        _hold(
            "DB_INSTANCE_MISMATCH",
            f"{ref_label} db_instance_id={rp['db_instance_id']} != candidate {cp['db_instance_id']}",
        )
    if rp["state_rev"] > cp["state_rev"]:
        _hold(
            "DB_ROLLBACK_FORBIDDEN_BY_COMMON_CUT",
            f"{ref_label} state_rev={rp['state_rev']} is ahead of candidate cut state_rev={cp['state_rev']}; refusing DB state rollback",
        )
    if rp["state_rev"] == cp["state_rev"] and rp["business_state_sha256"] != cp["business_state_sha256"]:
        _hold(
            "DB_STATE_DIVERGENCE_SAME_REV",
            f"{ref_label} and candidate share state_rev={rp['state_rev']} but business_state_sha256 diverges; refusing unproven/forked DB restore",
        )


def _check_store_not_regressed(ref: dict, cand: dict, ref_label: str) -> None:
    ns = cand["replay_namespace"]
    if ref["replay_namespace"] != ns or ref["consumer_config_sha256"] != cand["consumer_config_sha256"]:
        _hold("CONSUMER_CONFIG_OR_NAMESPACE_MISMATCH", f"{ref_label} namespace/config mismatch for {ns}")
    r_pos = (int(ref["epoch"]), int(ref["seq"]))
    c_pos = (int(cand["epoch"]), int(cand["seq"]))
    if r_pos > c_pos:
        _hold(
            "NONCE_ROLLBACK_FORBIDDEN_BY_COMMON_CUT",
            f"{ref_label} for {ns} (epoch={r_pos[0]}, seq={r_pos[1]}) is ahead of candidate cut (epoch={c_pos[0]}, seq={c_pos[1]})",
        )
    if r_pos == c_pos and ref["consumed_head_hash"] != cand["consumed_head_hash"]:
        _hold(
            "CHAIN_HEAD_MISMATCH_SAME_SEQ",
            f"{ref_label} for {ns} has same epoch={r_pos[0]}, seq={r_pos[1]} but different consumed_head_hash",
        )


def _anchor_body_for_hash(doc: dict) -> dict:
    return {k: v for k, v in doc.items() if k not in ("anchor_sha256", "anchor_hmac_sha256")}


def _sign_anchor(doc_body: dict, hmac_key: bytes | None) -> dict:
    out = dict(doc_body)
    body_bytes = _canon_bytes(out)
    out["anchor_sha256"] = hashlib.sha256(body_bytes).hexdigest()
    if hmac_key is not None:
        out["anchor_hmac_sha256"] = hmac.new(hmac_key, body_bytes, hashlib.sha256).hexdigest()
    return out


def _load_anchor(*, required: bool, hmac_key: bytes | None) -> dict | None:
    if not ANCHOR_PATH or not ANCHOR_PATH.is_file():
        if required:
            _hold("ANCHOR_MISSING", f"independent anti-rollback anchor missing at {ANCHOR_PATH}; cannot prove monotonicity")
        return None
    try:
        doc = json.loads(ANCHOR_PATH.read_text(encoding="utf-8"))
    except Exception as exc:
        _hold("ANCHOR_CORRUPTED", f"anti-rollback anchor corrupted: {type(exc).__name__}")
    if not isinstance(doc, dict) or doc.get("schema_version") != "gmaf-anti-rollback-anchor-v2":
        _hold("ANCHOR_CORRUPTED", "anti-rollback anchor schema invalid or unsupported")
    body = _anchor_body_for_hash(doc)
    body_bytes = _canon_bytes(body)
    expected_sha = hashlib.sha256(body_bytes).hexdigest()
    if not isinstance(doc.get("anchor_sha256"), str) or not hmac.compare_digest(doc["anchor_sha256"], expected_sha):
        _hold("ANCHOR_CORRUPTED", "anti-rollback anchor_sha256 tamper/integrity mismatch")
    if hmac_key is not None:
        claimed_mac = doc.get("anchor_hmac_sha256")
        expected_mac = hmac.new(hmac_key, body_bytes, hashlib.sha256).hexdigest()
        if not isinstance(claimed_mac, str) or not hmac.compare_digest(claimed_mac, expected_mac):
            _hold("ANCHOR_SIGNATURE_INVALID", "anti-rollback anchor HMAC signature invalid or missing")
    elif "anchor_hmac_sha256" in doc:
        _hold("ANCHOR_KEY_REQUIRED", "anchor carries anchor_hmac_sha256 but no anchor key was provided")
    stores = doc.get("stores")
    if not isinstance(stores, dict):
        _hold("ANCHOR_CORRUPTED", "anti-rollback anchor stores map invalid")
    for ns, meta in stores.items():
        m = _validate_store_doc(meta, "anchor", ns)
        if m["replay_namespace"] != ns:
            _hold("ANCHOR_CORRUPTED", f"anchor key {ns} != replay_namespace")
    _validate_db_proof_dict(doc.get("db_state_proof"), "anchor")
    return doc


def _journal_path() -> Path:
    return Path(f"{DB_PATH}.restore_journal.json")


def _drain_path() -> Path:
    return Path(f"{DB_PATH}.maintenance_drain.json")


def _load_journal() -> dict | None:
    jp = _journal_path()
    if not jp.is_file():
        return None
    try:
        doc = json.loads(jp.read_text(encoding="utf-8"))
    except Exception as exc:
        _hold("RESTORE_JOURNAL_CORRUPTED", f"restore journal unreadable: {type(exc).__name__}")
    if not isinstance(doc, dict):
        _hold("RESTORE_JOURNAL_CORRUPTED", "restore journal malformed")
    return doc


def _verify_bundle(bdir: Path) -> tuple[dict, str]:
    man_path = bdir / "common_cut_manifest.json"
    sha_path = bdir / "common_cut_manifest.json.sha256"
    if not man_path.is_file() or not sha_path.is_file():
        _hold("COMMON_CUT_MANIFEST_MISSING", "common_cut_manifest.json or sidecar .sha256 missing")
    man_bytes = man_path.read_bytes()
    actual_man_sha = hashlib.sha256(man_bytes).hexdigest()
    exp_man_sha = sha_path.read_text(encoding="utf-8").strip().split()[0]
    if actual_man_sha != exp_man_sha:
        _hold("COMMON_CUT_MANIFEST_SHA256_MISMATCH", "manifest digest mismatch")
    man = json.loads(man_bytes.decode("utf-8"))
    if man.get("schema_version") != "gmaf-common-cut-backup-v3":
        _hold("COMMON_CUT_SCHEMA_INVALID", "unsupported common-cut manifest schema (v3 transactional state proof required)")
    db_file = bdir / man["db_file"]
    if not db_file.is_file() or hashlib.sha256(db_file.read_bytes()).hexdigest() != man["db_sha256"]:
        _hold("COMMON_CUT_DB_SHA256_MISMATCH", "bundle DB SHA-256 mismatch")
    actual_proof = _read_db_state_proof(str(db_file))
    claimed_proof = _validate_db_proof_dict(man.get("db_state_proof"), "bundle_manifest")
    if (
        actual_proof["db_instance_id"] != claimed_proof["db_instance_id"]
        or actual_proof["state_rev"] != claimed_proof["state_rev"]
        or actual_proof["business_state_sha256"] != claimed_proof["business_state_sha256"]
    ):
        _hold("COMMON_CUT_DB_PROOF_MISMATCH", "bundle DB db_state_proof does not match manifest")

    stores = man.get("stores") or []
    if not stores:
        _hold("COMMON_CUT_NO_STORES", "bundle contains zero nonce stores")
    for st in stores:
        lp = bdir / "ledgers" / st["ledger_rel"]
        cp = bdir / "checkpoints" / st["checkpoint_rel"]
        if not lp.is_file() or not cp.is_file():
            _hold("COMMON_CUT_STORE_MISSING", f"missing ledger/checkpoint in bundle for {st.get('replay_namespace')}")
        l_meta, _lb, l_sha = _load_store_file(lp, "bundle_ledger", st["ledger_rel"])
        c_meta, _cb, c_sha = _load_store_file(cp, "bundle_checkpoint", st["checkpoint_rel"])
        if l_sha != st["ledger_sha256"] or c_sha != st["checkpoint_sha256"]:
            _hold("COMMON_CUT_STORE_SHA_MISMATCH", f"store SHA mismatch for {st['replay_namespace']}")
        if (
            l_meta["replay_namespace"] != st["replay_namespace"]
            or c_meta["replay_namespace"] != st["replay_namespace"]
            or l_meta["consumer_config_sha256"] != st["consumer_config_sha256"]
            or c_meta["consumer_config_sha256"] != st["consumer_config_sha256"]
            or l_meta["epoch"] != int(st.get("epoch", 1))
            or c_meta["epoch"] != int(st.get("epoch", 1))
            or l_meta["seq"] != int(st["seq"])
            or c_meta["seq"] != int(st["seq"])
            or l_meta["consumed_head_hash"] != st["consumed_head_hash"]
            or c_meta["consumed_head_hash"] != st["consumed_head_hash"]
        ):
            _hold("COMMON_CUT_PARITY_MISMATCH", f"ledger/checkpoint metadata mismatch for {st['replay_namespace']}")
        if c_meta["ledger_sha256"] is not None and c_meta["ledger_sha256"] not in (l_meta["canonical_sha256"], l_sha):
            _hold("COMMON_CUT_CHECKPOINT_LEDGER_SHA_MISMATCH", f"checkpoint ledger_sha256 mismatch for {st['replay_namespace']}")
    return man, actual_man_sha


def _collect_live_stores() -> tuple[dict[str, dict], dict[str, dict]]:
    ledgers_by_ns: dict[str, dict] = {}
    ckpts_by_ns: dict[str, dict] = {}
    for rel, p in _scan_json_files(LEDGER_ROOT).items():
        meta, _raw, sha = _load_store_file(p, "live_ledger", rel)
        meta["rel"] = rel
        meta["file_sha256"] = sha
        meta["path"] = str(p)
        ns = meta["replay_namespace"]
        if ns in ledgers_by_ns:
            _hold("LIVE_DUPLICATE_NAMESPACE", f"duplicate live ledger for namespace {ns}")
        ledgers_by_ns[ns] = meta
    for rel, p in _scan_json_files(CKPT_ROOT).items():
        meta, _raw, sha = _load_store_file(p, "live_checkpoint", rel)
        meta["rel"] = rel
        meta["file_sha256"] = sha
        meta["path"] = str(p)
        ns = meta["replay_namespace"]
        if ns in ckpts_by_ns:
            _hold("LIVE_DUPLICATE_NAMESPACE", f"duplicate live checkpoint for namespace {ns}")
        ckpts_by_ns[ns] = meta
    return ledgers_by_ns, ckpts_by_ns


def _verify_live_parity(
    ledgers_by_ns: dict[str, dict],
    ckpts_by_ns: dict[str, dict],
    anchor: dict | None,
    *,
    allow_missing_for_recovery: bool = False,
) -> dict[str, dict]:
    anchor_stores = (anchor.get("stores") or {}) if anchor else {}
    all_ns = sorted(set(ledgers_by_ns.keys()) | set(ckpts_by_ns.keys()) | set(anchor_stores.keys()))
    if not all_ns and not allow_missing_for_recovery:
        _hold("COMMON_CUT_NO_LIVE_STORES", "no live ledgers or checkpoints found")
    paired: dict[str, dict] = {}
    for ns in all_ns:
        lm = ledgers_by_ns.get(ns)
        cm = ckpts_by_ns.get(ns)
        am = anchor_stores.get(ns)
        if not allow_missing_for_recovery:
            if lm is not None and cm is None:
                _hold("LIVE_CHECKPOINT_MISSING_LEDGER_PRESENT", f"live checkpoint missing while live ledger exists for {ns}")
            if cm is not None and lm is None:
                _hold("LIVE_LEDGER_MISSING_CHECKPOINT_PRESENT", f"live ledger missing while live checkpoint exists for {ns}")
            if am is not None and (lm is None or cm is None):
                _hold("LIVE_STORE_MISSING_WITH_ANCHOR", f"anchor tracks {ns} but live ledger/checkpoint is missing")
        if lm is not None and cm is not None:
            if (
                lm["consumer_config_sha256"] != cm["consumer_config_sha256"]
                or lm["epoch"] != cm["epoch"]
                or lm["seq"] != cm["seq"]
                or lm["consumed_head_hash"] != cm["consumed_head_hash"]
            ):
                _hold("LIVE_LEDGER_CHECKPOINT_DIVERGENCE", f"live ledger vs checkpoint divergence for {ns}")
            if cm["ledger_sha256"] is not None and cm["ledger_sha256"] not in (lm["canonical_sha256"], lm["file_sha256"]):
                _hold("LIVE_LEDGER_CHECKPOINT_DIVERGENCE", f"live checkpoint ledger_sha256 != live ledger SHA for {ns}")
            if am is not None:
                _check_store_not_regressed(am, lm, f"anchor[{ns}]")
            paired[ns] = {"ledger": lm, "checkpoint": cm}
    return paired


if CMD == "verify-common-cut":
    man, man_sha = _verify_bundle(BUNDLE_DIR)
    print(json.dumps({
        "action": "verify-common-cut",
        "status": "OK",
        "bundle_dir": str(BUNDLE_DIR),
        "manifest_sha256": man_sha,
        "stores_verified": len(man["stores"]),
        "db_state_proof": man["db_state_proof"],
    }, indent=2))
    raise SystemExit(0)

HMAC_KEY = _load_anchor_hmac_key()

os.makedirs(os.path.dirname(DB_PATH), mode=0o700, exist_ok=True)
ANCHOR_PATH.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
lock_paths: list[Path] = [Path(f"{DB_PATH}.common_cut.lock"), Path(f"{ANCHOR_PATH}.lock")]
if LEDGER_ROOT and LEDGER_ROOT.is_dir():
    lock_paths.extend(Path(str(p) + ".lock") for p in _scan_json_files(LEDGER_ROOT).values())
if CKPT_ROOT and CKPT_ROOT.is_dir():
    lock_paths.extend(Path(str(p) + ".lock") for p in _scan_json_files(CKPT_ROOT).values())

if CMD == "verify-live-common-cut":
    with contextlib.ExitStack() as stack:
        for lp in sorted(set(lock_paths)):
            fh = stack.enter_context(open(lp, "a+"))
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        j = _load_journal()
        if j and j.get("state") not in ("COMPLETED", "RECOVERED_CLEAN"):
            _hold("INTERRUPTED_RESTORE_JOURNAL_PRESENT", f"incomplete restore journal at stage={j.get('stage')}; run recover-common-cut")
        if _drain_path().exists():
            _hold("MAINTENANCE_DRAIN_ACTIVE", "maintenance drain marker still active; service not ready")
        live_proof = _read_db_state_proof(DB_PATH)
        anchor = _load_anchor(required=True, hmac_key=HMAC_KEY)
        _check_db_not_regressed(anchor["db_state_proof"], live_proof, "anchor")
        ledgers_by_ns, ckpts_by_ns = _collect_live_stores()
        paired = _verify_live_parity(ledgers_by_ns, ckpts_by_ns, anchor, allow_missing_for_recovery=False)
    print(json.dumps({
        "action": "verify-live-common-cut",
        "status": "OK",
        "namespaces_verified": sorted(paired.keys()),
        "db_state_proof": live_proof,
        "anchor_path": str(ANCHOR_PATH),
        "anchor_seq": anchor["anchor_seq"],
    }, indent=2))
    raise SystemExit(0)

if CMD == "backup-common-cut":
    if not os.path.isfile(DB_PATH):
        _hold("LIVE_DB_MISSING", f"source DB not found: {DB_PATH}")
    if not LEDGER_ROOT.is_dir() or not CKPT_ROOT.is_dir():
        _hold("LIVE_STORE_DIR_MISSING", "--ledger-dir and --checkpoint-dir must both exist")

    drain_file = _drain_path()
    drain_created = False
    try:
        # 1. Signal coordinated runtime drain BEFORE waiting on exclusive flock(LOCK_EX)
        _atomic_write_json(drain_file, {"action": CMD, "state": "DRAINING", "started_at_utc": TS})
        drain_created = True

        with contextlib.ExitStack() as stack:
            for lp in sorted(set(lock_paths)):
                fh = stack.enter_context(open(lp, "a+"))
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX)

            j = _load_journal()
            if j and j.get("state") not in ("COMPLETED", "RECOVERED_CLEAN"):
                _hold("INTERRUPTED_RESTORE_JOURNAL_PRESENT", f"cannot cut backup while restore journal is IN_PROGRESS (stage={j.get('stage')})")

            # 2. Drain active SQLite writers: WAL checkpoint + exclusive BEGIN IMMEDIATE write lock
            drain_conn = sqlite3.connect(DB_PATH, timeout=30.0, isolation_level=None)
            try:
                drain_conn.execute("PRAGMA busy_timeout=30000")
                drain_conn.execute("PRAGMA wal_checkpoint(FULL)")
                drain_conn.execute("BEGIN IMMEDIATE")

                live_proof = _read_db_state_proof(DB_PATH)
                anchor = _load_anchor(required=False, hmac_key=HMAC_KEY)
                if anchor is not None:
                    _check_db_not_regressed(anchor["db_state_proof"], live_proof, "anchor")
                ledgers_by_ns, ckpts_by_ns = _collect_live_stores()
                paired = _verify_live_parity(ledgers_by_ns, ckpts_by_ns, anchor, allow_missing_for_recovery=False)

                tmp_cut = Path(f"{BUNDLE_DIR}.partial.{secrets.token_hex(4)}")
                (tmp_cut / "ledgers").mkdir(parents=True, mode=0o700)
                (tmp_cut / "checkpoints").mkdir(parents=True, mode=0o700)

                db_dst = tmp_cut / "gmaf_ops.sqlite3"
                ro_src = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=30.0)
                dst_conn = sqlite3.connect(str(db_dst))
                try:
                    ro_src.backup(dst_conn)
                    dst_conn.commit()
                    if dst_conn.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                        _hold("DB_BACKUP_INTEGRITY_FAILED", "backup DB integrity_check failed")
                finally:
                    dst_conn.close()
                    ro_src.close()
                os.chmod(db_dst, 0o600)

                # Verify backed-up DB proof matches live proof bit-for-bit (zero concurrent writer drift!)
                bak_proof = _read_db_state_proof(str(db_dst))
                if bak_proof != live_proof:
                    _hold("COMMON_CUT_DRIFT_DURING_CUT", "DB state drifted during writer-drain cut")

                stores_manifest = []
                new_anchor_stores = dict((anchor.get("stores") or {}) if anchor else {})
                for ns in sorted(paired.keys()):
                    lm = paired[ns]["ledger"]
                    cm = paired[ns]["checkpoint"]
                    l_bytes = Path(lm["path"]).read_bytes()
                    c_bytes = Path(cm["path"]).read_bytes()
                    l_sha = hashlib.sha256(l_bytes).hexdigest()
                    c_sha = hashlib.sha256(c_bytes).hexdigest()
                    if l_sha != lm["file_sha256"] or c_sha != cm["file_sha256"]:
                        _hold("COMMON_CUT_DRIFT_DURING_CUT", f"store mutated during writer-drain cut for {ns}")
                    _atomic_write_bytes(tmp_cut / "ledgers" / lm["rel"], l_bytes)
                    _atomic_write_bytes(tmp_cut / "checkpoints" / cm["rel"], c_bytes)
                    stores_manifest.append({
                        "replay_namespace": ns,
                        "consumer_config_sha256": lm["consumer_config_sha256"],
                        "epoch": int(lm["epoch"]),
                        "seq": int(lm["seq"]),
                        "consumed_head_hash": lm["consumed_head_hash"],
                        "ledger_rel": lm["rel"],
                        "ledger_sha256": l_sha,
                        "checkpoint_rel": cm["rel"],
                        "checkpoint_sha256": c_sha,
                    })
                    new_anchor_stores[ns] = {
                        "replay_namespace": ns,
                        "consumer_config_sha256": lm["consumer_config_sha256"],
                        "epoch": int(lm["epoch"]),
                        "seq": int(lm["seq"]),
                        "consumed_head_hash": lm["consumed_head_hash"],
                        "ledger_sha256": l_sha,
                    }

                db_sha = hashlib.sha256(db_dst.read_bytes()).hexdigest()
                manifest = {
                    "schema_version": "gmaf-common-cut-backup-v3",
                    "created_at_utc": TS,
                    "writer_drained": True,
                    "db_file": "gmaf_ops.sqlite3",
                    "db_sha256": db_sha,
                    "db_state_proof": bak_proof,
                    "stores": stores_manifest,
                }
                man_sha = _atomic_write_json(tmp_cut / "common_cut_manifest.json", manifest)
                _atomic_write_bytes(
                    tmp_cut / "common_cut_manifest.json.sha256",
                    f"{man_sha}  common_cut_manifest.json\n".encode("utf-8"),
                )
                os.chmod(tmp_cut, 0o700)
                os.replace(tmp_cut, BUNDLE_DIR)

                prev_seq = int(anchor["anchor_seq"]) if anchor else 0
                prev_sha = str(anchor["anchor_sha256"]) if anchor else "GENESIS"
                new_anchor_body = {
                    "schema_version": "gmaf-anti-rollback-anchor-v2",
                    "anchor_seq": prev_seq + 1,
                    "prev_anchor_sha256": prev_sha,
                    "updated_at_utc": TS,
                    "db_state_proof": bak_proof,
                    "stores": new_anchor_stores,
                }
                signed_anchor = _sign_anchor(new_anchor_body, HMAC_KEY)
                _atomic_write_json(ANCHOR_PATH, signed_anchor)
            finally:
                try:
                    drain_conn.execute("ROLLBACK")
                except Exception:
                    pass
                drain_conn.close()
    finally:
        # Remove drain marker only if no incomplete restore journal exists
        if drain_created and drain_file.exists():
            jp = _journal_path()
            keep_drain = False
            if jp.is_file():
                try:
                    jd = json.loads(jp.read_text(encoding="utf-8"))
                    if jd.get("state") not in ("COMPLETED", "RECOVERED_CLEAN"):
                        keep_drain = True
                except Exception:
                    keep_drain = True
            if not keep_drain:
                try:
                    os.unlink(drain_file)
                except OSError:
                    pass

    print(json.dumps({
        "action": "backup-common-cut",
        "status": "OK",
        "bundle_dir": str(BUNDLE_DIR),
        "manifest_sha256": man_sha,
        "db_sha256": db_sha,
        "db_state_proof": bak_proof,
        "writer_drained": True,
        "anchor_path": str(ANCHOR_PATH),
        "anchor_seq": signed_anchor["anchor_seq"],
        "stores_count": len(stores_manifest),
    }, indent=2))
    raise SystemExit(0)

if CMD in ("restore-common-cut", "recover-common-cut"):
    is_recovery = (CMD == "recover-common-cut")
    man, man_sha = _verify_bundle(BUNDLE_DIR)
    LEDGER_ROOT.mkdir(parents=True, exist_ok=True)
    CKPT_ROOT.mkdir(parents=True, exist_ok=True)
    for st in man["stores"]:
        lt = LEDGER_ROOT / st["ledger_rel"]
        ct = CKPT_ROOT / st["checkpoint_rel"]
        lt.parent.mkdir(parents=True, exist_ok=True)
        ct.parent.mkdir(parents=True, exist_ok=True)
        lock_paths.append(Path(str(ct) + ".lock"))
        lock_paths.append(Path(str(lt) + ".lock"))

    drain_file = _drain_path()
    keep_drain_on_exit = False
    _atomic_write_json(drain_file, {"action": CMD, "state": "DRAINING", "started_at_utc": TS})

    try:
        with contextlib.ExitStack() as stack:
            for lp in sorted(set(lock_paths)):
                fh = stack.enter_context(open(lp, "a+"))
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX)

            j = _load_journal()
            if not is_recovery and j and j.get("state") not in ("COMPLETED", "RECOVERED_CLEAN"):
                keep_drain_on_exit = True
                _hold(
                    "INTERRUPTED_RESTORE_JOURNAL_PRESENT",
                    f"prior restore interrupted at stage={j.get('stage')}; run recover-common-cut for controlled recovery",
                )

            # Anchor MUST exist and pass integrity/HMAC checks on restore/recovery!
            anchor = _load_anchor(required=True, hmac_key=HMAC_KEY)
            ledgers_by_ns, ckpts_by_ns = _collect_live_stores()

            if not is_recovery:
                _verify_live_parity(ledgers_by_ns, ckpts_by_ns, anchor, allow_missing_for_recovery=False)

            # ANTI-ROLLBACK CHECKS AGAINST ALL 3 SOURCES: live ledger, live checkpoint, AND independent anchor!
            bak_by_ns = {st["replay_namespace"]: st for st in man["stores"]}
            all_known_ns = sorted(
                set(bak_by_ns.keys())
                | set(ledgers_by_ns.keys())
                | set(ckpts_by_ns.keys())
                | set((anchor.get("stores") or {}).keys())
            )
            for ns in all_known_ns:
                if ns not in bak_by_ns:
                    _hold("COMMON_CUT_NAMESPACE_DROPPED", f"candidate backup omits existing/anchored namespace {ns}")
                st = bak_by_ns[ns]
                if ns in ledgers_by_ns:
                    _check_store_not_regressed(ledgers_by_ns[ns], st, f"live_ledger[{ns}]")
                if ns in ckpts_by_ns:
                    _check_store_not_regressed(ckpts_by_ns[ns], st, f"live_checkpoint[{ns}]")
                if ns in (anchor.get("stores") or {}):
                    _check_store_not_regressed(anchor["stores"][ns], st, f"independent_anchor[{ns}]")

            # Transactional DB Business-State Anti-Rollback Check against BOTH live DB AND independent anchor!
            bak_proof = _validate_db_proof_dict(man["db_state_proof"], "bundle")
            _check_db_not_regressed(anchor["db_state_proof"], bak_proof, "independent_anchor")
            if os.path.isfile(DB_PATH):
                live_proof = _read_db_state_proof(DB_PATH)
                _check_db_not_regressed(live_proof, bak_proof, "live_db")

            # Preserve complete pre-restore snapshot (DB + surviving ledgers + surviving checkpoints) atomically
            pre_dir = Path(f"{DB_PATH}.pre_restore_{TS}_{secrets.token_hex(3)}")
            pre_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
            pre_db = None
            if os.path.isfile(DB_PATH):
                pre_db = str(pre_dir / "gmaf_ops.pre_restore.sqlite3")
                tmp_pre = f"{pre_db}.partial.{secrets.token_hex(4)}"
                s_cur = sqlite3.connect(DB_PATH, timeout=30.0)
                d_pre = sqlite3.connect(tmp_pre)
                try:
                    s_cur.backup(d_pre)
                    d_pre.commit()
                finally:
                    d_pre.close()
                    s_cur.close()
                os.chmod(tmp_pre, 0o600)
                os.replace(tmp_pre, pre_db)
            for ns, lm in ledgers_by_ns.items():
                _atomic_write_bytes(pre_dir / "ledgers" / lm["rel"], Path(lm["path"]).read_bytes())
            for ns, cm in ckpts_by_ns.items():
                _atomic_write_bytes(pre_dir / "checkpoints" / cm["rel"], Path(cm["path"]).read_bytes())

            crash_stage = os.environ.get("GMAF_TEST_CRASH_AFTER_STAGE", "").strip()
            journal_doc = {
                "schema_version": "gmaf-common-cut-restore-journal-v2",
                "action": CMD,
                "state": "IN_PROGRESS",
                "stage": "INIT",
                "bundle_dir": str(BUNDLE_DIR),
                "manifest_sha256": man_sha,
                "pre_restore_snapshot_dir": str(pre_dir),
                "pre_restore_db_snapshot": pre_db,
                "started_at_utc": TS,
            }
            keep_drain_on_exit = True
            _atomic_write_json(_journal_path(), journal_doc)

            # Write 1: Checkpoints
            for st in man["stores"]:
                c_src = BUNDLE_DIR / "checkpoints" / st["checkpoint_rel"]
                c_dst = CKPT_ROOT / st["checkpoint_rel"]
                _atomic_write_bytes(c_dst, c_src.read_bytes())
            journal_doc["stage"] = "CHECKPOINTS_WRITTEN"
            _atomic_write_json(_journal_path(), journal_doc)
            if crash_stage == "CHECKPOINTS_WRITTEN":
                raise SystemExit(99)

            # Write 2: Ledgers
            for st in man["stores"]:
                l_src = BUNDLE_DIR / "ledgers" / st["ledger_rel"]
                l_dst = LEDGER_ROOT / st["ledger_rel"]
                _atomic_write_bytes(l_dst, l_src.read_bytes())
            journal_doc["stage"] = "LEDGERS_WRITTEN"
            _atomic_write_json(_journal_path(), journal_doc)
            if crash_stage == "LEDGERS_WRITTEN":
                raise SystemExit(99)

            # Write 3: SQLite DB (WAL-drained + exclusive write)
            db_src = BUNDLE_DIR / man["db_file"]
            s_bak = sqlite3.connect(f"file:{db_src}?mode=ro", uri=True)
            d_live = sqlite3.connect(DB_PATH, timeout=30.0)
            try:
                s_bak.backup(d_live)
                d_live.commit()
                if d_live.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                    _hold("POST_RESTORE_DB_INTEGRITY_FAILED", "post-restore DB integrity_check failed")
            finally:
                d_live.close()
                s_bak.close()
            journal_doc["stage"] = "DB_WRITTEN"
            _atomic_write_json(_journal_path(), journal_doc)
            if crash_stage == "DB_WRITTEN":
                raise SystemExit(99)

            # Write 4: Monotonic tamper-evident anchor update
            new_anchor_stores = dict(anchor.get("stores") or {})
            for st in man["stores"]:
                new_anchor_stores[st["replay_namespace"]] = {
                    "replay_namespace": st["replay_namespace"],
                    "consumer_config_sha256": st["consumer_config_sha256"],
                    "epoch": int(st.get("epoch", 1)),
                    "seq": int(st["seq"]),
                    "consumed_head_hash": st["consumed_head_hash"],
                    "ledger_sha256": st["ledger_sha256"],
                }
            post_proof = _read_db_state_proof(DB_PATH)
            if post_proof != bak_proof:
                _hold("POST_RESTORE_DB_READBACK_MISMATCH", "post-restore DB state proof does not match bundle")
            new_anchor_body = {
                "schema_version": "gmaf-anti-rollback-anchor-v2",
                "anchor_seq": int(anchor["anchor_seq"]) + 1,
                "prev_anchor_sha256": str(anchor["anchor_sha256"]),
                "updated_at_utc": TS,
                "db_state_proof": post_proof,
                "stores": new_anchor_stores,
            }
            signed_anchor = _sign_anchor(new_anchor_body, HMAC_KEY)
            _atomic_write_json(ANCHOR_PATH, signed_anchor)

            # Strict post-action readback of DB + ledgers + checkpoints + anchor BEFORE reopening service!
            reloaded_anchor = _load_anchor(required=True, hmac_key=HMAC_KEY)
            post_l, post_c = _collect_live_stores()
            _verify_live_parity(post_l, post_c, reloaded_anchor, allow_missing_for_recovery=False)
            _check_db_not_regressed(reloaded_anchor["db_state_proof"], _read_db_state_proof(DB_PATH), "post_anchor")

            journal_doc["state"] = "RECOVERED_CLEAN" if is_recovery else "COMPLETED"
            journal_doc["stage"] = "COMMITTED"
            journal_doc["finished_at_utc"] = TS
            _atomic_write_json(_journal_path(), journal_doc)
            keep_drain_on_exit = False
    finally:
        # Remove maintenance drain ONLY when post-action readback succeeded & journal is complete!
        if not keep_drain_on_exit and drain_file.exists():
            try:
                os.unlink(drain_file)
            except OSError:
                pass

    print(json.dumps({
        "action": CMD,
        "status": "OK",
        "db_path": DB_PATH,
        "restored_from": str(BUNDLE_DIR),
        "pre_restore_snapshot_dir": str(pre_dir),
        "pre_restore_db_snapshot": pre_db,
        "stores_restored": len(man["stores"]),
        "db_state_proof": post_proof,
        "anchor_path": str(ANCHOR_PATH),
        "anchor_seq": signed_anchor["anchor_seq"],
        "journal_state": journal_doc["state"],
        "post_readback_verified": True,
    }, indent=2))
    raise SystemExit(0)
PY
    ;;

  *)
    echo "Usage: $0 {backup|verify|restore|backup-common-cut|verify-common-cut|verify-live-common-cut|restore-common-cut|recover-common-cut} [OPTIONS]" >&2
    exit 2
    ;;
esac
