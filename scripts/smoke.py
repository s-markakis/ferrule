#!/usr/bin/env python3
"""End-to-end smoke test: launch the real app and prove the data path works.

Unit tests can't see a broken CSP, a renamed IPC payload, or a webview that
never renders. This does, without a human: the app runs against a throwaway
home directory with a stand-in "shell", a fake telnet server and a virtual serial
cable, all of which
ask the terminal a question (Device Attributes). An answer can only come back
if bytes went backend -> webview -> xterm.js -> backend -> transport.

    python3 scripts/smoke.py src-tauri/target/debug/ferrule
    (Linux, headless:  xvfb-run -a python3 scripts/smoke.py <binary>)

Build the binary with:  npm run tauri build -- --debug --no-bundle
"""
import json
import os
import select
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time

DA_QUERY = b"\x1b[c"
DA_REPLY = b"\x1b[?1;2c"  # xterm.js's answer
IAC, WILL, DO, SB, SE, NAWS = 255, 251, 253, 250, 240, 31
FLOOD_BYTES = 24 * 1024 * 1024
APP_ID = "dev.sp1r4.ferrule"


def as_shell():
    """Run as the app's $SHELL: query the terminal, then flood output."""
    import tty

    out = os.environ["SMOKE_OUT"]
    tty.setraw(0)
    os.write(1, DA_QUERY)
    reply, end = b"", time.time() + 20
    while time.time() < end and not reply.endswith(b"c"):
        if select.select([0], [], [], 0.2)[0]:
            reply += os.read(0, 64)
    with open(os.path.join(out, "da"), "wb") as f:
        f.write(reply)
    line = b"x" * 198 + b"\r\n"
    start, total = time.time(), 0
    while total < FLOOD_BYTES:
        total += os.write(1, line * 256)
    with open(os.path.join(out, "flood"), "w") as f:
        f.write("%.2f" % (time.time() - start))
    time.sleep(600)  # stay alive; the test kills the app


def telnet_server(listener, got):
    """Accept one client, negotiate window size, ask the terminal a question."""
    conn, _ = listener.accept()
    conn.settimeout(20)
    conn.sendall(bytes([IAC, DO, NAWS]) + b"login: " + DA_QUERY)
    buf = b""
    try:
        while DA_REPLY not in buf or bytes([IAC, SE]) not in buf:
            chunk = conn.recv(4096)
            if not chunk:
                break
            buf += chunk
    except OSError:
        pass
    got.append(buf)


def serial_device(fd, got):
    """The far end of a console cable: print a prompt and ask the terminal."""
    buf, end = b"", time.time() + 100
    while time.time() < end and DA_REPLY not in buf:
        # Repeated: the port may not be open yet, and nobody buffers a console.
        os.write(fd, b"\r\nswitch>" + DA_QUERY)
        if select.select([fd], [], [], 1)[0]:
            buf += os.read(fd, 4096)
    got.append(buf)


def ask(sock_path, obj):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(5)
    s.connect(sock_path)
    s.sendall((json.dumps(obj) + "\n").encode())
    data = s.recv(65536)
    s.close()
    return json.loads(data.decode())


def mode(path):
    return stat.S_IMODE(os.stat(path).st_mode)


