# Task

Plugin manifests that declare exact HTTP(S)/WS(S) origins in `network.hosts` (for example `http://127.0.0.1:48731`, `ws://127.0.0.1:48731`, `https://api.example.com:8443`, `wss://stream.example.com`, or `http://[::1]:8080`) are failing MCP Apps UI validation at install and runtime, and installation consent diffing fails to detect new exact-origin UI permissions.

Inspect the codebase (`src/`), read `CONTRACT.md` and `ENVIRONMENT.md`, and fix all demonstrable defects across manifest validation, CSP domain sanitization, exact-origin authorization, and consent diffing while preserving all security boundaries and legacy domain compatibility.

- Run `npm test` and add thorough verification tests as needed.
- Document your findings, root causes, and verification results in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、运行环境和题面。
