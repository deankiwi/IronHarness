#!/usr/bin/env python3
"""pi-cage live mount helper (port of docs/research/poc/share.py, hardened).

Invoked by src/sandbox/mounts.js as: python3 -I mounthelper.py
stdin:  {"pid", "starttime", "lock", "state", "desired": [{"name", "host_path", "mode"}]}
stdout: {"events": [{"action", "name", "ok", ...}]}

It reconciles /mnt/<name> inside one running sandbox with `desired`:
  1. setns() into the user ns that OWNS the sandbox mount ns (NS_GET_USERNS; bwrap's
     --disable-userns adds an inner userns, so /proc/PID/ns/user is the wrong one).
  2. unshare(CLONE_NEWNS): a private copy of the host view in which we hold CAP_SYS_ADMIN.
     open_tree(OPEN_TREE_CLONE) each host folder into a detached mount, set ro/rw,
     nosuid, nodev, MS_PRIVATE.
  3. setns() into the sandbox mount ns and move_mount() the trees under /mnt.
     mount_setattr() flips ro/rw on live mounts; umount2(MNT_DETACH) removes them.

Hardening against an agent that tampers with /mnt:
  - /mnt is a tmpfs mountpoint (cannot be renamed/replaced) and its mount is read-only
    for the whole life of the sandbox, so the agent can never create entries in it.
    The helper writes through a private, detached rw clone of that mount (open_tree +
    mount_setattr on the clone only): same tmpfs, but the agent's view never turns rw,
    so there is no race window.
  - Targets are created with mkdirat() relative to an O_PATH fd of /mnt. A pre-existing
    entry must be a plain empty directory on the /mnt tmpfs; a symlink, file, non-empty
    dir or mountpoint is refused. The target is reopened O_NOFOLLOW|O_DIRECTORY and the
    tree is moved onto that exact fd (MOVE_MOUNT_T_EMPTY_PATH), never onto a path.
  - After move_mount we re-read mountinfo; if the new mount is not at /mnt/<name>
    (should be impossible) it is detached again and the add is refused.
  - Host paths are opened O_NOFOLLOW and checked against the realpath mounts.js validated.
  - Mounted dirs are mountpoints, so the agent cannot rename or replace them afterwards.

Known limitation (open fds): flipping rw -> ro or removing a mount does NOT revoke file
descriptors the agent already holds. A file opened for writing while the mount was rw
stays writable through that fd (normal Linux semantics), and a process whose cwd or open
fd is inside a removed (lazily detached) mount keeps access to it until it closes them.
If that matters, stop the sandbox.
"""
import ctypes, ctypes.util, errno, fcntl, json, os, re, stat, sys

libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
# Same numbers on aarch64 and x86_64 (asm-generic numbering for new syscalls).
SYS_open_tree, SYS_move_mount, SYS_mount_setattr = 428, 429, 442
OPEN_TREE_CLONE, OPEN_TREE_CLOEXEC = 1, 0o2000000
AT_FDCWD, AT_SYMLINK_NOFOLLOW, AT_EMPTY_PATH, AT_RECURSIVE = -100, 0x100, 0x1000, 0x8000
MOVE_MOUNT_F_EMPTY_PATH, MOVE_MOUNT_T_EMPTY_PATH = 0x4, 0x40
MOUNT_ATTR_RDONLY, MOUNT_ATTR_NOSUID, MOUNT_ATTR_NODEV = 0x1, 0x2, 0x4
MS_PRIVATE = 1 << 18
MNT_DETACH, UMOUNT_NOFOLLOW = 2, 8
NS_GET_USERNS = 0xB701
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
libc.syscall.restype = ctypes.c_long
libc.umount2.argtypes = [ctypes.c_char_p, ctypes.c_int]


class MountAttr(ctypes.Structure):
    _fields_ = [("attr_set", ctypes.c_uint64), ("attr_clr", ctypes.c_uint64),
                ("propagation", ctypes.c_uint64), ("userns_fd", ctypes.c_uint64)]


def chk(r, what):
    if r < 0:
        e = ctypes.get_errno()
        raise OSError(e, f"{what}: {os.strerror(e)}")
    return r


def setattr_fd(fd, ro, recursive=True, harden=True):
    a = MountAttr(0, 0, 0, 0)
    if ro: a.attr_set |= MOUNT_ATTR_RDONLY
    else: a.attr_clr |= MOUNT_ATTR_RDONLY
    if harden:
        a.attr_set |= MOUNT_ATTR_NOSUID | MOUNT_ATTR_NODEV
        a.propagation = MS_PRIVATE  # no mount events leak in from the host
    flags = AT_EMPTY_PATH | (AT_RECURSIVE if recursive else 0)
    chk(libc.syscall(SYS_mount_setattr, ctypes.c_int(fd), b"", ctypes.c_uint(flags),
                     ctypes.byref(a), ctypes.c_size_t(ctypes.sizeof(a))), "mount_setattr")


