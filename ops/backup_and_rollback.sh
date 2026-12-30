#!/usr/bin/env bash
set -euo pipefail

# Online SQLite WAL + Common-Cut (DB + Ledgers + Checkpoints + Independent Anti-Rollback Anchor)
# Backup, Verify, Live Audit, Atomic Restore & Crash-Safe Controlled Recovery Utility.
# Uses Python stdlib sqlite3.Connection.backup(), writer drain (BEGIN IMMEDIATE + WAL checkpoint),
# sorted exclusive flock() across DB drain / anchor / checkpoints / ledgers, and an atomic
# crash-recovery journal across the 3-store restore sequence.
# Never performs destructive recursive deletes; pre-restore snapshots are preserved atomically.
# ANTI-REPLAY LAW: Neither DB nor nonce stores may EVER roll back behind live ledger,
# live checkpoint, or the independent anti-rollback anchor.
#
# Usage:
#   ./ops/backup_and_rollback.sh backup                 --db PATH --out-dir DIR
#   ./ops/backup_and_rollback.sh verify                 --backup FILE
#   ./ops/backup_and_rollback.sh restore                --db PATH --backup FILE
#   ./ops/backup_and_rollback.sh backup-common-cut      --db PATH --ledger-dir DIR --checkpoint-dir DIR --out-dir DIR [--anchor-file PATH]
#   ./ops/backup_and_rollback.sh verify-common-cut      --bundle-dir DIR
#   ./ops/backup_and_rollback.sh verify-live-common-cut --db PATH --ledger-dir DIR --checkpoint-dir DIR [--anchor-file PATH]
#   ./ops/backup_and_rollback.sh restore-common-cut     --db PATH --ledger-dir DIR --checkpoint-dir DIR --bundle-dir DIR [--anchor-file PATH]
#   ./ops/backup_and_rollback.sh recover-common-cut     --db PATH --ledger-dir DIR --checkpoint-dir DIR --bundle-dir DIR [--anchor-file PATH]

CMD="${1:-}"
shift || true

DB_PATH=""
OUT_DIR=""
BACKUP_PATH=""
LEDGER_DIR=""
CHECKPOINT_DIR=""
BUNDLE_DIR=""
ANCHOR_FILE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --db) DB_PATH="${2:-}"; shift 2 ;;
    --out-dir) OUT_DIR="${2:-}"; shift 2 ;;
    --backup) BACKUP_PATH="${2:-}"; shift 2 ;;
    --ledger-dir) LEDGER_DIR="${2:-}"; shift 2 ;;
    --checkpoint-dir) CHECKPOINT_DIR="${2:-}"; shift 2 ;;
    --bundle-dir) BUNDLE_DIR="${2:-}"; shift 2 ;;
    --anchor-file) ANCHOR_FILE="${2:-}"; shift 2 ;;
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

    python3 -B - "${CMD}" "${DB_PATH}" "${LEDGER_DIR}" "${CHECKPOINT_DIR}" "${BUNDLE_DIR}" "${EFF_ANCHOR}" "${TS}" <<'PY'
import contextlib, fcntl, hashlib, json, os, re, secrets, sqlite3, sys
from pathlib import Path

CMD = sys.argv[1]
DB_PATH = os.path.abspath(sys.argv[2]) if sys.argv[2] else ""
LEDGER_ROOT = Path(os.path.abspath(sys.argv[3])) if sys.argv[3] else None
CKPT_ROOT = Path(os.path.abspath(sys.argv[4])) if sys.argv[4] else None
BUNDLE_DIR = Path(os.path.abspath(sys.argv[5])) if sys.argv[5] else None
ANCHOR_PATH = Path(os.path.abspath(sys.argv[6])) if sys.argv[6] else None
TS = sys.argv[7]

_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_WATERMARK_TABLES = ("jobs", "job_publications", "usage_events", "audit_events")


def _hold(code: str, msg: str) -> None:
    print(json.dumps({"action": CMD, "status": "HOLD", "code": code, "message": msg}, indent=2), file=sys.stderr)
    raise SystemExit(2)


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
    return meta, raw, hashlib.sha256(raw).hexdigest()


def _read_db_watermark(db_file: str) -> dict[str, int]:
    wm = {f"{t}_count": 0 for t in _WATERMARK_TABLES}
    if not db_file or not os.path.isfile(db_file):
        return wm
    conn = sqlite3.connect(f"file:{db_file}?mode=ro", uri=True, timeout=30.0)
    try:
        chk = conn.execute("PRAGMA integrity_check").fetchone()[0]
        if chk != "ok":
            _hold("DB_INTEGRITY_FAILED", f"SQLite integrity_check failed on {db_file}: {chk}")
        tabs = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        for t in _WATERMARK_TABLES:
            if t in tabs:
                wm[f"{t}_count"] = int(conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0])
    finally:
        conn.close()
    return wm


