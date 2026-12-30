# UI round 1

- Captured after `paseo plugin reload paseo-session-manager` on 2026-12-30.
- The after screenshot was captured through CUA in Paseo Desktop after opening `会话清理`.
- Visible result was the native dark Paseo layout, with the session manager showing the CLI inventory and search field. Live workspace counts are omitted because they change with active sessions and are not a UI performance metric.
- UI changes were deliberately conservative. Search filtering now yields to input with `useDeferredValue`, and tree membership checks use `Set.has`.
- A final screenshot was captured through CUA after the round 2 reload with the manager open. Counts are omitted for the same reason. No visual regression was observed in the native layout.
