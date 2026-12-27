# Linked Work for Hermes Desktop

Ask another Hermes profile to take a task, even on a different computer. Follow its progress and get the reply in the chat you started from. You choose which files to send and whether to apply the changes.

![Review the task, destination and model before starting a thread on Studio](docs/screens/review.png)

| Follow five tasks in parallel | Review a change before applying it |
| :---: | :---: |
| [![Four replies are back and one check is still running](docs/screens/progress.png)](docs/screens/progress.png) | [![A worker returned a change to version.txt for review](docs/screens/changes.png)](docs/screens/changes.png) |

## Install

With Git and a recent Hermes Desktop, run this locally. No build step is needed.

```sh
hermes plugins install Zeus-Deus/hermes-linked-work --enable
```

1. In **Manage plugins → Installed**, turn on **Linked Work**.
2. Open **Manage linked devices** from the command palette and enable the profiles you trust. [Missing a package source?](GUIDE.md#install-from-github)
3. In a new chat, try *Use Linked Work to ask Studio’s tester to reply READY.* Substitute your device and profile names, review the card and click **Start thread**.

Keep Desktop connected for replies. Each profile uses its own permissions and model credits.

## Uninstall

```sh
hermes plugins remove hermes-linked-work
```

This removes the plugin from the current profile, not other profiles or saved work.

[Setup, file sharing and recovery](GUIDE.md) · 0.7.0 preview · Screenshots from Linux with demo profiles and scripted replies.
