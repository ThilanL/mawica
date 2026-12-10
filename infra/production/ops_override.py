"""Execution override for ONE run of caj-mawica-prd-ops (used by prod.sh run_ops).

stdin: the job's container definition (`az containerapp job show --query properties.template.containers[0] -o json`).
argv:  <@b64 argument> [<image digest ref, or empty to keep the job's image> [<restore lock 0|1> [<restore database job secret>]]]
stdout: a JobExecutionTemplate ({"containers": [...]}) for `az containerapp job start --yaml`.

An execution override replaces the whole container, so the job's command, env (Key Vault secretRefs) and resources are copied and
only args (and the image, for an explicit tag) change. Refuses anything that is not the operator CLI on a mawica/jobs digest.
OL-30 restore procedure: lock 1 adds MAWICA_RESTORE_LOCK=1 for this execution only; a restore database secret (a job secret named
database-restore-url, added by the owner) replaces DATABASE_URL's secretRef for this execution only, and is refused without the lock.
P2D billing operations: OPS_OPERATOR_TOKEN (environment, set by `prod.sh billing` from the operator's own `az account get-access-token`)
is added as MAWICA_OPERATOR_TOKEN for this execution only, and only to the billing operator job (its definition carries MAWICA_OPERATORS);
the general operator job never receives a token. The CLI verifies the token itself (src/modules/ops/operator-auth.ts).
"""
import json
import os
import re
import sys

COMMAND = ["node_modules/.bin/tsx", "--conditions=react-server", "scripts/ops.mts"]
IMAGE = re.compile(r"^[a-z0-9]+\.azurecr\.io/mawica/jobs@sha256:[0-9a-f]{64}$")
B64 = re.compile(r"^@b64:[A-Za-z0-9_-]{1,4000}$")
RESTORE_DB_SECRET = "database-restore-url"
JWT = re.compile(r"^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$")


def fail(msg):
    print(f"ops_override: {msg}", file=sys.stderr)
    sys.exit(1)


def main():
    if len(sys.argv) not in (2, 3, 4, 5):
        fail("usage")
    arg, image = sys.argv[1], (sys.argv[2] if len(sys.argv) >= 3 else "")
    lock = sys.argv[3] if len(sys.argv) >= 4 else "0"
    db_secret = sys.argv[4] if len(sys.argv) == 5 else ""
    if lock not in ("0", "1"):
        fail("RESTORE_LOCK must be 0 or 1")
    if db_secret and db_secret != RESTORE_DB_SECRET:
        fail(f"RESTORE_DB_SECRET must be {RESTORE_DB_SECRET}")
    if db_secret and lock != "1":
        fail("RESTORE_DB_SECRET (a restored database) needs RESTORE_LOCK=1")
    if not B64.fullmatch(arg):
        fail("argument is not a single @b64 payload")
    try:
        c = json.load(sys.stdin)
    except ValueError:
        fail("unreadable job definition")
    if not isinstance(c, dict) or c.get("name") != "ops" or c.get("command") != COMMAND:
        fail("the job is not the operator CLI (container ops, command tsx scripts/ops.mts)")
    image = image or c.get("image") or ""
    if not IMAGE.fullmatch(image):
        fail("not a mawica/jobs image pinned by digest")
    env = c.get("env") or []
    if not any(e.get("name") == "MAWICA_DEPLOY_ENV" for e in env):
        fail("the job definition has no MAWICA_DEPLOY_ENV")
    if lock == "1":
        env = [e for e in env if e.get("name") != "MAWICA_RESTORE_LOCK"] + [{"name": "MAWICA_RESTORE_LOCK", "value": "1"}]
    if db_secret:
        if not any(e.get("name") == "DATABASE_URL" for e in env):
            fail("the job definition has no DATABASE_URL")
        env = [{"name": "DATABASE_URL", "secretRef": db_secret} if e.get("name") == "DATABASE_URL" else e for e in env]
    token = os.environ.get("OPS_OPERATOR_TOKEN", "")
    if token:
        if not any(e.get("name") == "MAWICA_OPERATORS" for e in env):
            fail("an operator token is only passed to the billing operator job (MAWICA_OPERATORS)")
        if len(token) > 8000 or not JWT.fullmatch(token):
            fail("OPS_OPERATOR_TOKEN is not an access token")
        env = [e for e in env if e.get("name") != "MAWICA_OPERATOR_TOKEN"] + [{"name": "MAWICA_OPERATOR_TOKEN", "value": token}]
    out = {"name": "ops", "image": image, "command": COMMAND, "args": [arg], "env": env}
    res = {k: v for k, v in (c.get("resources") or {}).items() if k in ("cpu", "memory") and v not in (None, "")}
    if res:
        out["resources"] = res
    print(json.dumps({"containers": [out]}))


main()
