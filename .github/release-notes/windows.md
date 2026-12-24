## Local Transcriber {{VERSION}} for Windows

Private, on-device meeting recorder and transcriber. Your audio stays on your computer unless you set up your own transcription server. If you choose an online service for summaries, the transcript goes to it. No telemetry or analytics. It goes online only for things you use or set up: the model download, Chat, your calendar, GitLab and other integrations.

**Download → run → record.** Transcription is built in: the first time you click
**Transcribe**, the app downloads its speech model once (~550 MB) and works offline after that.

### New in 0.3.0

- **Chat with your own Claude.** Open **Chat** and connect the Claude Code you already have on this computer. Nothing is sent until you click **Connect** and send a message; **Disconnect** is always there.
- **Change the look by asking.** Write "make it dark with rounded corners" and the open app changes. You can undo the latest change, and you can switch this off in Settings → Chat.
- **Looks.** A dark look called **Night**, looks you save under your own names, and **Ctrl+Shift+L** to go back to the standard look.
- **Fixed:** the open window keeps working after the background service restarts, and a finished live transcript is no longer marked "processing" again when you stop a recording.
- **Changed:** the app no longer checks for updates. To update, install the new version over the old one. While it records or transcribes, the installer changes nothing and asks you to let it finish first. Let summaries and Chat replies finish too: updating cuts them off.

**Privacy of Chat:** your messages, and the earlier ones in that chat, go to Anthropic through your own Claude account. Recordings and transcripts are not added. Clicking **Connect** also allows look changes; Claude can then read the current look and the names of your saved looks. Claude Code adds basic details itself, such as the chat folder's path (it usually contains your computer user name). Claude can only answer and change the look: it cannot run commands, open files, use the web or read your meetings.

<details><summary>Known problems, planned for the next 0.3 releases</summary>

- The level bars on the recording screen don't move. The sound is recorded.
- The Record button at the top is cut off when the window is narrower than about 1040 pixels.
- If the settings file can't be read, changing another setting can lose colours you set before.
- In rare cases a meeting stays on "processing" after you stop it.
- A calendar invitation can be sent twice if the connection drops while it is being sent.
</details>

| File | For |
| --- | --- |
| `LocalTranscriber_{{VERSION}}_windows_x64-setup.exe` | **Most PCs** (Intel/AMD). Recommended. |
| `LocalTranscriber_{{VERSION}}_windows_arm64-setup.exe` | Windows on ARM (Snapdragon / Copilot+ PCs). |
| `LocalTranscriber_{{VERSION}}_windows_x64.msi` | IT / managed deployment (`msiexec /i … /qn`). |

Windows 10 or 11. If SmartScreen shows "Windows protected your PC", click **More info → Run anyway**
(this early build is not code-signed yet).

<details><summary>Advanced: use your own GPU build of whisper.cpp</summary>

The built-in engine runs on the CPU. For GPU speed, install a CUDA or Vulkan
[whisper.cpp release](https://github.com/ggml-org/whisper.cpp/releases) and point the app at it:
`setx WHISPER_CLI_PATH C:\whisper\whisper-cli.exe`
</details>

Verify: `certutil -hashfile <file> SHA256` and compare with `SHA256SUMS.txt`.
Includes [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (MIT).