def _max_watermark(a: dict[str, int], b: dict[str, int]) -> dict[str, int]:
    keys = set(a.keys()) | set(b.keys())
    return {k: max(int(a.get(k, 0)), int(b.get(k, 0))) for k in sorted(keys)}


def _check_db_not_regressed(ref_wm: dict[str, int], cand_wm: dict[str, int], ref_label: str) -> None:
    for k in sorted(set(ref_wm.keys()) | set(cand_wm.keys())):
        rv = int(ref_wm.get(k, 0))
        cv = int(cand_wm.get(k, 0))
        if rv > cv:
            _hold(
                "DB_ROLLBACK_FORBIDDEN_BY_COMMON_CUT",
                f"{ref_label} DB watermark {k}={rv} is ahead of candidate backup ({cv}); refusing DB rollback",
            )


def _check_store_not_regressed(ref: dict, cand: dict, ref_label: str) -> None:
    ns = cand["replay_namespace"]
    if ref["replay_namespace"] != ns or ref["consumer_config_sha256"] != cand["consumer_config_sha256"]:
        _hold(
            "CONSUMER_CONFIG_OR_NAMESPACE_MISMATCH",
            f"{ref_label} namespace/config mismatch for {ns}",
        )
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


def _load_anchor() -> dict:
    if not ANCHOR_PATH or not ANCHOR_PATH.is_file():
        return {"schema_version": "gmaf-anti-rollback-anchor-v1", "stores": {}, "db_watermark": {}}
    try:
        doc = json.loads(ANCHOR_PATH.read_text(encoding="utf-8"))
    except Exception as exc:
        _hold("ANCHOR_CORRUPTED", f"anti-rollback anchor corrupted: {type(exc).__name__}")
    if not isinstance(doc, dict) or doc.get("schema_version") != "gmaf-anti-rollback-anchor-v1":
        _hold("ANCHOR_CORRUPTED", "anti-rollback anchor schema invalid")
    stores = doc.get("stores")
    if not isinstance(stores, dict):
        _hold("ANCHOR_CORRUPTED", "anti-rollback anchor stores map invalid")
    for ns, meta in stores.items():
        m = _validate_store_doc(meta, "anchor", ns)
        if m["replay_namespace"] != ns:
            _hold("ANCHOR_CORRUPTED", f"anchor key {ns} != replay_namespace")
    return doc


def _journal_path() -> Path:
    return Path(f"{DB_PATH}.restore_journal.json")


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
    if man.get("schema_version") not in ("gmaf-common-cut-backup-v1", "gmaf-common-cut-backup-v2"):
        _hold("COMMON_CUT_SCHEMA_INVALID", "unsupported common-cut manifest schema")
    db_file = bdir / man["db_file"]
    if not db_file.is_file() or hashlib.sha256(db_file.read_bytes()).hexdigest() != man["db_sha256"]:
        _hold("COMMON_CUT_DB_SHA256_MISMATCH", "bundle DB SHA-256 mismatch")
    actual_wm = _read_db_watermark(str(db_file))
    if isinstance(man.get("db_watermark"), dict):
        for k, v in man["db_watermark"].items():
            if int(actual_wm.get(k, 0)) != int(v):
                _hold("COMMON_CUT_DB_WATERMARK_MISMATCH", f"bundle DB watermark mismatch on {k}")
    else:
        man["db_watermark"] = actual_wm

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
        if c_meta["ledger_sha256"] is not None and c_meta["ledger_sha256"] != l_sha:
            _hold("COMMON_CUT_CHECKPOINT_LEDGER_SHA_MISMATCH", f"checkpoint ledger_sha256 mismatch for {st['replay_namespace']}")
    return man, actual_man_sha


def _collect_live_stores(expected_manifest: dict | None = None) -> tuple[dict[str, dict], dict[str, dict]]:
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
    anchor: dict,
    *,
    allow_missing_for_recovery: bool = False,
) -> dict[str, dict]:
    all_ns = sorted(set(ledgers_by_ns.keys()) | set(ckpts_by_ns.keys()) | set((anchor.get("stores") or {}).keys()))
    if not all_ns and not allow_missing_for_recovery:
        _hold("COMMON_CUT_NO_LIVE_STORES", "no live ledgers or checkpoints found")
    paired: dict[str, dict] = {}
    for ns in all_ns:
        lm = ledgers_by_ns.get(ns)
        cm = ckpts_by_ns.get(ns)
        am = (anchor.get("stores") or {}).get(ns)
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
            if cm["ledger_sha256"] is not None and cm["ledger_sha256"] != lm["file_sha256"]:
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
        "db_watermark": man.get("db_watermark", {}),
    }, indent=2))
    raise SystemExit(0)

