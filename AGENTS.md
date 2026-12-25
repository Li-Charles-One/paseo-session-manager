# Paseo Session Manager — Engineering Redlines

## Paseo Plugin Runtime Boundaries (Compile-Enforced)
1. **Entry & Directory Isolation**:
   - `index.client.tsx` & `client/`: Paseo app bundle (web, desktop, iOS, Android). NEVER import `server/`, `node:*`, or `@getpaseo/plugin/server`.
   - `index.server.ts` & `server/`: Daemon subprocess (Node 22+). NEVER import `client/`, `react`, `react-native`, or `@getpaseo/plugin/client`.
   - `shared/`: Zod contracts, pure TypeScript types, and pure runtime-agnostic helpers only.
   - NO extra code files in the plugin root (only `index.client.tsx` and `index.server.ts`).
   - NEVER import Paseo internals (`@getpaseo/server/*`, `@getpaseo/plugin/client/host`).
2. **Cross-Platform React Native UI**:
   - Use only `react-native` primitives (`View`, `Text`, `Pressable`, `TextInput`, `StyleSheet`) and `@getpaseo/plugin/client/ui` (`Modal`, `SidebarRow`, `Icon`, `ProviderIcon`, `ProjectIcon`, `ScrollView`, `FlatList`, `Loading`, `SettingsSection`, `SettingsCard`, `SettingsSwitch`, `useToast`, `copyText`).
   - Zero HTML tags, `className`, `onClick`, or DOM globals outside `client/web.ts`.
   - Every color from `theme.colors.*`, every typography scale from `theme.fontSize.*` with numeric fallbacks.
   - Responsive `layout.compact` support for narrow windows and phones.
3. **Destructive Safety & Zero Corruption**:
   - SQLite reads MUST use built-in `node:sqlite` (`DatabaseSync`) in read-only mode with WAL fallback and busy retry. Zero native addon dependencies.
   - Deletions MUST invoke official CLI commands via `@getpaseo/plugin/server` `execCommand` with argv arrays (NEVER shell string interpolation) and strict ID validation.
   - Active/running/unarchived Paseo sessions, active CLI sessions, and the caller's own session (`PASEO_AGENT_ID` / `ANTIGRAVITY_CONVERSATION_ID`) MUST be hard-protected in both preview and execution (TOCTOU re-check before execution).
   - Cascade cleanup MUST strictly delete Paseo agents FIRST, then underlying CLI sessions and native subagents.
4. **UX Self-Explanatory Principle**:
   - User-facing Chinese copy must be plain, concrete, and jargon-free (no `timeline_scopes`, `rollout`, `ACP`, `thread_spawn`, `WAL`).
   - Every destructive button explains what will be deleted, what stays protected, and how much disk space will be freed.
