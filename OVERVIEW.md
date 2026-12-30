# CLI Session Manager

CLI Session Manager gives Paseo one view of local sessions from Paseo and supported CLI providers. It can inspect archived and active records, show the relationship between a Paseo session and its underlying CLI record, and request provider-native cleanup for selected records.

## Supported environment

- Paseo `>=0.22.4`
- Local providers currently supported by this plugin are Antigravity, Codex, OpenCode, and Claude
- The plugin follows Paseo's active application language and provides English and Simplified Chinese resources

## Behavior

The plugin reads local Paseo session data and provider session databases or files. It checks local process state to protect running sessions. Delete, archive, restore, and compaction actions use the provider's native command or storage format. Before cleanup, the plugin shows the records selected for deletion and the records protected by the safety rules.

Running sessions, current sessions, unarchived sessions, and sessions with active children are protected from cleanup. The settings screen controls whether cleanup also removes related CLI records and whether disk leftovers are included in the one-click cleanup view.

## Data and permissions

The plugin operates on the local files and processes used by Paseo and the supported CLI providers. It does not send session content to a remote service, request credentials, or install software. Provider-native delete operations can be irreversible for the selected local records.

The available providers and their local storage layouts can vary by provider version. A provider that is not installed or whose storage layout is unavailable is shown as unavailable. The plugin only acts on records selected through the cleanup confirmation flow.
