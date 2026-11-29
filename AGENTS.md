# Project instructions

- Only create release packages when the user explicitly asks to package or publish a build. Do not package automatically after edits, fixes, tests, or builds used for verification.
- For each packaging request, produce exactly one Windows executable directly in `D:/GameShare/release` (the repository sibling `../release`). Name it `GameShare v<version>.exe` using the actual app version, for example `GameShare v1.7.2.exe`.
- Do not produce ZIP archives, installers, release subdirectories, or companion files such as `cloudflared.exe`, license copies, or readme files for that packaging request.
- Ordinary work may run relevant checks and compile when needed; compilation is not permission to produce a distributable package.
- Deliver changes promptly for the user to verify. Run regression tests or launch the app to verify behavior only when the user explicitly asks for testing.
- Do not move or delete existing release artifacts unless requested.
