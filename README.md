# iCloud Calendar for Obsidian

A read-only calendar view for your private iCloud calendars. It connects directly from Obsidian to Apple's CalDAV service; there is no intermediary service.

## Setup

1. Enable **iCloud Calendar** under **Settings → Community plugins**.
2. At [account.apple.com](https://account.apple.com/), open **Sign-In and Security → App-Specific Passwords** and create a password for Obsidian. Two-factor authentication must be enabled.
3. In Obsidian, open **Settings → iCloud Calendar** and enter your Apple Account email.
4. In **App-specific password**, create or select an Obsidian secret and paste the generated password as its value.
5. Select **Test connection**, then use the calendar ribbon icon or the **Open iCloud Calendar** command.

The password value is stored through Obsidian SecretStorage. Only the secret's name is saved in this plugin's `data.json`.

## Features

- Month and agenda views
- Recurring-event expansion through CalDAV
- Multiple iCloud calendars and per-calendar visibility toggles
- Event details, locations, and links
- Configurable first day of the week and automatic refresh
- Read-only access: the plugin never creates, changes, or deletes calendar events
