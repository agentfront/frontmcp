---
name: New plugin or adapter
about: Propose a new official plugin or adapter before you write it
title: ''
labels: ''
assignees: ''
---

<!--
Two cases need no new package: a service that already has an MCP server (App.remote), and an API with an OpenAPI
document (the OpenAPI adapter). An adapter for one service is best as your own npm package, and needs no issue here.
docs/contributing/plugins-and-adapters.md says more.
-->

**Plugin or adapter**
Which of the two, and the name you have in mind.

**What it is for**
The problem it solves, and which servers would use it. Why should it be an official package rather than a community one?

**What you tried**
Did you try `App.remote(...)`, the OpenAPI adapter, an existing plugin, or plain tools? What was missing?

**How it would be used**
A short example of an app with it, and the main options with their defaults.

**Callers, secrets and network**

- What it keeps from one call to the next, and who can read it back:
- The keys or tokens it needs, and where they come from:
- The systems it connects to, and who sets their addresses:

**Who will work on it**
Do you want to write it yourself? Can you help to keep it working later?
