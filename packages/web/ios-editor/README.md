# iOS editor script

The script the iOS app (`apps/apple`) injects into its editor web view: CodeMirror 6 and `y-codemirror.next` bound to the page's Yjs document, with the same building blocks as the web editor.

```bash
pnpm --filter @crowi/web build:ios-editor
```

This writes `apps/apple/Crowi.swiftpm/Sources/CrowiApp/Resources/collab-editor.bundle`. The file is generated, git-ignored and never committed: build it before building the app.

Remote changes are held while an input method is composing by `collabCompositionHold` (`../src/components/editor/composition-hold.ts`), the same plugin the web editor uses. The build fails if the web editor's assembly, the API client, React or `@crowi/api-contract` end up in the script (`bundle-guard.ts`).
