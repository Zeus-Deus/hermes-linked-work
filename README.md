# Linked Work for Hermes Desktop

Ask another Hermes profile to take a task, even on a different computer. Follow its progress and get the reply in the chat you started from. You choose which files to send and whether to apply the changes.

![Review the task, destination and model before starting a thread on Studio](docs/screens/review.png)

| Follow five tasks in parallel | Review a change before applying it |
| :---: | :---: |
| [![Four replies are back and one check is still running](docs/screens/progress.png)](docs/screens/progress.png) | [![A worker returned a change to version.txt for review](docs/screens/changes.png)](docs/screens/changes.png) |

## Install

In Hermes Desktop, open **Manage plugins → Install from Git** (+), paste `Zeus-Deus/hermes-linked-work` and click **Install**. That turns on both the plugin and its Desktop UI.

Try *Use Linked Work to ask Studio’s tester to reply READY.* Name your device and profile or pick them in the review card, then click **Start thread**.

Text tasks need no setup on the worker. For files, approve the receiving profile in the chat when prompted. Keep Desktop connected for replies.

<details>
<summary>Terminal install</summary>

```sh
hermes plugins install Zeus-Deus/hermes-linked-work --enable
```

The CLI enables the current profile only. Turn on **Linked Work** once under **Manage plugins → Installed**. No reinstall needed.

</details>

## Uninstall

```sh
hermes plugins remove hermes-linked-work
```

This removes the plugin from the current profile, not other profiles or saved work.

[Setup, file sharing and recovery](GUIDE.md) · 0.7.2 preview · Screenshots from Linux with demo profiles and scripted replies.
