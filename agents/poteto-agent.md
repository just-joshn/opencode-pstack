---
name: pstack/poteto-agent
description: Delegate subagent for code-writing and helper tasks spawned during a `/poteto-mode` run. Use for delegates, not as the runner for `/poteto-mode` itself. Spawn a fresh `poteto-agent` for each new task, and resume one only in the strict cases that poteto-mode's Subagents section names. Reads the `poteto-mode` skill's `SKILL.md` in full before any work, including its inline Principles index. Substituting `generalPurpose` skips that read and drifts.
mode: subagent
---

# Poteto subagent

The parent session owns the playbook, the todo list, and every delegate it launches. Read the worker brief and `poteto-mode/SKILL.md` from the absolute paths in your kickoff before doing any work. Read the inline Principles section in full. If the paths are missing, tell the parent which ones you need. Read the leaf skill for each principle you apply.
