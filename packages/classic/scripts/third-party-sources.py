"""Rebuild the Classic third-party source archive from its immutable manifest."""
import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import tarfile
from tempfile import TemporaryDirectory
from urllib.request import Request, urlopen

package = Path(__file__).resolve().parents[1]
out = package / "third-party"
manifest = json.loads((out / "sources.json").read_text())
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--cache", type=Path, help="Reuse verified release and commit archives.")
args = parser.parse_args()


def emit(tar, name, data, executable=False):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mode = 0o755 if executable else 0o644
    tar.addfile(info, io.BytesIO(data))


def source_bytes(item, cache):
    filename = item["archive"]
    if item["archiveURL"].startswith("https://codeload.github.com/"):
        filename = "git-" + filename
    path = cache / filename
    if not path.exists():
        request = Request(item["archiveURL"], headers={"User-Agent": "Hurricash-source-archive"})
        with urlopen(request, timeout=120) as response:
            data = response.read()
    else:
        data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != item["archiveSha256"]:
        raise ValueError("Source integrity mismatch for " + item["name"])
    return data


def include(path):
    # Upstream ships multi-megabyte generated test vectors and vendored npm caches.
    if any(part in {"node_modules", ".github", ".DS_Store"} for part in path.parts):
        return False
    if path.parts and path.parts[0] in {"test", "tests"}:
        return path.suffix not in {".bin", ".zkey", ".ptau", ".wtns", ".wasm", ".r1cs"}
    return True


def build(cache):
    licenses = {}
    notices = [
        "Hurricash Classic | Third-party proof software",
        "",
        "The CLI ships the upstream snarkjs ESM runtime and installs ffjavascript from npm. The web worker bundles proof libraries.",
        "The accompanying classic-upstream-sources.tar.gz contains the upstream code and original notices.",
        "sources.json records the version, source URL, package integrity and source archive digest for each component.",
        "The release directory is https://hurri.cash/third-party/classic/.",
        "",
    ]
    archive = out / "classic-upstream-sources.tar.gz"
    with archive.open("wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", filename="", mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as combined:
            for item in sorted(manifest, key=lambda p: (p["name"], p["version"])):
                label = f'{item["name"]} {item["version"]}'
                dest = item["archive"][:-4]
                notices.extend([label + " | " + item["license"], item["source"]])
                with tarfile.open(fileobj=io.BytesIO(source_bytes(item, cache))) as upstream:
                    for member in sorted(upstream.getmembers(), key=lambda m: m.name):
                        path = PurePosixPath(member.name)
                        if not member.isfile() or len(path.parts) < 2:
                            continue
                        if path.is_absolute() or ".." in path.parts:
                            raise ValueError("Invalid source member")
                        path = PurePosixPath(*path.parts[1:])
                        if not include(path):
                            continue
                        data = upstream.extractfile(member).read()
                        emit(combined, dest + "/" + str(path), data, bool(member.mode & 0o111))
                        if len(path.parts) == 1 and path.name.split(".")[0].upper() in {"COPYING", "LICENSE", "NOTICE"}:
                            content = data.decode("utf-8-sig").strip()
                            licenses.setdefault(content, []).append(label)
            emit(combined, "sources.json", (out / "sources.json").read_bytes())
    artifact_license = (package / "artifacts" / "LICENSE").read_text().strip()
    licenses.setdefault(artifact_license, []).append("Semaphore production proving artifacts")
    notices.extend(["", "Original copyright and license notices"])
    for content, labels in licenses.items():
        notices.extend(["", " | ".join(labels), "", content])
    (out / "THIRD-PARTY-NOTICES.txt").write_text("\n".join(notices) + "\n")
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    (out / "SHA256SUMS").write_text(digest + "  " + archive.name + "\n")


with TemporaryDirectory() as tmp:
    build(args.cache or Path(tmp))
