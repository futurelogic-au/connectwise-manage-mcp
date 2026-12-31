import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CwManageClient } from "../api-client.js";
import { fetchAllPages } from "./paging.js";

/**
 * Company status pop-up, company type alert and contact type alert (CW 906783).
 *
 * All three are setup records shared by every company or contact that holds
 * them, so one edit changes what the whole team sees for all of them. A write
 * therefore needs confirm: true and confirmName set to the record's exact name,
 * after the number of holders has been read. There is no delete tool.
 *
 * Contact types are named by `description`; statuses and company types by
 * `name`. ConnectWise leaves an empty alert message off the record.
 */

const READ_ONLY = { readOnlyHint: true };
const SHARED_UPDATE = { readOnlyHint: false, destructiveHint: true };

type CwRecord = Record<string, unknown>;

export interface AlertKind {
  label: string;
  path: string;
  idArg: "statusId" | "typeId";
  nameField: "name" | "description";
  flagField: "notifyFlag" | "serviceAlertFlag";
  messageField: "notificationMessage" | "serviceAlertMessage";
  holders: "companies" | "contacts";
  countPath: string;
  countParams: (id: number) => Record<string, string>;
  getTool: string;
  updateTool: string;
}

export const STATUS_NOTIFICATION: AlertKind = {
  label: "company status",
  path: "/company/companies/statuses",
  idArg: "statusId",
  nameField: "name",
  flagField: "notifyFlag",
  messageField: "notificationMessage",
  holders: "companies",
  countPath: "/company/companies/count",
  countParams: (id) => ({ conditions: `status/id=${id}` }),
  getTool: "cw_get_company_status_notification",
  updateTool: "cw_update_company_status_notification",
};

export const COMPANY_TYPE_ALERT: AlertKind = {
  label: "company type",
  path: "/company/companies/types",
  idArg: "typeId",
  nameField: "name",
  flagField: "serviceAlertFlag",
  messageField: "serviceAlertMessage",
  holders: "companies",
  countPath: "/company/companies/count",
  countParams: (id) => ({ childConditions: `types/id=${id}` }),
  getTool: "cw_get_company_type_alert",
  updateTool: "cw_update_company_type_alert",
};

export const CONTACT_TYPE_ALERT: AlertKind = {
  label: "contact type",
  path: "/company/contacts/types",
  idArg: "typeId",
  nameField: "description",
  flagField: "serviceAlertFlag",
  messageField: "serviceAlertMessage",
  holders: "contacts",
  countPath: "/company/contacts/count",
  countParams: (id) => ({ childConditions: `types/id=${id}` }),
  getTool: "cw_get_contact_type_alert",
  updateTool: "cw_update_contact_type_alert",
};

function text(value: unknown) {
  return { type: "text" as const, text: JSON.stringify(value, null, 2) };
}

/** One status or type record: its id, name and alert fields. */
export function toAlertRecord(kind: AlertKind, record: CwRecord): CwRecord {
  const message = record[kind.messageField];
  return {
    recordId: record.id ?? null,
    name: record[kind.nameField] ?? null,
    [kind.flagField]: record[kind.flagField] === true,
    [kind.messageField]: typeof message === "string" ? message : "",
    ...(kind === STATUS_NOTIFICATION
      ? {
          disallowSavingFlag: record.disallowSavingFlag === true,
          customNoteFlag: record.customNoteFlag === true,
        }
      : {}),
  };
}

export async function readAlertRecord(client: CwManageClient, kind: AlertKind, id: number): Promise<CwRecord> {
  return toAlertRecord(kind, await client.get<CwRecord>(`${kind.path}/${id}`));
}

/** How many companies or contacts hold the record. Throws rather than guess. */
async function countHolders(client: CwManageClient, kind: AlertKind, id: number): Promise<number> {
  const result = await client.get<{ count?: unknown }>(kind.countPath, kind.countParams(id));
  if (typeof result?.count !== "number") {
    throw new Error(`ConnectWise returned no count of the ${kind.holders} on this ${kind.label}. Nothing was changed.`);
  }
  return result.count;
}

