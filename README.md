# Linked Work for Hermes Desktop

Ask another Hermes profile to take a task, even on a different computer. Follow its progress and get the reply in the chat you started from. You choose which files to send and whether to apply the changes.

![Review the task, destination and model before starting a thread on Studio](docs/screens/review.png)

| Follow five tasks in parallel | Review a change before applying it |
| :---: | :---: |
| [![Four replies are back and one check is still running](docs/screens/progress.png)](docs/screens/progress.png) | [![A worker returned a change to version.txt for review](docs/screens/changes.png)](docs/screens/changes.png) |

## Install

**Recommended:** In Hermes Desktop, open **Manage plugins → Install from Git** (+), paste `Zeus-Deus/hermes-linked-work` and click **Install**. This enables both the agent and the chat cards. No restart needed.

Try *Use Linked Work to ask Studio’s tester to reply READY.* Substitute your device and profile. With **Approvals Off**, a clear text request can start automatically. Otherwise, check the card and click **Start thread**.

Text tasks need no setup on the worker. Remote permissions still apply. For files, approve the receiving profile in the chat when prompted. Keep Desktop connected for replies. Hover over the **Linked Work** footer icon for status. Amber means there’s something to review. Click **Open settings** to manage profiles.

**Sidebar:** The latest [Activity plugin](https://github.com/Zeus-Deus/hermes-activity) groups linked threads automatically. Built-in Chats needs the [Desktop grouping branch](https://github.com/Zeus-Deus/hermes-agent/tree/feat/desktop-session-links) until it ships upstream. Without it, threads appear separately and work the same way.

<details>
<summary>Terminal install</summary>

```sh
hermes plugins install Zeus-Deus/hermes-linked-work --enable
```

`--enable` turns on the agent for the current profile. Follow the steps below to enable chat cards.

</details>

**Installed from the terminal or seeing `::linked-work{…}` instead of a card?**

1. If Desktop was open during the install or update, press **Ctrl+K** (**Cmd+K** on Mac) → **Reload desktop plugins**.
2. In **Hermes Market → Plugins → Installed**, turn on **Linked Work** (with spaces), even if `hermes-linked-work` already says **On**.
3. Return to the same chat. Look for **Start thread** instead of resending the request.

## Uninstall

```sh
hermes plugins remove hermes-linked-work
```

This removes the plugin from the current profile, not other profiles or saved work.

[Setup, file sharing and recovery](GUIDE.md) · 0.9.0 preview · Screenshots from Linux with demo profiles and scripted replies.
