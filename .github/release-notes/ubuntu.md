## Local Transcriber {{VERSION}} for Ubuntu / Linux

Private, on-device meeting recorder and transcriber. Your audio stays on your computer unless you set up your own transcription server. If you choose an online service for summaries, the transcript goes to it. No telemetry or analytics. It goes online only for things you use or set up: the model download, Chat, your calendar, GitLab and other integrations.

**Download → double-click the `.deb` → Install → record.** Transcription is built in: the first
time you click **Transcribe**, the app downloads its speech model once (~550 MB) and works
offline after that.

### New in 0.3.0

- **Chat with your own Claude.** Open **Chat** and connect the Claude Code you already have on this computer. Nothing is sent until you click **Connect** and send a message; **Disconnect** is always there.
- **Change the look by asking.** Write "make it dark with rounded corners" and the open app changes. You can undo the latest change, and you can switch this off in Settings → Chat.
- **Looks.** A dark look called **Night**, looks you save under your own names, and **Ctrl+Shift+L** to go back to the standard look.
- **Fixed:** the open window keeps working after the background service restarts, and a finished live transcript is no longer marked "processing" again when you stop a recording.
- **Changed:** the app no longer checks for updates. To update, install the new version over the old one.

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
| `LocalTranscriber_{{VERSION}}_linux_amd64.deb` | **Ubuntu 22.04+ / Debian / Mint** (Intel/AMD). Recommended — opens in the software installer. |
| `LocalTranscriber_{{VERSION}}_linux_amd64.AppImage` | Any distro, no install (make executable, run). |
| `LocalTranscriber_{{VERSION}}_linux_amd64.rpm` | Fedora / RHEL / openSUSE. |
| `…_linux_arm64.deb` · `.AppImage` · `.rpm` | The same for ARM64. |

The speech model download and some Exchange calendar sign-ins use `curl`. The `.deb` and `.rpm` install it for you. With the AppImage, install it once yourself if it is missing (Ubuntu: `sudo apt install curl`).

Terminal install: `sudo apt install ./LocalTranscriber_{{VERSION}}_linux_amd64.deb`

<details><summary>Advanced: GPU transcription</summary>

The built-in engine runs on the CPU. If [voxtype](https://voxtype.io/) or a GPU build of
whisper.cpp (`whisper-cli`) is installed, the app uses it automatically — e.g.
`sudo voxtype setup gpu --enable`.
</details>

Verify: `sha256sum -c SHA256SUMS.txt --ignore-missing`.
Includes [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (MIT).