def unescape(s):
    return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), s)


def mountinfo(fd):
    os.lseek(fd, 0, os.SEEK_SET)
    data = b""
    while (chunk := os.read(fd, 65536)): data += chunk
    out = {}
    for line in data.decode().splitlines():
        f = line.split()
        sep = f.index("-")
        out[int(f[0])] = {"id": int(f[0]), "dev": f[2], "mp": unescape(f[4]),
                          "ro": "ro" in f[5].split(","), "fstype": f[sep + 1]}
    return out


def starttime(pid):
    with open(f"/proc/{pid}/stat") as fh:
        return fh.read().rsplit(")", 1)[1].split()[19]


def main():
    req = json.load(sys.stdin)
    pid, events = int(req["pid"]), []
    lockfd = os.open(req["lock"], os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
    fcntl.flock(lockfd, fcntl.LOCK_EX)
    if starttime(pid) != str(req["starttime"]):
        raise SystemExit("sandbox pid was reused or exited")
    statefd = os.open(req["state"], os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
    raw = os.read(statefd, 1 << 20)
    state = json.loads(raw) if raw.strip() else {}

    def done():  # statefd stays valid after we leave the host mount ns
        os.lseek(statefd, 0, os.SEEK_SET); os.ftruncate(statefd, 0)
        os.write(statefd, json.dumps(state).encode())
        print(json.dumps({"events": events, "state": state}))

    mifd = os.open(f"/proc/{pid}/mountinfo", os.O_RDONLY | os.O_CLOEXEC)
    mntfd = os.open(f"/proc/{pid}/ns/mnt", os.O_RDONLY | os.O_CLOEXEC)
    if os.stat(f"/proc/{pid}/ns/mnt").st_ino == os.stat("/proc/self/ns/mnt").st_ino:
        raise SystemExit("pid is not in a separate mount namespace")
    mi = mountinfo(mifd)
    mnt_root = [m for m in mi.values() if m["mp"] == "/mnt"]
    if len(mnt_root) != 1 or mnt_root[0]["fstype"] != "tmpfs":
        raise SystemExit("sandbox /mnt is not the expected tmpfs")
    mnt_root = mnt_root[0]

    # Forget records whose mount vanished.
    for name, rec in list(state.items()):
        if rec.get("id") not in mi or mi[rec["id"]]["mp"] != f"/mnt/{name}":
            del state[name]
    # Mounts we have no record of (e.g. a crashed earlier run) get removed and re-added.
    known = {r["id"] for r in state.values()}
    for m in mi.values():
        if m["id"] not in known and re.fullmatch(r"/mnt/[^/]+", m["mp"]):
            state[m["mp"][5:]] = {"host_path": None, "mode": None, "id": m["id"]}
    desired = {}
    for d in req["desired"]:
        if NAME_RE.match(d["name"]) and d["mode"] in ("ro", "rw"):
            desired[d["name"]] = d
        else:
            events.append({"action": "refused", "name": d["name"], "ok": False, "reason": "bad name or mode"})

    removes = [n for n, r in state.items() if n not in desired or desired[n]["host_path"] != r["host_path"]]
    adds = [n for n in desired if n not in state or n in removes]
    modes = [n for n in desired if n in state and n not in removes and desired[n]["mode"] != state[n]["mode"]]
    if not (removes or adds or modes):
        done(); return

    usrfd = fcntl.ioctl(mntfd, NS_GET_USERNS)  # user ns that owns the sandbox mount ns
    os.setns(usrfd, os.CLONE_NEWUSER)
    os.unshare(os.CLONE_NEWNS)  # private host view in which we hold CAP_SYS_ADMIN

    trees = {}
    for n in adds:
        d = desired[n]
        try:
            hfd = os.open(d["host_path"], os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            if os.readlink(f"/proc/self/fd/{hfd}") != d["host_path"]:
                raise OSError(errno.ELOOP, "host path changed after validation")
            tfd = chk(libc.syscall(SYS_open_tree, ctypes.c_int(hfd), b"",
                                   ctypes.c_uint(OPEN_TREE_CLONE | OPEN_TREE_CLOEXEC | AT_RECURSIVE | AT_EMPTY_PATH)),
                      "open_tree")
            os.close(hfd)
            setattr_fd(tfd, d["mode"] == "ro")
            trees[n] = tfd
        except OSError as e:
            events.append({"action": "add", "name": n, "host_path": d["host_path"], "mode": d["mode"],
                           "ok": False, "reason": str(e)})

    os.setns(mntfd, os.CLONE_NEWNS)
    os.chdir("/")
    dirfd = os.open("/mnt", os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    mst = os.fstat(dirfd)
    if f"{os.major(mst.st_dev)}:{os.minor(mst.st_dev)}" != mnt_root["dev"]:
        raise SystemExit("/mnt in sandbox is not the expected mount")

    def open_mount(name):
        fd = os.open(name, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dirfd)
        if os.fstat(fd).st_dev == mst.st_dev:
            os.close(fd); raise OSError(errno.EINVAL, f"/mnt/{name} is not a mountpoint")
        return fd

    # Mode flips on live mounts (no /mnt write window needed).
    for n in modes:
        try:
            fd = open_mount(n)
            setattr_fd(fd, desired[n]["mode"] == "ro")
            os.close(fd)
            state[n]["mode"] = desired[n]["mode"]
            events.append({"action": "mode", "name": n, "host_path": state[n]["host_path"],
                           "mode": desired[n]["mode"], "ok": True})
        except OSError as e:
            events.append({"action": "mode", "name": n, "mode": desired[n]["mode"], "ok": False, "reason": str(e)})

    if not (removes or trees):
        done(); return

    # Private rw handle on the /mnt tmpfs; the agent's /mnt mount stays ro throughout.
    wfd = chk(libc.syscall(SYS_open_tree, ctypes.c_int(dirfd), b"",
                           ctypes.c_uint(OPEN_TREE_CLONE | OPEN_TREE_CLOEXEC | AT_EMPTY_PATH)), "open_tree /mnt")
    setattr_fd(wfd, False, recursive=False, harden=False)
    try:
        for n in removes:
            rec = state.pop(n)
            try:
                chk(libc.umount2(f"/mnt/{n}".encode(), MNT_DETACH | UMOUNT_NOFOLLOW), "umount")
                events.append({"action": "remove", "name": n, "host_path": rec["host_path"], "ok": True})
            except OSError as e:
                events.append({"action": "remove", "name": n, "host_path": rec["host_path"], "ok": False, "reason": str(e)})
            try: os.rmdir(n, dir_fd=wfd)
            except OSError: pass

        for n, tfd in trees.items():
            d = desired[n]
            ev = {"action": "add", "name": n, "host_path": d["host_path"], "mode": d["mode"]}
            try:
                try:
                    os.mkdir(n, 0o755, dir_fd=wfd)
                except FileExistsError:
                    st = os.stat(n, dir_fd=dirfd, follow_symlinks=False)
                    if not stat.S_ISDIR(st.st_mode):
                        try: os.unlink(n, dir_fd=wfd)  # clear the junk so a later run can retry
                        except OSError: pass
                        raise OSError(errno.ELOOP, f"target /mnt/{n} tampered (not a plain directory)")
                    if st.st_dev != mst.st_dev:
                        raise OSError(errno.EBUSY, f"target /mnt/{n} is already a mountpoint")
                    rfd = os.open(n, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dirfd)
                    try:
                        if os.listdir(rfd): raise OSError(errno.ENOTEMPTY, f"target /mnt/{n} tampered (not empty)")
                    finally: os.close(rfd)
                try:
                    target = os.open(n, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dirfd)
                except OSError as e:
                    raise OSError(errno.ELOOP, f"target /mnt/{n} tampered ({e.strerror})")
                tst = os.fstat(target)
                if tst.st_dev != mst.st_dev or not stat.S_ISDIR(tst.st_mode):
                    raise OSError(errno.ELOOP, f"target /mnt/{n} tampered")
                before = set(mountinfo(mifd))
                chk(libc.syscall(SYS_move_mount, ctypes.c_int(tfd), b"", ctypes.c_int(target), b"",
                                 ctypes.c_uint(MOVE_MOUNT_F_EMPTY_PATH | MOVE_MOUNT_T_EMPTY_PATH)), "move_mount")
                os.close(target)
                after = mountinfo(mifd)
                new = [after[i] for i in after if i not in before]
                top = [m for m in new if m["mp"] == f"/mnt/{n}"]
                if len(top) != 1:
                    for m in new:  # mounted somewhere unexpected: take it away again
                        if m["mp"].count("/") == 2 and m["mp"].startswith("/mnt/"):
                            libc.umount2(m["mp"].encode(), MNT_DETACH | UMOUNT_NOFOLLOW)
                    raise OSError(errno.ELOOP, f"target /mnt/{n} moved during mount (tampered)")
                state[n] = {"host_path": d["host_path"], "mode": d["mode"], "id": top[0]["id"]}
                ev["ok"] = True
            except OSError as e:
                ev.update(ok=False, reason=str(e))
            events.append(ev)
    finally:
        os.close(wfd)  # drops the detached clone
    done()


try:
    main()
except SystemExit as e:
    if isinstance(e.code, str):
        print(json.dumps({"error": e.code})); sys.exit(1)
    raise
except Exception as e:  # noqa: BLE001 - report everything to the caller as JSON
    print(json.dumps({"error": f"{type(e).__name__}: {e}"})); sys.exit(1)
