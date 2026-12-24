---
kiroshi: major
kiroshi-docs: major
---

Remove Agent enrollment codes so requesting enrollment and owner approval is the only way to add an Agent. Remove the POST /api/agents/enrollment-codes endpoint, the enrollment-code form on /controller, enrollment-codes.json, the agent.enroll-code configuration setting (along with --agent-enroll-code-* flags and KIROSHI_AGENT_ENROLL_CODE_* variables), and the code field of the Agent enroll message. Remove any agent.enroll-code entries from config.yml and --agent-enroll-code-* flags before upgrading; startup now fails on leftover YAML or CLI code settings. Already-enrolled Agents keep working without re-enrolling, and unenrolled Controllers or Agents older than 0.2.1 can no longer enroll with 0.3.0.
