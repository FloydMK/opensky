# Motion for Windows with local dictation

A standard build retains its original voice providers. This optional Windows x64 profile adds [Fluid Speech Pro INT8](https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx/tree/fa588e9f87f1b9ad0ca2e2d8f7eaf84dc3803581) for local voice when language is Automatic, Czech or English. FluidVoice Labs distributes the unmodified model under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The model detects the spoken language. Choosing a language in Opensky still controls the language of replies and built-in commands.

## Using it

With automatic listening enabled and a local voice connection, tap the registered shortcut for the existing conversation controls. Hold the shortcut for 320 ms to dictate one request. The meter starts with the first microphone samples. Release the key to finish. A short phrase can finish before the first preview appears, especially when starting the local worker. After 30 seconds the recording is cancelled to avoid submitting a truncated request.

The preview shows at most the most recent eight seconds and can change. On release the app stops microphone tracks, drains the last partial audio block and runs a separate pass over the whole recording, including pauses. Review the text and edit names, numbers and negations. Enter sends it, Shift + Enter adds a line and Esc discards it. A draft cannot trigger a shortcut, desktop operation, clipboard write or provider request. Once submitted, a request can share text and screen context with the configured provider, subject to the normal controls. Tap mode can still act automatically on recognised commands. Setup and local approval phrases use the existing Whisper path.

Stop, changing provider and turning voice off end capture. Under Settings → Voice, turn off Fluid Speech Pro to use Whisper. Live providers and custom speech servers retain their own voice paths. Switching to a cloud voice provider can send sound to that provider.

## Building the optional profile

This is a machine-specific sidecar. A standalone source checkout does not contain model weights, a Python installation or Python wheels. The checked-in manifest pins each input, including the reviewed CPython 3.14 x64 executable and DLL under the system drive's Python314 directory. Recheck the manifest and rerun the tests following any runtime update. Do not downgrade a secure runtime to satisfy an old manifest.

1. Prepare a private input directory with the six exact files listed under `model` in `app/fluid-profile.json` in its `fluid` subdirectory. Put the matching published PyPI wheels under `wheels`. Verify the SHA-256 digests against the upstream revision and package indexes.
2. Build the Windows directory target under `dist`. Run the assembler with the reviewed interpreter and flags `-I -S -B`, followed by `scripts/pack-fluid.py INPUT dist/BUILD/win-unpacked/resources/fluid`. The output directory must be new. The assembler works offline and verifies the model and extracted library tree. Inspect the licence notices before any redistribution.
3. Run `npm run check` and the Electron smoke tests. Exercise real PCM blocks with a synthetic fixture on the intended Windows machine, including a released hold with an internal pause. Check startup, silence, cancellation, corrupted-resource handling, stale replies and a rejected submission.

The supervised worker uses private pipes, local files and a restricted environment. Runtime integrity checks precede third-party imports. The audit hook is additional protection and does not provide an OS sandbox. The worker exits after 90 seconds of inactivity. A missing sidecar in an ordinary build leaves Whisper available. A present but invalid sidecar fails closed. Keep the application directory, Python runtime and OS account protected. Integrity checks assume the packaged code and manifest themselves are trusted.
