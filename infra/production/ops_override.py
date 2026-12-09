"""Execution override for ONE run of caj-mawica-prd-ops (used by prod.sh run_ops).

stdin: the job's container definition (`az containerapp job show --query properties.template.containers[0] -o json`).
argv:  <@b64 argument> [<image digest ref, or empty to keep the job's image>]
stdout: a JobExecutionTemplate ({"containers": [...]}) for `az containerapp job start --yaml`.

An execution override replaces the whole container, so the job's command, env (Key Vault secretRefs) and resources are copied and
only args (and the image, for an explicit tag) change. Refuses anything that is not the operator CLI on a mawica/jobs digest.
"""
import json
import re
import sys

COMMAND = ["node_modules/.bin/tsx", "--conditions=react-server", "scripts/ops.mts"]
IMAGE = re.compile(r"^[a-z0-9]+\.azurecr\.io/mawica/jobs@sha256:[0-9a-f]{64}$")
B64 = re.compile(r"^@b64:[A-Za-z0-9_-]{1,4000}$")


def fail(msg):
    print(f"ops_override: {msg}", file=sys.stderr)
    sys.exit(1)


def main():
    if len(sys.argv) not in (2, 3):
        fail("usage")
    arg, image = sys.argv[1], (sys.argv[2] if len(sys.argv) == 3 else "")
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
    out = {"name": "ops", "image": image, "command": COMMAND, "args": [arg], "env": env}
    res = {k: v for k, v in (c.get("resources") or {}).items() if k in ("cpu", "memory") and v not in (None, "")}
    if res:
        out["resources"] = res
    print(json.dumps({"containers": [out]}))


main()
