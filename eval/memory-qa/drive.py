"""Drives one interactive Claude Code session in a pseudo-terminal.

    python3 eval/memory-qa/drive.py --cwd <dir> --prompt <text> --log <file> [--timeout 600] -- claude [flags...]

MCP skills load only in interactive sessions, not with `claude -p`, so the
skill arm of the memory Q&A eval types its question into a real terminal
session. The script accepts the folder-trust dialog and permission prompts
(first option), types the prompt, waits until the session's transcript ends
with a finished turn, then exits with /exit. It prints the transcript path.
"""
import argparse
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]")


def transcript_dir(cwd):
    real = os.path.realpath(cwd)
    base = os.path.join(os.environ.get("CLAUDE_CONFIG_DIR", os.path.expanduser("~/.claude")), "projects")
    return os.path.join(base, re.sub(r"[^A-Za-z0-9]", "-", real))


def newest_transcript(cwd):
    folder = transcript_dir(cwd)
    if not os.path.isdir(folder):
        return None
    files = [os.path.join(folder, f) for f in os.listdir(folder) if f.endswith(".jsonl")]
    return max(files, key=os.path.getmtime) if files else None


def turn_finished(path):
    """True when the last main-thread assistant message ended its turn."""
    last = None
    with open(path) as f:
        for line in f:
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if entry.get("isSidechain"):
                continue
            if entry.get("type") in ("assistant", "user"):
                last = entry
    if not last or last.get("type") != "assistant":
        return False
    return (last.get("message") or {}).get("stop_reason") == "end_turn"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--log", required=True)
    parser.add_argument("--timeout", type=int, default=600)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command

    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(args.cwd)
        os.execvp(command[0], command)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))

    log = open(args.log, "w")
    screen = ""
    started = time.time()
    typed = False
    answered = {}  # marker -> when it was last answered
    idle_since = time.time()
    done_at = None

    def send(text):
        os.write(fd, text.encode())

    while True:
        if time.time() - started > args.timeout:
            log.write("\n[driver] timeout\n")
            break
        ready, _, _ = select.select([fd], [], [], 0.5)
        if ready:
            try:
                chunk = os.read(fd, 65536).decode("utf-8", "replace")
            except OSError:
                break
            if not chunk:
                break
            plain = ANSI.sub("", chunk)
            log.write(plain)
            screen = (screen + plain)[-6000:]
            idle_since = time.time()
        # The TUI positions text with cursor moves, so stripped output loses its spaces: match without them.
        compact = re.sub(r"\s+", "", screen)
        # The folder-trust dialog defaults to "No, exit": move down to "Yes" first.
        if "Itrustthisfolder" in compact and "trust" not in answered:
            answered["trust"] = time.time()
            time.sleep(0.5)
            send("\x1b[B")
            time.sleep(0.3)
            send("\r")
            log.write("\n[driver] answered: trust folder\n")
            screen = ""
            continue
        # Permission prompts, the skill approval included: the first option is the yes.
        for marker in ("Allowthisversion", "Doyouwanttoproceed", "Doyouwanttoallow", "Doyouwanttouse", "Doyouwanttomake"):
            if marker in compact and time.time() - answered.get(marker, 0) > 3:
                answered[marker] = time.time()
                time.sleep(0.5)
                send("\r")
                log.write(f"\n[driver] answered: {marker}\n")
                screen = ""
        # Type the question once the input box is up and the screen has settled.
        ready = "forshortcuts" in compact or "Tryedit" in compact or "\u276f" in screen
        if not typed and ready and time.time() - idle_since > 2:
            send(args.prompt)
            time.sleep(0.5)
            send("\r")
            typed = True
            log.write("\n[driver] typed prompt\n")
            continue
        if typed and done_at is None:
            path = newest_transcript(args.cwd)
            if path and time.time() - os.path.getmtime(path) > 4 and turn_finished(path):
                done_at = time.time()
                send("/exit\r")
                log.write("\n[driver] turn finished, exiting\n")
        if done_at is not None and time.time() - done_at > 15:
            break
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    log.close()
    print(newest_transcript(args.cwd) or "")


if __name__ == "__main__":
    main()
