/**
 * Shared MCP server factory for ConnectWise Manage.
 *
 * This module is **side-effect free** (importing it never starts a transport),
 * so it can be reused by every entrypoint:
 * - `index.ts`  — stdio + Node HTTP transport
 * - `worker.ts` — Cloudflare Workers (Web Standard) transport
 *
 * Credentials are resolved per request, in order:
 * 1. An explicit `CwManageConfig` override (gateway mode / Workers headers /
 *    entra-keys mode).
 * 2. `getConfig()` reading from `process.env` (env mode).
 *
 * entra-keys mode never reaches step 2: a caller with no keys gets
 * `createRefusingMcpServer()`, which holds no credentials at all.
 *
 * `tools/list` and `initialize` work without credentials; when no config is
 * available, only a single diagnostic `cw_test_connection` tool is registered,
 * so credential-requiring calls fail with a clear, graceful message.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { getConfig, CwManageClient, type CwManageConfig } from "./api-client.js";
import { registerCardResources } from "./resources.js";
import { registerTicketTools } from "./tools/tickets.js";
import { registerCompanyTools } from "./tools/companies.js";
import { registerContactTools } from "./tools/contacts.js";
import { registerProjectTools } from "./tools/projects.js";
import { registerTimeEntryTools } from "./tools/time-entries.js";
import { registerScheduleTools } from "./tools/schedule.js";
import { registerMemberTools } from "./tools/members.js";
import { registerConfigurationTools } from "./tools/configurations.js";
import { registerServiceTools } from "./tools/service.js";
import { registerActivityTools } from "./tools/activities.js";
import { registerCatalogTools } from "./tools/catalog.js";
import { registerProcurementTools } from "./tools/procurement.js";
import { registerHealthTools } from "./tools/health.js";
import { registerAgreementTools } from "./tools/agreements.js";
import { registerOpportunityTools } from "./tools/opportunities.js";
import { registerFinanceProcurementTools } from "./tools/finance-procurement.js";
import { registerTicketTaskTools } from "./tools/ticket-tasks.js";
import { registerTicketMergeTools } from "./tools/ticket-merge.js";
import { registerCompanyTypeTools } from "./tools/company-types.js";
import { registerAgreementExclusionTools } from "./tools/agreement-exclusions.js";
import { registerExpenseTools } from "./tools/expenses.js";
import { registerExpenseReportTools } from "./tools/expense-reports.js";
import { registerSetupTools } from "./tools/setup.js";
import { registerSetupWriteTools } from "./tools/setup-writes.js";
import { registerTemplateTools } from "./tools/templates.js";
import { registerTimeSheetTools } from "./tools/time-sheets.js";
import { registerServiceAlertTools } from "./tools/service-alerts.js";
import { registerServiceNoteTools } from "./tools/service-notes.js";
import { registerServiceContextTools } from "./tools/service-context.js";

export type { CwManageConfig };

/**
 * Build a validated CwManageConfig from raw values.
 * Returns `{ config }` on success or `{ error }` when required fields are
 * missing. Shared by every transport (Node HTTP headers, Workers headers).
 */
export function buildConfig(
  companyId: string | undefined,
  publicKey: string | undefined,
  privateKey: string | undefined,
  clientId: string | undefined,
  baseUrl?: string,
): { config?: CwManageConfig; error?: string } {
  if (!companyId || !publicKey || !privateKey || !clientId) {
    return {
      error:
        "Missing credentials: X-CW-Company-Id, X-CW-Public-Key, X-CW-Private-Key, X-CW-Client-Id (or CW_MANAGE_* environment variables)",
    };
  }

  const resolvedBaseUrl = (
    baseUrl || "https://api-na.myconnectwise.net"
  ).replace(/\/+$/, "");

  return {
    config: {
      baseUrl: resolvedBaseUrl,
      companyId,
      publicKey,
      privateKey,
      clientId,
    },
  };
}

/**
 * Resolve per-request gateway credentials from a header accessor.
 *
 * Works with any transport: pass a getter that returns a (lowercased) header
 * value. Returns `{ config }` on success, or `{ error }` when required headers
 * are missing.
 */
export function resolveGatewayConfig(
  getHeader: (lowerName: string) => string | undefined,
): { config?: CwManageConfig; error?: string } {
  const result = buildConfig(
    getHeader("x-cw-company-id"),
    getHeader("x-cw-public-key"),
    getHeader("x-cw-private-key"),
    getHeader("x-cw-client-id"),
    getHeader("x-cw-url"),
  );
  // The caller picks this URL, so the client checks it before every request.
  if (result.config && getHeader("x-cw-url")) {
    result.config.untrustedBaseUrl = true;
  }
  return result;
}

