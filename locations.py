"""Keep open-file identity checks strict; allow a disk number to change between sessions."""
import os


def volume(path):
    """Filesystem identity when the platform exposes one. Never use a missing id as a match."""
    try:
        value=getattr(os.statvfs(path),'f_fsid',None)
    except (OSError,AttributeError):
        return None
    return str(value) if value else None


def same_directory(path,recorded,fsid):
    """Caller has already checked the exact original path and refused symlinks.

    Compare volume + inode at rest, and device + inode when no volume ID is
    available. Actual openat operations always use today's device and inode.
    Old records lacking volume identity cannot be upgraded by guessing.
    """
    current=path.stat()
    if not isinstance(recorded,list) or len(recorded)!=2 or recorded[1]!=current.st_ino:
        return False
    if fsid:
        return fsid==volume(path)
    return recorded[0]==current.st_dev