# Shared sorted exclusive lock list across DB drain lock, anchor lock, checkpoint locks & ledger locks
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
        if j and j.get("state") == "IN_PROGRESS":
            _hold("INTERRUPTED_RESTORE_JOURNAL_PRESENT", f"incomplete restore journal at stage={j.get('stage')}; run recover-common-cut")
        if not os.path.isfile(DB_PATH):
            _hold("LIVE_DB_MISSING", f"live DB missing: {DB_PATH}")
        live_wm = _read_db_watermark(DB_PATH)
        anchor = _load_anchor()
        _check_db_not_regressed(anchor.get("db_watermark") or {}, live_wm, "anchor")
        ledgers_by_ns, ckpts_by_ns = _collect_live_stores()
        paired = _verify_live_parity(ledgers_by_ns, ckpts_by_ns, anchor, allow_missing_for_recovery=False)
    print(json.dumps({
        "action": "verify-live-common-cut",
        "status": "OK",
        "namespaces_verified": sorted(paired.keys()),
        "db_watermark": live_wm,
        "anchor_path": str(ANCHOR_PATH),
    }, indent=2))
    raise SystemExit(0)

if CMD == "backup-common-cut":
    if not os.path.isfile(DB_PATH):
        _hold("LIVE_DB_MISSING", f"source DB not found: {DB_PATH}")
    if not LEDGER_ROOT.is_dir() or not CKPT_ROOT.is_dir():
        _hold("LIVE_STORE_DIR_MISSING", "--ledger-dir and --checkpoint-dir must both exist")

    with contextlib.ExitStack() as stack:
        for lp in sorted(set(lock_paths)):
            fh = stack.enter_context(open(lp, "a+"))
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)

        j = _load_journal()
        if j and j.get("state") == "IN_PROGRESS":
            _hold("INTERRUPTED_RESTORE_JOURNAL_PRESENT", f"cannot cut backup while restore journal is IN_PROGRESS (stage={j.get('stage')})")

        # Drain active SQLite writers: WAL checkpoint + exclusive BEGIN IMMEDIATE write-lock connection
        drain_conn = sqlite3.connect(DB_PATH, timeout=30.0, isolation_level=None)
        try:
            drain_conn.execute("PRAGMA busy_timeout=30000")
            drain_conn.execute("PRAGMA wal_checkpoint(FULL)")
            drain_conn.execute("BEGIN IMMEDIATE")

            live_wm = _read_db_watermark(DB_PATH)
            anchor = _load_anchor()
            _check_db_not_regressed(anchor.get("db_watermark") or {}, live_wm, "anchor")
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

            stores_manifest = []
            new_anchor_stores = dict(anchor.get("stores") or {})
            for ns in sorted(paired.keys()):
                lm = paired[ns]["ledger"]
                cm = paired[ns]["checkpoint"]
                l_src = Path(lm["path"])
                c_src = Path(cm["path"])
                l_bytes = l_src.read_bytes()
                c_bytes = c_src.read_bytes()
                l_sha = hashlib.sha256(l_bytes).hexdigest()
                c_sha = hashlib.sha256(c_bytes).hexdigest()
                if l_sha != lm["file_sha256"] or c_sha != cm["file_sha256"]:
                    _hold("COMMON_CUT_DRIFT_DURING_CUT", f"store mutated during writer-drain cut for {ns}")
                _atomic_write_bytes(tmp_cut / "ledgers" / lm["rel"], l_bytes)
                _atomic_write_bytes(tmp_cut / "checkpoints" / cm["rel"], c_bytes)
                st_entry = {
                    "replay_namespace": ns,
                    "consumer_config_sha256": lm["consumer_config_sha256"],
                    "epoch": int(lm["epoch"]),
                    "seq": int(lm["seq"]),
                    "consumed_head_hash": lm["consumed_head_hash"],
                    "ledger_rel": lm["rel"],
                    "ledger_sha256": l_sha,
                    "checkpoint_rel": cm["rel"],
                    "checkpoint_sha256": c_sha,
                }
                stores_manifest.append(st_entry)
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
                "schema_version": "gmaf-common-cut-backup-v2",
                "created_at_utc": TS,
                "writer_drained": True,
                "db_file": "gmaf_ops.sqlite3",
                "db_sha256": db_sha,
                "db_watermark": live_wm,
                "stores": stores_manifest,
            }
            man_sha = _atomic_write_json(tmp_cut / "common_cut_manifest.json", manifest)
            _atomic_write_bytes(
                tmp_cut / "common_cut_manifest.json.sha256",
                f"{man_sha}  common_cut_manifest.json\n".encode("utf-8"),
            )
            os.chmod(tmp_cut, 0o700)
            os.replace(tmp_cut, BUNDLE_DIR)

            new_anchor = {
                "schema_version": "gmaf-anti-rollback-anchor-v1",
                "updated_at_utc": TS,
                "db_watermark": _max_watermark(anchor.get("db_watermark") or {}, live_wm),
                "stores": new_anchor_stores,
            }
            _atomic_write_json(ANCHOR_PATH, new_anchor)
        finally:
            try:
                drain_conn.execute("ROLLBACK")
            except Exception:
                pass
            drain_conn.close()

    print(json.dumps({
        "action": "backup-common-cut",
        "status": "OK",
        "bundle_dir": str(BUNDLE_DIR),
        "manifest_sha256": man_sha,
        "db_sha256": db_sha,
        "db_watermark": live_wm,
        "writer_drained": True,
        "anchor_path": str(ANCHOR_PATH),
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

    with contextlib.ExitStack() as stack:
        for lp in sorted(set(lock_paths)):
            fh = stack.enter_context(open(lp, "a+"))
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)

        j = _load_journal()
        if not is_recovery and j and j.get("state") == "IN_PROGRESS":
            _hold(
                "INTERRUPTED_RESTORE_JOURNAL_PRESENT",
                f"prior restore interrupted at stage={j.get('stage')}; run recover-common-cut for controlled recovery",
            )

        anchor = _load_anchor()
        ledgers_by_ns, ckpts_by_ns = _collect_live_stores()

        # Always verify live ledger/checkpoint parity on normal restore; allow missing store ONLY during controlled recovery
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
                _hold(
                    "COMMON_CUT_NAMESPACE_DROPPED",
                    f"candidate backup omits existing/anchored namespace {ns}; refusing restore",
                )
            st = bak_by_ns[ns]
            if ns in ledgers_by_ns:
                _check_store_not_regressed(ledgers_by_ns[ns], st, f"live_ledger[{ns}]")
            if ns in ckpts_by_ns:
                _check_store_not_regressed(ckpts_by_ns[ns], st, f"live_checkpoint[{ns}]")
            if ns in (anchor.get("stores") or {}):
                _check_store_not_regressed(anchor["stores"][ns], st, f"independent_anchor[{ns}]")

        # DB anti-rollback check against BOTH live DB and independent anchor DB watermark!
        bak_wm = man.get("db_watermark") or _read_db_watermark(str(BUNDLE_DIR / man["db_file"]))
        live_wm = _read_db_watermark(DB_PATH) if os.path.isfile(DB_PATH) else {}
        _check_db_not_regressed(live_wm, bak_wm, "live_db")
        _check_db_not_regressed(anchor.get("db_watermark") or {}, bak_wm, "independent_anchor")

        # Preserve pre-restore DB snapshot atomically before mutating anything
        pre_db = None
        if os.path.isfile(DB_PATH):
            pre_db = f"{DB_PATH}.pre_restore_{TS}.sqlite3"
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

        crash_stage = os.environ.get("GMAF_TEST_CRASH_AFTER_STAGE", "").strip()
        journal_doc = {
            "schema_version": "gmaf-common-cut-restore-journal-v1",
            "action": CMD,
            "state": "IN_PROGRESS",
            "stage": "INIT",
            "bundle_dir": str(BUNDLE_DIR),
            "manifest_sha256": man_sha,
            "pre_restore_db_snapshot": pre_db,
            "started_at_utc": TS,
        }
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

        # Write 3: SQLite DB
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

        # Update independent anti-rollback anchor monotonically & finalize journal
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
        post_wm = _read_db_watermark(DB_PATH)
        _atomic_write_json(ANCHOR_PATH, {
            "schema_version": "gmaf-anti-rollback-anchor-v1",
            "updated_at_utc": TS,
            "db_watermark": _max_watermark(anchor.get("db_watermark") or {}, post_wm),
            "stores": new_anchor_stores,
        })

        # Post-restore live parity readback verification
        post_l, post_c = _collect_live_stores()
        _verify_live_parity(post_l, post_c, _load_anchor(), allow_missing_for_recovery=False)

        journal_doc["state"] = "RECOVERED_CLEAN" if is_recovery else "COMPLETED"
        journal_doc["stage"] = "COMMITTED"
        journal_doc["finished_at_utc"] = TS
        _atomic_write_json(_journal_path(), journal_doc)

    print(json.dumps({
        "action": CMD,
        "status": "OK",
        "db_path": DB_PATH,
        "restored_from": str(BUNDLE_DIR),
        "pre_restore_db_snapshot": pre_db,
        "stores_restored": len(man["stores"]),
        "anchor_path": str(ANCHOR_PATH),
        "journal_state": journal_doc["state"],
    }, indent=2))
    raise SystemExit(0)
PY
    ;;

  *)
    echo "Usage: $0 {backup|verify|restore|backup-common-cut|verify-common-cut|verify-live-common-cut|restore-common-cut|recover-common-cut} [OPTIONS]" >&2
    exit 2
    ;;
esac
