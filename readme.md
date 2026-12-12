# Session Tabs Companion

Find your local Codex sessions, see which replies are unread, and check when your usage resets from a single sidebar in VS Code. This extension is independently maintained.

**[Download v0.3.2 (.vsix)](https://github.com/moosigamertnt/codex-session-tabs/releases/download/v0.3.2/mostafayousefi.codex-session-tabs-0.3.2.vsix)** · [Release notes and installation guide](https://github.com/moosigamertnt/codex-session-tabs/releases/tag/v0.3.2)

In VS Code, open Extensions → **Install from VSIX…** and select the downloaded file.

![Session Tabs Companion preview showing Codex usage limits and session status filters](images/preview.png)

*Illustrative preview with demo data, based on the extension’s sidebar layout.*

## Get started

1. Use desktop VS Code 1.96.2 or later with the [official Codex extension](https://marketplace.visualstudio.com/items?itemName=openai.chatgpt) enabled.
2. Open **Session Tabs** from the Activity Bar.
3. Use **+** to start a conversation or select a session to reopen it in the Codex editor. Use **Refresh** to fetch current usage.

Sessions are sorted by your latest message. The **Working** and **Unread** filters help you find active sessions and completed replies. Open a conversation from the list to mark its reply as read. To link a new draft to read tracking after sending your first message, open the resulting session from the list.

## Usage and reset credits

The sidebar shows the remaining usage and next reset time reported by Codex. Availability depends on your plan and sign-in state. For accounts with a banked reset, the sidebar shows the available count and expiration when Codex supplies it. **Use reset credit** asks for confirmation before spending one available credit.

Choose **English**, **فارسی**, or **Auto** at the top of the panel. English aligns left and shows Gregorian dates in your system time zone. فارسی aligns right and shows Solar Hijri dates in Tehran time. Auto follows your VS Code language when Persian is selected and uses English otherwise.

## Data and compatibility

- Session titles and activity come from the local Codex session index and logs in `CODEX_HOME` or `~/.codex`. The sidebar can include sessions from other folders on your machine.
- Read markers are stored in VS Code extension state. Session files are read locally and the extension sends no telemetry. Usage and reset actions use the installed Codex app server and its existing sign-in.
- The package uses the official Codex extension as installed. Editor tabs, tab titles, and usage availability depend on that extension. Cloud-only sessions are outside the local session list.
- This release was tested on macOS with desktop VS Code and the official Codex extension. VS Code for the Web and remote Codex runtimes are outside that test coverage.

If a new Codex editor shows **Codex could not start** after you immediately switch to another tab, close the failed editor and open a new one. Give the official editor time to load before switching tabs.

## Copyright and permissions

Copyright © 2026 mostafayousefi. All rights reserved. Official downloads are
available from this repository for personal use. Share the GitHub link.
Redistribution requires written permission, subject to applicable law and
the GitHub Terms of Service. See [LICENSE.md](LICENSE.md).
