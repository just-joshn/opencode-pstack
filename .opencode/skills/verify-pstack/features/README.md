# pstack feature map

| Feature                                                   | Drive                                              |
| --------------------------------------------------------- | -------------------------------------------------- |
| [Install and discover pstack](installation.md)            | Private OpenCode, installed npm tarball            |
| [Enter and persist poteto mode](mode.md)                  | Native commands and session history                |
| [Configure models](models.md)                             | Private provider catalog, optional live accounts   |
| [Delegate work](workers.md)                               | Native agents, worktrees, and two private servers  |
| [Manage runs and read history](runs.md)                   | Native tools, Git, and the pstack RPC              |
| [Wake runs and receive webhooks](automations.md)          | Native timers, MCP events, and HTTP                |
| [Run a playbook](playbooks.md)                            | Live model with a disposable GitHub fixture        |
| [Use bundled skills](skills.md)                           | Native attachments and model behavior fixtures     |
| [Build and check verification artifacts](verification.md) | Native skills and shipped command-line tools       |
| [Set up and run Benny](benny.md)                          | Private Slack fixture and disposable issue tracker |

Use [the verification skill](../SKILL.md) for launch, evidence, and cleanup. Run `inventory` after changes to a command, agent, skill, playbook, or Benny entry. Also review `plugins/pstack/index.ts`, the tool schemas in `plugins/pstack/src/`, and each shipped command-line entry point for behaviors that do not have a Markdown entry.
