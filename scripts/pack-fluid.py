"""Build the optional Windows Fluid resources offline from pinned upstream files."""
import json
from pathlib import Path, PurePosixPath
import runpy
import shutil
import sys
import zipfile

repo = Path(__file__).resolve().parents[1]
profile = json.loads((repo / "app/fluid-profile.json").read_text(encoding="utf-8"))
worker = runpy.run_path(str(repo / "app/fluid-worker.py"))
digest = worker["digest"]


def install(source, destination):
    # No shell, pip, executable wheel entry points, network or global installs.
    for name, sha in profile["python"].items():
        if digest(Path(sys.executable).parent / name) != sha:
            raise ValueError("Use the reviewed CPython 3.14 x64 runtime")
    for group, folder in (("model", "fluid"), ("wheels", "wheels")):
        for name, sha in profile[group].items():
            if digest(source / folder / name) != sha:
                raise ValueError("Input failed integrity check: " + name)
    destination.mkdir(parents=True, exist_ok=False)
    models = destination / "model"
    models.mkdir()
    for name in profile["model"]:
        shutil.copyfile(source / "fluid" / name, models / name)
    packages = destination / "packages"
    for name in profile["wheels"]:
        with zipfile.ZipFile(source / "wheels" / name) as archive:
            for entry in archive.infolist():
                key = entry.filename
                rel = PurePosixPath(key)
                if entry.is_dir() or "tests" in rel.parts or key.lower().endswith((".lib", ".pdb", ".pyi")):
                    continue
                if rel.is_absolute() or ".." in rel.parts or "\\" in key or ":" in key or key.endswith(".pth"):
                    raise ValueError("Unexpected wheel entry")
                file = packages.joinpath(*rel.parts)
                file.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(entry) as src, file.open("xb") as out:
                    shutil.copyfileobj(src, out)
    worker["verify"](destination, profile)
    (destination / "NOTICE.txt").write_text(
        "Fluid Speech Pro, FluidVoice Labs. Unmodified INT8 ONNX weights.\n"
        + profile["source"] + "/tree/" + profile["revision"] + "\n"
        "CC BY 4.0 https://creativecommons.org/licenses/by/4.0/\n"
        "Package licences and metadata are in packages/*.dist-info/.\n",
        encoding="utf-8",
    )


if __name__ == "__main__":
    if len(sys.argv) != 3 or not (sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode):
        sys.exit("Use python -I -S -B scripts/pack-fluid.py INPUT OUTPUT")
    source, output = (Path(arg).resolve() for arg in sys.argv[1:])
    if not output.is_relative_to((repo / "dist").resolve()) or output.name != "fluid":
        sys.exit("Use a new fluid folder under dist")
    install(source, output)
    print("Verified local speech bundle")
