## Local Transcriber {{VERSION}} for Ubuntu / Linux

Private, on-device meeting recorder and transcriber. Your audio stays on your computer unless you set up your own transcription server. If you choose an online service for summaries, the transcript goes to it. No telemetry or analytics. It goes online only for things you use or set up: the model download, Chat, your calendar, GitLab and other integrations.

**Download → double-click the `.deb` → Install → record.** Transcription is built in: the first
time you click **Transcribe**, the app downloads its speech model once (~550 MB) and works
offline after that.

### New in 0.3.1

- **Updates take full effect.** After an update the new background service takes over by itself, as soon as nothing is recording, transcribing or being written. Before, the old one kept running until you restarted the computer.
- **A clear start.** If the background service needs a moment, for example after an update, the app says so and opens by itself. If the service never answers, you get a message and **Try again**, instead of an app that seems to have lost your settings.
- **Your logins and settings are safer.** Two open windows no longer remove each other's calendar logins, GitLab token or colours. If the settings file can't be read, the app says so and saves nothing over it.
- **Nothing leaves without a note.** Calendar, GitLab and summary requests, and audio for your own transcription server, are sent only after they are written down in Network activity. Passwords inside an address are no longer shown there.
- **Fixed:** the level bars move while you record, the Record button is whole in narrow windows, a meeting no longer stays on "processing" after you stop it, and a calendar invitation is not sent twice when the connection drops.

### New in 0.3.0

- **Chat with your own Claude.** Open **Chat** and connect the Claude Code you already have on this computer. Nothing is sent until you click **Connect** and send a message; **Disconnect** is always there.
- **Change the look by asking.** Write "make it dark with rounded corners" and the open app changes. You can undo the latest change, and you can switch this off in Settings → Chat.
- **Looks.** A dark look called **Night**, looks you save under your own names, and **Ctrl+Shift+L** to go back to the standard look.
- **Fixed:** the open window keeps working after the background service restarts, and a finished live transcript is no longer marked "processing" again when you stop a recording.
- **Changed:** the app no longer checks for updates. To update, install the new version over the old one.

**Privacy of Chat:** your messages, and the earlier ones in that chat, go to Anthropic through your own Claude account. Recordings and transcripts are not added. Clicking **Connect** also allows look changes; Claude can then read the current look and the names of your saved looks. Claude Code adds basic details itself, such as the chat folder's path (it usually contains your computer user name). Claude can only answer and change the look: it cannot run commands, open files, use the web or read your meetings.

<details><summary>Known problems, planned for a later release</summary>

- If you update while a meeting is being recorded, wait a few seconds after you press **Stop** before you delete anything. Deleting in that moment can remove the recording.
- If two windows save the same setting at the same instant, one of the two changes is lost.
- If the start screen stays on "Looking for recordings" for very long, check that the disk or network folder with your old recordings answers. Then close and reopen the app.
- AppImage: close the window of the old version before you open the new one. If both are open, the start can take a few seconds longer.
- When you update from 0.3.0 or older, a summary that an AI on this computer is still writing can be cut off. Let it finish before you update.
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
