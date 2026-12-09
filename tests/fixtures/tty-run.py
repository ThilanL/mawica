#!/usr/bin/env python3
# Test helper: runs a command under a pseudo-terminal (prod.sh asks for the alert address only interactively) and types $TTY_INPUT
# followed by Enter. Prints everything the command wrote; exits with its exit code. Used only by tests/production-readiness.test.ts.
import os
import pty
import sys

pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
os.write(fd, (os.environ.get("TTY_INPUT", "") + "\n").encode())
out = b""
while True:
    try:
        chunk = os.read(fd, 65536)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
_, status = os.waitpid(pid, 0)
sys.stdout.write(out.decode("utf-8", "replace").replace("\r\n", "\n"))
sys.exit(os.waitstatus_to_exitcode(status))