function registerKind(server: McpServer, client: CwManageClient, kind: AlertKind) {
  const flagWord = kind === STATUS_NOTIFICATION ? "pop-up notification" : "orange service alert banner";

  server.tool(
    kind.getTool,
    `Read the ${flagWord} of a ${kind.label} (GET ${kind.path}). With ${kind.idArg}, returns that record and how many ${kind.holders} hold it. Without it, lists every ${kind.label} with its alert fields. The record is shared by every one of those ${kind.holders}. Read-only.`,
    { [kind.idArg]: z.number().int().positive().optional().describe(`ID of the ${kind.label}`) },
    READ_ONLY,
    async (args: Record<string, unknown>) => {
      const id = args[kind.idArg] as number | undefined;
      if (id === undefined) {
        const records = (await fetchAllPages<CwRecord>(client, kind.path)).map((r) => toAlertRecord(kind, r));
        return { content: [text({ count: records.length, records })] };
      }
      const record = await readAlertRecord(client, kind, id);
      const holding = await countHolders(client, kind, id);
      return { content: [text({ ...record, [`${kind.holders}Holding`]: holding })] };
    },
  );

  server.tool(
    kind.updateTool,
    `Change the ${flagWord} of a ${kind.label} (PATCH ${kind.path}/{id}). SHARED RECORD: the change applies to every one of the ${kind.holders} that hold it. The call first reads the record and counts the ${kind.holders}. It writes only with confirm: true and confirmName set to the exact ${kind.label} name; otherwise nothing is written and the record, the count and the plan are returned. Show the user that count before confirming. Returns the values before and after, read back from ConnectWise.`,
    {
      [kind.idArg]: z.number().int().positive().describe(`ID of the ${kind.label}`),
      [kind.messageField]: z.string().optional().describe("New message text, replacing the whole message"),
      [kind.flagField]: z.boolean().optional().describe("Turn the alert on or off"),
      confirm: z.boolean().optional().describe("Must be true for the write. Omitted or false makes no write"),
      confirmName: z
        .string()
        .optional()
        .describe(`The exact ${kind.label} name, as read. A missing or different name writes nothing`),
    },
    SHARED_UPDATE,
    async (args: Record<string, unknown>) => {
      const id = args[kind.idArg] as number;
      const changes: CwRecord = {};
      for (const field of [kind.messageField, kind.flagField]) {
        if (args[field] !== undefined) changes[field] = args[field];
      }
      if (Object.keys(changes).length === 0) {
        return {
          content: [
            text({
              updated: false,
              refused: true,
              message: `Pass ${kind.messageField} or ${kind.flagField}. Nothing was changed.`,
            }),
          ],
          isError: true,
        };
      }

      const before = await readAlertRecord(client, kind, id);
      const holding = await countHolders(client, kind, id);
      const shared = { [`${kind.holders}Holding`]: holding };

      if (args.confirm !== true || typeof before.name !== "string" || args.confirmName !== before.name) {
        const message =
          args.confirm !== true
            ? "No write was made. Pass confirm: true and confirmName to make this change."
            : "No write was made. confirmName does not match the record's name exactly.";
        return {
          content: [
            text({
              updated: false,
              refused: true,
              message,
              confirmNameRequired: before.name,
              ...shared,
              before,
              planned: changes,
            }),
          ],
          isError: true,
        };
      }

      const operations = Object.entries(changes)
        .filter(([field, value]) => before[field] !== value)
        .map(([path, value]) => ({ op: "replace", path, value }));
      if (operations.length === 0) {
        return {
          content: [
            text({ updated: false, message: "The record already holds these values. Nothing was written.", ...shared, before }),
          ],
        };
      }

      await client.patch(`${kind.path}/${id}`, operations);
      const after = await readAlertRecord(client, kind, id);
      const mismatches = Object.keys(changes).filter((field) => after[field] !== changes[field]);
      return {
        content: [
          text({
            updated: mismatches.length === 0,
            verified: mismatches.length === 0,
            ...(mismatches.length > 0 ? { mismatches } : {}),
            ...shared,
            before,
            after,
          }),
        ],
        isError: mismatches.length > 0,
      };
    },
  );
}

export function registerServiceAlertTools(server: McpServer, client: CwManageClient) {
  for (const kind of [STATUS_NOTIFICATION, COMPANY_TYPE_ALERT, CONTACT_TYPE_ALERT]) {
    registerKind(server, client, kind);
  }
}
