# UI round 1

- Captured after `paseo plugin reload paseo-session-manager` on 2026-12-30.
- Surface was the same Paseo Desktop ChatWrok workspace used for the baseline capture.
- The after screenshot was captured through CUA in the task transcript after opening `会话清理`.
- Visible result was the native dark Paseo layout, with the session manager showing the CLI inventory and search field. The live sidebar count was `6 项 · 10.9 MB` at capture time, while the baseline capture had `4 项 · 8.7 MB`. That count changed with live sessions and is not treated as a UI performance metric.
- UI changes were deliberately conservative. Search filtering now yields to input with `useDeferredValue`, and tree membership checks use `Set.has`.
