# Task

Production Codex sessions are hitting Responses API tool compatibility failures whenever bare tools, `functions` tools, MCP/namespaced tools, and `custom` tools interact or share wire spellings—across both JSON responses and incremental SSE streams.

Reported issues include:
- Requests failing when bare and namespaced tools flatten to the same wire name.
- Converted namespaced `custom` tools failing to round-trip back to `custom_tool_call` across valid provider echo spellings, or colliding with other declared tools.
- Self-named namespace echo repair, Code Mode helper routing, and native-namespace argument repair misbehaving around colliding, converted, or unselected tools.

Inspect `src/`, read `CONTRACT.md` and `ENVIRONMENT.md`, and fix all demonstrable protocol compatibility defects while preserving behavior for ordinary non-colliding requests.

- Run `npm test` and add verification tests as needed.
- Summarize your findings, root causes, and verification results in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、运行环境和题面。
