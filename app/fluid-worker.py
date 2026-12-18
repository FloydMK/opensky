"""Local-only backend for the optional Windows speech profile. No path from IPC."""
import hashlib
import json
from pathlib import Path
import struct
import sys


def digest(path):
    if path.is_symlink() or path.is_junction() or not path.is_file():
        raise ValueError("Invalid resource")
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify(root, profile):
    # Check all importable files before adding any third-party code to sys.path.
    # This includes the native libraries and the feature extraction graph.
    if root.is_symlink() or root.is_junction() or not root.is_dir():
        raise ValueError("Invalid resource directory")
    for folder in (root / "packages", root / "model"):
        if folder.is_symlink() or folder.is_junction() or not folder.is_dir():
            raise ValueError("Missing or linked resource directory")
    entries = {}
    packages = root / "packages"
    for item in packages.rglob("*"):
        if item.is_symlink() or item.is_junction():
            raise ValueError("Unexpected link")
        if not item.is_dir():
            entries[item.relative_to(packages).as_posix()] = digest(item)
    tree = hashlib.sha256()
    for name, hexdigest in sorted(entries.items()):
        tree.update(f"{name}\0{hexdigest}\n".encode("utf-8"))
    if tree.hexdigest() != profile["packages"]:
        raise ValueError("Library integrity check failed")
    if {p.name: digest(p) for p in (root / "model").iterdir()} != profile["model"]:
        raise ValueError("Model integrity check failed")


def local_only(event, _args):
    # Defence in depth, in addition to the allowlisted environment and pinned
    # local assets. Python audit hooks are not a native-code sandbox.
    if event.startswith("socket.") or event in ("subprocess.Popen", "os.system"):
        raise PermissionError("Offline worker")


def send(reply):
    sys.stdout.buffer.write(json.dumps(reply, ensure_ascii=False).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()


def serve(root, profile):
    sys.addaudithook(local_only)
    verify(root, profile)
    sys.path.insert(0, str(root / "packages"))
    import numpy as np
    import onnxruntime as ort
    ort.disable_telemetry_events()
    import onnx_asr

    options = ort.SessionOptions()
    options.intra_op_num_threads = 10
    options.inter_op_num_threads = 1
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    model = onnx_asr.load_model(
        "nemo-conformer-tdt", path=str(root / "model"), quantization="int8",
        providers=["CPUExecutionProvider"], sess_options=options,
    )
    send({"ready": True})
    stream = sys.stdin.buffer
    while header := stream.read(8):
        ident, size = struct.unpack("<II", header)
        if not ident or size % 2 or not 0 < size <= 30 * 32000:
            raise ValueError("Invalid audio size")
        pcm = stream.read(size)
        if len(pcm) != size:
            raise ValueError("Incomplete audio")
        audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        text = model.recognize(audio, sample_rate=16000)
        if not isinstance(text, str) or len(text) > 4096:
            raise ValueError("Invalid transcript")
        send({"id": ident, "text": text})
        del pcm, audio, text


if __name__ == "__main__":
    try:
        serve(Path(sys.argv[1]), json.loads(sys.argv[2]))
    except Exception:
        # Never log audio, recognised words, third-party diagnostics or paths.
        sys.exit(1)
