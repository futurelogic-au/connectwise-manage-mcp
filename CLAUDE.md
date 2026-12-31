<!-- runbook-contracts: Daily-Catalyst-Runbook -->
Runbook: [[Daily-Catalyst-Runbook]] in the obsidian-Personal vault, WS2 adds ticket task tools here.

Standing stop rules:
- Do not stub ConnectWise. If credentials fail, stop and report what failed.
- Do not invent identifiers. Ids, names and paths come from the runbook or a live query.
- Report against the runbook acceptance table line by line.
- Never write a UTF-8 BOM. Read the first three bytes back.
- Australian English, no em dashes anywhere including code comments.
- Confirm before any external write.

Domain contracts:
- New tools: cw_get_ticket_tasks (GET service/tickets/{id}/tasks) and cw_update_ticket_task (PATCH service/tickets/{ticketId}/tasks/{id}, closedFlag and notes only).
- No delete operations on ticket tasks.
- Close only a task Stephan has named in the session.
- The consumer finds the open "Clearing the Decks" ticket on board 33 by summary, matched case-insensitively.
<!-- /runbook-contracts -->

<!-- runbook-contracts: ConnectWise-MCP-Tool-Batch-Runbook -->
Runbook: ConnectWise-MCP-Tool-Batch-Runbook in the FL-Leadership vault, 10-Projects/ConnectWise MCP Tool Batch/06-Runbooks. CW 904995.

Standing stop rules:
- Do not stub. If a dependency is missing, stop and report what is missing and what you would need. Never write fallback or sample data to make a test pass.
- Do not invent identifiers. Ids, names and paths come from the runbook, the spec, or a live query. If it is not in front of you, stop and ask.
- Report against the runbook acceptance table line by line, met or not met. Partial acceptance is not completion.
- Never write a UTF-8 BOM. Read the first three bytes back.
- Australian English, AUD, no em dashes anywhere including code comments.
- Confirm before any external write.

Domain contracts:
- One branch and one pull request per numbered item or group. Never merge, never force-push main.
- Every write tool takes confirm: true and reads the record back after the write.
- Every delete refuses a done record or one with time against it, and writes an internal CW ticket note naming what went and why.
- No delete tool on ticket tasks, expense entries or setup tables. No write tool on setup tables, except the named board item and subtype tools below.
- Setup-table write exception, ruled by Stephan on 09/11/2026. Reason: Ticket Categorisation (CW 908802) needs confirm-gated item, subtype and type-link writes for its TSI changes. Allowed: cw_create_board_item, cw_update_board_item and cw_update_board_subtype (its type links included). Each takes confirm: true, returns the plan and a before-image without it, and reads the record back after the write. There is no delete tool for items or subtypes. The type, subtype and item association collection is GET only in the ConnectWise contract (2026.11), so it has no write tool. Any other setup-table write still needs a new ruling recorded here. The test in setup-reads.test.ts enforces this list.
- Second setup-table write exception, from Stephan's CW 906783 brief of 30/12/2026. Reason: service staff keep approvals, VIPs, special handling and billing arrangements in ConnectWise, and Claude must update them when out of date. Allowed: cw_update_company_status_notification (notificationMessage and notifyFlag), cw_update_company_type_alert and cw_update_contact_type_alert (serviceAlertMessage and serviceAlertFlag). These are shared records: each reads the record, counts the companies or contacts holding it, writes only with confirm: true and confirmName equal to the record's exact name, and reads it back. No delete tool.
- Lean shape: id, summary, board, status, owner, company, _info.lastUpdated.
- Errors returned to the caller carry status and a reference id only, never the upstream body, a key or a token.
- TLS checking stays on by default. Never set NODE_TLS_REJECT_UNAUTHORIZED. Never widen the ConnectWise URL allowlist to pass a test.
- Each person runs on their own member's keys. A 403 is a stop: report it, never work around it.
- Live test writes only on Future Logic's own company (FLHQ, id 250) and internal CW tickets made for the test. Never a client record, never a real client contact.
- Status names are read from the board live, never hard-coded.
- Never read or edit the Claude Desktop config. Never paste or log a key.
- The ticket task contract lives in the other runbook-contracts block in this file. Build to it and do not edit that block.
<!-- /runbook-contracts -->