def main(binary):
    work = tempfile.mkdtemp(prefix="ferrule-smoke-")
    home, out = os.path.join(work, "home"), os.path.join(work, "out")
    os.makedirs(home)
    os.makedirs(out)
    if sys.platform == "darwin":
        cfg = os.path.join(home, "Library", "Application Support", APP_ID)
    else:
        cfg = os.path.join(home, ".config", APP_ID)
    os.makedirs(cfg)

    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    port = listener.getsockname()[1]
    got = []
    threading.Thread(target=telnet_server, args=(listener, got), daemon=True).start()

    # A pty pair is the cable. macOS refuses to set a speed on one, so 0 (leave
    # it alone) there; real speeds and Break need a real adapter.
    serial_got = []
    if os.name == "posix":
        import pty
        import tty

        far, near = pty.openpty()
        tty.setraw(near)
        serial_path = os.ttyname(near)
        threading.Thread(target=serial_device, args=(far, serial_got), daemon=True).start()

    # Restore a workspace with a local shell, a telnet and a serial tab, so all
    # transports come up without anyone clicking.
    with open(os.path.join(cfg, "workspace.json"), "w") as f:
        json.dump(
            {
                "tabs": [
                    {"spec": {"kind": "local"}, "title": "local", "env": ""},
                    {
                        "spec": {"kind": "tcp", "host": "127.0.0.1", "port": port, "telnet": True},
                        "title": "telnet",
                        "env": "",
                    },
                    {
                        "spec": {"kind": "serial", "path": serial_path, "baud": 0 if sys.platform == "darwin" else 9600},
                        "title": "serial",
                        "env": "",
                    },
                ],
                "activeIndex": 0,
                "split": False,
                "secondaryIndex": None,
            },
            f,
        )

    shell = os.path.join(work, "shell")
    with open(shell, "w") as f:
        f.write('#!/bin/sh\nexec "%s" "%s" --as-shell\n' % (sys.executable, os.path.abspath(__file__)))
    os.chmod(shell, 0o755)

    sock = os.path.join(work, "c.sock")
    env = dict(os.environ)
    env.update(
        HOME=home,
        SHELL=shell,
        SMOKE_OUT=out,
        FERRULE_SOCK=sock,
        XDG_CONFIG_HOME=os.path.join(home, ".config"),
        XDG_DATA_HOME=os.path.join(home, ".local", "share"),
        XDG_CACHE_HOME=os.path.join(home, ".cache"),
        # Software rendering: there is no GPU on a headless runner.
        WEBKIT_DISABLE_DMABUF_RENDERER="1",
        WEBKIT_DISABLE_COMPOSITING_MODE="1",
        LIBGL_ALWAYS_SOFTWARE="1",
    )
    log = open(os.path.join(work, "app.log"), "w")
    app = subprocess.Popen([os.path.abspath(binary)], env=env, stdout=log, stderr=subprocess.STDOUT)

    failures = []

    def check(name, ok, detail=""):
        print(("ok   " if ok else "FAIL ") + name + (("  — " + detail) if detail and not ok else ""))
        if not ok:
            failures.append(name)

    try:
        deadline = time.time() + 120
        while time.time() < deadline and app.poll() is None:
            if os.path.exists(os.path.join(out, "flood")) and got and serial_got:
                break
            time.sleep(0.5)

        check("app stayed up", app.poll() is None, "exit code %s" % app.poll())

        da = open(os.path.join(out, "da"), "rb").read() if os.path.exists(os.path.join(out, "da")) else b""
        check("local shell: terminal answered through the webview", da == DA_REPLY, repr(da))

        flood = os.path.join(out, "flood")
        took = float(open(flood).read()) if os.path.exists(flood) else None
        check("local shell: %d MB of output drained" % (FLOOD_BYTES >> 20), took is not None and took < 90, str(took))

        tel = got[0] if got else b""
        check("telnet: window size negotiated", bytes([IAC, WILL, NAWS]) in tel and bytes([IAC, SB, NAWS]) in tel, repr(tel))
        check("telnet: terminal answered over the socket", DA_REPLY in tel, repr(tel))

        ser = serial_got[0] if serial_got else b""
        check("serial: terminal answered over the cable", DA_REPLY in ser, repr(ser))

        try:
            ping = ask(sock, {"op": "ping"})
            sess = ask(sock, {"op": "sessions"})
            send = ask(sock, {"op": "send", "id": "x", "data": "id\r"})
        except OSError as e:
            ping = sess = send = {"error": str(e)}
        check("control socket: agent access is off by default", ping.get("enabled") is False, str(ping))
        check("control socket: listing refused while off", sess.get("ok") is False, str(sess))
        check("control socket: sending refused while off", send.get("ok") is False, str(send))

        audit = os.path.join(cfg, "logs", "agent-audit.jsonl")
        check("refused send was audited", os.path.exists(audit) and "refused" in open(audit).read())

        if os.name == "posix":
            check("config dir is owner-only", mode(cfg) == 0o700, oct(mode(cfg)))
            check("audit log is owner-only", os.path.exists(audit) and mode(audit) == 0o600)
    finally:
        app.terminate()
        try:
            app.wait(timeout=10)
        except subprocess.TimeoutExpired:
            app.kill()
        log.close()

    if failures:
        print("\n--- app log (tail) ---")
        print("".join(open(os.path.join(work, "app.log")).readlines()[-40:]))
        print("SMOKE FAILED: %d check(s)" % len(failures))
        return 1
    print("SMOKE OK")
    return 0


if __name__ == "__main__":
    if "--as-shell" in sys.argv:
        as_shell()
    elif len(sys.argv) != 2:
        sys.exit(__doc__)
    else:
        sys.exit(main(sys.argv[1]))
