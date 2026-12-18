# Motion for Windows with local dictation

A standard build retains its original voice providers. This optional Windows x64 profile adds [Fluid Speech Pro INT8](https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-onnx/tree/fa588e9f87f1b9ad0ca2e2d8f7eaf84dc3803581) for local voice when language is Automatic, Czech or English. FluidVoice Labs distributes the unmodified model under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The model detects the spoken language. Choosing a language in Opensky still controls the language of replies and built-in commands.

## Using it

With automatic listening enabled and a local voice connection, tap the registered shortcut for the existing conversation controls. Hold the shortcut for 320 ms to dictate one request. The meter starts with the first microphone samples. Release the key to finish. A short phrase can finish before the first preview appears, especially when starting the local worker. After 30 seconds the recording is cancelled to avoid submitting a truncated request.

The preview shows at most the most recent eight seconds and can change. On release the app stops microphone tracks, drains the last partial audio block and runs a separate pass over the whole recording, including pauses. Review the text and edit names, numbers and negations. Enter sends it, Shift + Enter adds a line and Esc discards it. A draft cannot trigger a shortcut, desktop operation, clipboard write or provider request. Once submitted, a request can share text and screen context with the configured provider, subject to the normal controls. Tap mode can still act automatically on recognised commands. Setup and local approval phrases use the existing Whisper path.

Stop, changing provider and turning voice off end capture. Under Settings → Voice, turn off Fluid Speech Pro to use Whisper. Live providers and custom speech servers retain their own voice paths. Switching to a cloud voice provider can send sound to that provider.

## OpenAI voice on Windows

Choose the voice button next to the microphone, or go to **Settings → Voice → OpenAI voice**. Opening the menu and saving a key do not start a call. A tap or hold on the global shortcut never selects a paid conversation. Existing providers that already receive audio keep their own behaviour.

| Model in this menu | Best for | Access |
| --- | --- | --- |
| [GPT-Live 1.1](https://developers.openai.com/api/docs/models/gpt-live-1.1) | Natural conversation, overlapping speech and language switches | Voice only. No desktop, web search or delegated tasks. |
| [GPT-Realtime 2.1](https://developers.openai.com/api/docs/models/gpt-realtime-2.1) | Talking through a task | Voice by default. Screen and actions require a separate choice for each call. |
| [GPT-Realtime 2.1 mini](https://developers.openai.com/api/docs/models/gpt-realtime-2.1-mini) | Lower-cost conversation and short tasks | The same optional access as Realtime 2.1. |

1. Use a project key with the minimum permissions required for the chosen model. Set a project budget and usage alerts in your OpenAI account. The dedicated key is encrypted for the signed-in Windows account using [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage). The key cannot be read back from Settings. Removing it leaves any separate OpenAI connection or environment key in place. If there is no dedicated key, the menu indicates when an existing OpenAI key is available. Key validity and model access are checked by OpenAI at connection time.
2. Select a model, Marin or Cedar, and a 5, 15 or 30 minute limit. Check the disclosure above Start. [API usage](https://developers.openai.com/api/docs/pricing) is billed separately from ChatGPT. Live is billed by connected time here. Realtime uses metered tokens, including any screen images. The on-device timer limits session length. It cannot guarantee a spending cap or an exact billing cut-off if the connection is lost.
3. Press **Start conversation** for audio only. For desktop assistance, choose a Realtime model, turn on **Share screen and allow actions** and press **Start with screen access**. Hide sensitive content on the primary display first. The first screen request follows a locally detected voice signal and a completed utterance. Further images and tool results can be sent while the task runs. Clicks, typing, sensitive keys, recording and copying a screen region go through the normal review checks, even with reduced prompts in your main connection. Navigation such as scrolling may run without further confirmation. Check the target before approving.
4. **Mute mic** disables the microphone track and substitutes silence. It allows playback to continue, and ongoing work and billing may continue. Press **Stop** or **Esc** to end the call. A failed connection requires a fresh start. The call ends after 90 seconds of silence or if the audio path stalls. Your usual provider and its review preferences stay in place.

Audio passes through the main process to the fixed [OpenAI WebSocket endpoints](https://developers.openai.com/api/docs/guides/voice-websockets). Only the deliberately selected desktop mode can send screen context. Captions are temporary and can be inaccurate. Live can show both speakers. Realtime shows the AI response without invoking another transcription service. The app does not save call audio or captions. Check [OpenAI's API data controls](https://developers.openai.com/api/docs/guides/your-data) before discussing private material.

### Verifying without cloud usage

On Windows x64, run `node scripts/start.js scripts/check-voice.js` with the locked development dependencies. The test uses an isolated profile, dummy project key, fake provider sockets, a synthetic microphone source, and a canvas in place of the desktop. It exercises automatic voice, the editable review, typed changes, explicit submissions, speaker playback, mute, cancellation and reset. The rejected IPC requests exercise the confirmation checks. The legacy encryption compatibility check can print an Electron deprecation notice. This offline test does not establish access to a paid model or measure live service latency.

## Building the optional profile

This is a machine-specific sidecar. A standalone source checkout does not contain model weights, a Python installation or Python wheels. The checked-in manifest pins each input, including the reviewed CPython 3.14 x64 executable and DLL under the system drive's Python314 directory. Recheck the manifest and rerun the tests following any runtime update. Do not downgrade a secure runtime to satisfy an old manifest.

1. Prepare a private input directory with the six exact files listed under `model` in `app/fluid-profile.json` in its `fluid` subdirectory. Put the matching published PyPI wheels under `wheels`. Verify the SHA-256 digests against the upstream revision and package indexes.
2. Build the Windows directory target under `dist`. Run the assembler with the reviewed interpreter and flags `-I -S -B`, followed by `scripts/pack-fluid.py INPUT dist/BUILD/win-unpacked/resources/fluid`. The output directory must be new. The assembler works offline and verifies the model and extracted library tree. Inspect the licence notices before any redistribution.
3. Run `npm run check` and the Electron smoke tests. Exercise real PCM blocks with a synthetic fixture on the intended Windows machine, including a released hold with an internal pause. Check startup, silence, cancellation, corrupted-resource handling, stale replies and a rejected submission.

The supervised worker uses private pipes, local files and a restricted environment. Runtime integrity checks precede third-party imports. The audit hook is additional protection and does not provide an OS sandbox. The worker exits after 90 seconds of inactivity. A missing sidecar in an ordinary build leaves Whisper available. A present but invalid sidecar fails closed. Keep the application directory, Python runtime and OS account protected. Integrity checks assume the packaged code and manifest themselves are trusted.
