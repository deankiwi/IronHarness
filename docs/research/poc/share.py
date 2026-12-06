#!/usr/bin/env python3
"""Hot-manage bind mounts inside a running bwrap sandbox (unprivileged).
usage: share.py PID add HOSTPATH TARGET [ro|rw]
       share.py PID mode TARGET ro|rw
       share.py PID umount TARGET
Uses the new mount API: open_tree() in a private copy of the host mount ns
(owned by the sandbox's user ns), then setns() into the sandbox mount ns and
move_mount() the detached tree there. mount_setattr() toggles read-only."""
import ctypes, ctypes.util, os, sys, fcntl

libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
# aarch64/x86_64 share these (asm-generic numbering for new syscalls)
SYS_open_tree, SYS_move_mount, SYS_mount_setattr = 428, 429, 442
OPEN_TREE_CLONE, OPEN_TREE_CLOEXEC, AT_RECURSIVE = 1, 0o2000000, 0x8000
AT_EMPTY_PATH, MOVE_MOUNT_F_EMPTY_PATH = 0x1000, 0x4
MOUNT_ATTR_RDONLY, MOUNT_ATTR_NOSUID, MOUNT_ATTR_NODEV = 0x1, 0x2, 0x4
CLONE_NEWNS, CLONE_NEWUSER, MNT_DETACH = 0x20000, 0x10000000, 2
NS_GET_USERNS = 0xB701  # _IO(0xb7, 0x1)

class MountAttr(ctypes.Structure):
    _fields_ = [("attr_set", ctypes.c_uint64), ("attr_clr", ctypes.c_uint64),
                ("propagation", ctypes.c_uint64), ("userns_fd", ctypes.c_uint64)]

def chk(r, what):
    if r < 0:
        e = ctypes.get_errno(); raise OSError(e, f"{what}: {os.strerror(e)}")
    return r

def setattr_ro(fd, path, ro):
    a = MountAttr(MOUNT_ATTR_RDONLY if ro else 0, 0 if ro else MOUNT_ATTR_RDONLY, 0, 0)
    a.attr_set |= MOUNT_ATTR_NOSUID | MOUNT_ATTR_NODEV
    a.propagation = 1 << 18  # MS_PRIVATE: no mount events leak in from the host
    flags = AT_RECURSIVE | (AT_EMPTY_PATH if fd >= 0 and path == b"" else 0)
    chk(libc.syscall(SYS_mount_setattr, fd, path, flags, ctypes.byref(a), ctypes.sizeof(a)), "mount_setattr")

def main():
    pid, op = sys.argv[1], sys.argv[2]
    mntfd = os.open(f"/proc/{pid}/ns/mnt", os.O_RDONLY)
    usrfd = fcntl.ioctl(mntfd, NS_GET_USERNS)  # user ns that owns the sandbox mount ns
    chk(libc.setns(usrfd, CLONE_NEWUSER), "setns user")
    if op == "add":
        src, dst = sys.argv[3].encode(), sys.argv[4].encode()
        ro = (sys.argv[5] if len(sys.argv) > 5 else "ro") == "ro"
        chk(libc.unshare(CLONE_NEWNS), "unshare mnt")  # host view, but we now hold CAP_SYS_ADMIN
        tfd = chk(libc.syscall(SYS_open_tree, -100, os.path.realpath(src),
                               OPEN_TREE_CLONE | OPEN_TREE_CLOEXEC | AT_RECURSIVE), "open_tree")
        setattr_ro(tfd, b"", ro)
        chk(libc.setns(mntfd, CLONE_NEWNS), "setns mnt")
        os.chdir("/")
        os.makedirs(dst, exist_ok=True)
        chk(libc.syscall(SYS_move_mount, tfd, b"", -100, dst, MOVE_MOUNT_F_EMPTY_PATH), "move_mount")
    else:
        chk(libc.setns(mntfd, CLONE_NEWNS), "setns mnt"); os.chdir("/")
        dst = sys.argv[3].encode()
        if op == "mode":
            setattr_ro(-100, dst, sys.argv[4] == "ro")
        elif op == "umount":
            chk(libc.umount2(dst, MNT_DETACH), "umount"); os.rmdir(dst)
    print("ok")

main()