/**
 * Create a fresh MCP server instance with all handlers registered.
 * Called once for stdio, or per-request for HTTP / Workers transports.
 *
 * @param configOverride - Optional config (gateway mode / Workers headers).
 *   When provided, the client is built from it instead of reading process.env.
 */
export function createMcpServer(configOverride?: CwManageConfig): McpServer {
  const server = newServer();

  const config = configOverride ?? getConfig();

  if (!config) {
    // Register a single diagnostic tool so the client gets a clear error
    server.tool(
      "cw_test_connection",
      "Test the connection to ConnectWise Manage.",
      {},
      async () => ({
        content: [
          {
            type: "text",
            text: [
              "Error: Missing ConnectWise Manage credentials.",
              "",
              "Required environment variables:",
              "  CW_MANAGE_COMPANY_ID        - Your ConnectWise company identifier",
              "  CW_MANAGE_PUBLIC_KEY        - API member public key",
              "  CW_MANAGE_PRIVATE_KEY       - API member private key",
              "  CW_MANAGE_CLIENT_ID         - Client ID from ConnectWise Developer Portal",
              "",
              "Optional:",
              "  CW_MANAGE_URL               - API base URL",
              "    Cloud:       https://api-na.myconnectwise.net (default)",
              "                 https://api-eu.myconnectwise.net",
              "                 https://api-au.myconnectwise.net",
              "    Self-hosted: https://cwm.yourcompany.com",
              "  CW_MANAGE_REJECT_UNAUTHORIZED - Set to 'false' for self-signed certs",
            ].join("\n"),
          },
        ],
        isError: true,
      }),
    );
    return server;
  }

  registerAllTools(server, new CwManageClient(config));

  return server;
}

/**
 * A server that lists every tool and answers every tool call with `message` as
 * a tool error. It holds no credentials and makes no ConnectWise request.
 *
 * Used in entra-keys mode so a signed-in person with no keys can still connect,
 * and is told why a tool did not run.
 */
export function createRefusingMcpServer(message: string): McpServer {
  const server = newServer();
  registerAllTools(server, new RefusingClient(message));
  // Replaces the SDK's own tool dispatch, so no tool handler runs.
  server.server.setRequestHandler(CallToolRequestSchema, async () => ({
    content: [{ type: "text" as const, text: message }],
    isError: true,
  }));
  return server;
}

/** The backstop for the refusing server: any request it is asked to make throws. */
class RefusingClient extends CwManageClient {
  constructor(private readonly refusal: string) {
    super({ baseUrl: "", companyId: "", publicKey: "", privateKey: "", clientId: "" });
  }

  override async request<T = unknown>(): Promise<T> {
    throw new Error(this.refusal);
  }
}

function newServer(): McpServer {
  const server = new McpServer(
    {
      name: "connectwise-manage-mcp",
      version: "1.4.0",
    },
    {
      capabilities: {
        extensions: {
          "io.modelcontextprotocol/ui": {},
        },
      },
    }
  );

  // MCP Apps (SEP-1865): the ui:// ticket card is static embedded HTML, so it
  // is served with or without credentials (hosts may prefetch it).
  registerCardResources(server);

  return server;
}

function registerAllTools(server: McpServer, client: CwManageClient): void {
  registerTicketTools(server, client);
  registerCompanyTools(server, client);
  registerContactTools(server, client);
  registerProjectTools(server, client);
  registerTimeEntryTools(server, client);
  registerScheduleTools(server, client);
  registerMemberTools(server, client);
  registerConfigurationTools(server, client);
  registerServiceTools(server, client);
  registerActivityTools(server, client);
  registerCatalogTools(server, client);
  registerProcurementTools(server, client);
  registerHealthTools(server, client);
  registerAgreementTools(server, client);
  registerOpportunityTools(server, client);
  registerFinanceProcurementTools(server, client);
  registerTicketTaskTools(server, client);
  registerTicketMergeTools(server, client);
  registerCompanyTypeTools(server, client);
  registerAgreementExclusionTools(server, client);
  registerExpenseTools(server, client);
  registerExpenseReportTools(server, client);
  registerSetupTools(server, client);
  registerSetupWriteTools(server, client);
  registerTemplateTools(server, client);
  registerTimeSheetTools(server, client);
  registerServiceAlertTools(server, client);
  registerServiceNoteTools(server, client);
  registerServiceContextTools(server, client);
}
