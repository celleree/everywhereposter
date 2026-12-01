"""Request a maintenance hold on one preconfigured private state directory."""
import argparse
import os
import stat
from pathlib import Path


FORMAT = b"everywhereposter-maintenance-v1\n"
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def hold(directory):
    path = Path(directory)
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError("An absolute maintenance directory is required")
    fd = os.open("/", DIRECTORY)
    try:
        for part in path.parts[1:]:
            child = os.open(part, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise ValueError("Unexpected maintenance directory owner or permissions")
        marker = os.open("format", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        with os.fdopen(marker, "rb") as stream:
            entry = os.fstat(stream.fileno())
            if (not stat.S_ISREG(entry.st_mode) or entry.st_uid != info.st_uid
                    or entry.st_mode & 0o022 or stream.read(len(FORMAT) + 1) != FORMAT):
                raise ValueError("Unexpected maintenance directory marker")
        try:
            os.unlink("open", dir_fd=fd)
        except FileNotFoundError:
            pass
        os.fsync(fd)
    finally:
        os.close(fd)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    hold(parser.parse_args().directory)
    print("Hold requested. Verify the notice, HTTP drain, worker stop and delivery receipts.")
