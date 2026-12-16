#!/usr/bin/env python3
"""Run a command in a pseudo-terminal and relay it over stdio.

stdin -> terminal input, terminal output -> stdout.
fd 3 takes resize lines: "<rows> <cols>\n".
Usage: pty_helper.py <rows> <cols> <cmd> [args ...]
"""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios


def set_size(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def main():
    rows, cols, cmd = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
    pid, fd = pty.fork()
    if pid == 0:
        os.environ["TERM"] = "xterm-256color"
        os.environ["COLORTERM"] = "truecolor"
        try:
            os.close(3)  # the resize pipe: Shelf's, not for the shell and what it starts
        except OSError:
            pass
        # Python ignores these; the shell and what it runs get them back as a terminal gives them ("yes | head").
        signal.signal(signal.SIGPIPE, signal.SIG_DFL)
        signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
        os.execvp(cmd[0], cmd)
    set_size(fd, rows, cols)

    def stop(_sig, _frame):
        # The child leads its own process group; hang up the whole group like a closed terminal.
        for sig in (signal.SIGHUP, signal.SIGTERM):
            try:
                os.killpg(pid, sig)
            except ProcessLookupError:
                break
        sys.exit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGHUP, stop)
    ctl = 3
    inputs = [0, fd, ctl]
    buf = b""
    # Input waits here until the terminal takes it. The terminal's input buffer is small (about 1 KB on
    # macOS); a blocking write of a large paste would stop us reading output, and the program, unable to
    # write its echo, would stop reading input: both wait forever.
    pending = b""
    os.set_blocking(fd, False)
    while True:
        try:
            ready, writable, _ = select.select(inputs, [fd] if pending else [], [])
        except InterruptedError:
            continue
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except BlockingIOError:
                data = None
            except OSError:
                break
            if data == b"":
                break
            if data:
                while data:
                    data = data[os.write(1, data):]
        if fd in writable and pending:
            try:
                pending = pending[os.write(fd, pending[:4096]):]
            except BlockingIOError:
                pass
            except OSError:
                pending = b""
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                # Shelf closed our input: it quit or crashed. Hang up like a closed terminal, so the
                # program does not run on with no window (a kept session's tmux client only detaches).
                stop(None, None)
            else:
                pending += data
        if ctl in ready:
            data = os.read(ctl, 1024)
            if not data:
                inputs.remove(ctl)
                continue
            buf += data
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                try:
                    r, c = map(int, line.split())
                    set_size(fd, max(r, 1), max(c, 1))
                except (ValueError, OSError):
                    continue  # a bad size line must not stop the terminal
                os.kill(pid, signal.SIGWINCH)
    _, status = os.waitpid(pid, 0)
    # (os.waitstatus_to_exitcode needs Python 3.9)
    sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))


if __name__ == "__main__":
    main()
