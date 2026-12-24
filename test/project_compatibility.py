import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
from io import BytesIO
from pathlib import Path

import requests
from PIL import Image, ImageChops, ImageStat


def contents(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def image_inventory(root):
    return {path.relative_to(root): (hashlib.sha256(path.read_bytes()).hexdigest(), path.stat().st_mtime_ns)
            for path in root.rglob("*.jpg")}


def inspect_project(runtime, project):
    body = json.dumps({"action": "session_open", "workspaceDir": str(project), "revision": "raw"})
    process = subprocess.run([sys.executable, str(runtime)], input=body, capture_output=True, encoding="utf-8")
    if process.returncode:
        raise RuntimeError(process.stderr)
    return contents(project / "session.json")


def verify_project(runtime, original, scratch):
    project = scratch / "project"
    shutil.copytree(original, project)
    inventory = image_inventory(project)
    old = contents(project / "session.json")
    assert old["version"] == 3 and inventory
    raw = Path(old["rawRevisions"][0]["directory"]) / "images.json"
    records = contents(original / raw)
    assert len(records) == len({row["id"] for row in records}) == 6
    for _ in range(2):
        current = inspect_project(runtime, project)
        assert current["version"] == 4 and current["rawRevision"] == old["rawRevision"]
        assert current["batches"][0]["source"]["namespace"] == "baidu"
        assert current["downloads"] == old["downloads"]
        assert (project / "session.v3.json").read_bytes() == (original / "session.json").read_bytes()
        assert contents(project / raw) == records
        assert inventory == image_inventory(project)
    return next(row["id"] for row in records if row["capture_type"] == "current"), len(inventory)


def verify_tiles(directory, pano_id):
    for zoom in (2, 3, 4):
        with Image.open(directory / f"{pano_id}_z{zoom}.jpg") as image:
            assert image.format == "JPEG" and image.size == (512 << (zoom - 1), 512 << (zoom - 2))
            assert image.getexif().get(33432) == "Baidu", (zoom, image.getexif())
            column, row = image.width // 512 - 1, image.height // 512 - 1
            response = requests.get("https://mapsv0.bdimg.com/", timeout=30,
                                    params={"qt": "pdata", "sid": pano_id, "pos": f"{row}_{column}", "z": zoom, "from": "PC"},
                                    headers={"Referer": "https://maps.baidu.com/"})
            response.raise_for_status()
            with Image.open(BytesIO(response.content)) as tile:
                stitched = image.crop((column * 512, row * 512, image.width, image.height))
                difference = ImageChops.difference(tile.convert("RGB"), stitched.convert("RGB"))
                assert max(ImageStat.Stat(difference).mean) < 8, (zoom, "瓦片位置不匹配")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("host", type=Path)
    parser.add_argument("original", type=Path)
    parser.add_argument("images", type=Path)
    args = parser.parse_args()
    scratch_root = Path(".integration").resolve()
    scratch_root.mkdir(exist_ok=True)
    scratch = Path(tempfile.mkdtemp(prefix="migration-", dir=scratch_root))
    pano_id, preserved = verify_project(args.host.resolve() / "mapillary-runtime/fetch.py", args.original.resolve(), scratch)
    verify_tiles(args.images, pano_id)
    print(json.dumps({"project": str(scratch), "preservedImages": preserved, "validatedZooms": [2, 3, 4]}))
