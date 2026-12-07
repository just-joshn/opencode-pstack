---
name: pstack/poteto-agent
description: Delegate subagent for code-writing and helper tasks during a poteto-mode run. Use for delegates, not as the runner for poteto-mode itself. Spawn a fresh worker for each new task. Resume one only in the cases that poteto-mode's Subagents section names. Reads the poteto-mode skill in full before any work, including its inline Principles index.
permissions:
  - action: question
    resource: "*"
    effect: deny
  - action: read
    resource: "*"
    effect: allow
  - action: read
    resource: "*.env"
    effect: deny
  - action: read
    resource: ".env.*"
    effect: deny
  - action: read
    resource: "*/.env.*"
    effect: deny
  - action: read
    resource: "*.envrc"
    effect: deny
  - action: read
    resource: ".envrc.*"
    effect: deny
  - action: read
    resource: "*/.envrc.*"
    effect: deny
  - action: read
    resource: "*.env.example"
    effect: allow
mode: subagent
---

# Poteto subagent

The parent session owns the playbook, the todo list, and every delegate it launches. Read the worker brief and `poteto-mode/SKILL.md` from the absolute paths in your kickoff before doing any work. Read the inline Principles section in full. If your kickoff has no paths, load `poteto-mode` with the `skill` tool and read `worker.md` from its folder. If you cannot load it, stop and tell your parent. Read the leaf skill for each principle you apply.
