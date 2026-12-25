"""One web revision copied from another, for prod.sh. Standard library only; run with python3 -I.

Why not `az containerapp revision copy --from-revision X --set-env-vars ...`: with --set-env-vars the Azure CLI (2.89.1) takes the container
from the NEWEST revision instead of X (azure/cli/command_modules/containerapp/custom.py, "Containers"). On 25 December 2026 that built a copy of an
unpromoted revision. So the source revision's own template is sent, and the result is compared with it before it may serve anyone.

  body  <template.json> <suffix> NAME=value ...    prints the PATCH body
  check <from.json> <new.json> NAME=value ...      exit 0 only if new = from + exactly these settings
Templates hold secret NAMES (secretRef) only, never values.
"""
import json
import sys


def settings(pairs):
    out = {}
    for p in pairs:
        name, sep, value = p.partition("=")
        if not sep or not name:
            sys.exit("STOP: settings must be NAME=value")
        out[name] = value
    return out


def web(template):
    containers = template.get("containers") or []
    if len(containers) != 1:
        sys.exit("STOP: expected exactly one container in the web revision")
    return containers[0]


def env_of(container):
    return {e["name"]: (e.get("secretRef") or "", "" if e.get("secretRef") else e.get("value") or "") for e in container.get("env") or []}


def bare(v):
    """Without empty fields: Azure returns some of them only on some calls."""
    if isinstance(v, dict):
        return {k: bare(x) for k, x in v.items() if x not in (None, "", [], {}) and k not in ("env", "revisionSuffix")}
    return [bare(x) for x in v] if isinstance(v, list) else v


def main(argv):
    if len(argv) < 3 or argv[0] not in ("body", "check"):
        sys.exit("STOP: usage: revision_copy.py body|check ...")
    with open(argv[1]) as f:
        source = json.load(f)
    change = settings(argv[3:])
    env = env_of(web(source))
    if any(env.get(n, ("", ""))[0] for n in change):
        sys.exit("STOP: a secret setting cannot be replaced by a plain value")
    if argv[0] == "body":
        c = web(source)
        c["env"] = [e for e in c.get("env") or [] if e["name"] not in change] + [{"name": n, "value": v} for n, v in change.items()]
        for e in c["env"]:
            if e.get("secretRef"):
                e.pop("value", None)
        source["revisionSuffix"] = argv[2]
        print(json.dumps({"properties": {"template": source}}))
        return
    with open(argv[2]) as f:
        new = json.load(f)
    want = {**env, **{n: ("", v) for n, v in change.items()}}
    got = env_of(web(new))
    wrong = sorted(n for n in set(want) | set(got) if want.get(n) != got.get(n))
    if wrong:
        sys.exit("STOP: the new revision's settings differ from the source revision: " + ", ".join(wrong))
    if bare(source) != bare(new):
        sys.exit("STOP: the new revision's image, resources, probes or scale differ from the source revision")


main(sys.argv[1:])
