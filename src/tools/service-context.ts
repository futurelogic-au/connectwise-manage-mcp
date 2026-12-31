import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CwManageClient } from "../api-client.js";
import { mapWithConcurrency } from "./paging.js";
import {
  COMPANY_TYPE_ALERT,
  CONTACT_TYPE_ALERT,
  STATUS_NOTIFICATION,
  readAlertRecord,
  type AlertKind,
} from "./service-alerts.js";
import { COMPANY_NOTES, CONTACT_NOTES, listCustomStatusNotes, listNotes } from "./service-notes.js";

/**
 * cw_get_ticket_service_context (CW 906783): everything a session needs to know
 * about a ticket's company and contact before working it, each with the record
 * id a follow-up update takes.
 *
 * A section that cannot be read is left null and named in `unread` with the
 * error, so a missing permission is reported and never reads as "none".
 */

const READ_ONLY = { readOnlyHint: true };
const DEFAULT_NOTE_LIMIT = 10;

type CwRecord = Record<string, unknown>;

export const FINANCE_NOTES_UNAVAILABLE = {
  available: false,
  reason:
    "The ConnectWise REST API exposes no finance notes field: the company finance record (/finance/companyFinance/{id}) holds billing settings only. Check ConnectWise itself.",
};

interface Ref {
  id: number;
  name: string | null;
}

function toRef(value: unknown): Ref | null {
  const ref = value as { id?: unknown; name?: unknown } | null | undefined;
  if (!ref || typeof ref.id !== "number") return null;
  return { id: ref.id, name: typeof ref.name === "string" ? ref.name : null };
}

function toRefs(value: unknown): Ref[] {
  return Array.isArray(value) ? value.map(toRef).filter((ref): ref is Ref => ref !== null) : [];
}

export function registerServiceContextTools(server: McpServer, client: CwManageClient) {
  server.tool(
    "cw_get_ticket_service_context",
    "CALL THIS FIRST on any ticket. Returns what Future Logic keeps about the ticket's company and contact for service: the company status pop-up (and this company's own text for that status), company type and contact type alert banners, flagged company notes, the most recent company notes and contact notes. Approvals, VIPs, special handling and billing arrangements live here. Every item carries its recordId for a follow-up update. complete: false means a section in unread could not be read, so do not treat it as empty. Read-only.",
    {
      ticketId: z.number().int().positive().describe("Service ticket ID"),
      noteLimit: z
        .number()
        .int()
        .positive()
        .max(100)
        .optional()
        .describe(`How many recent company notes and contact notes to return (default: ${DEFAULT_NOTE_LIMIT}). Flagged notes are all returned`),
    },
    READ_ONLY,
    async ({ ticketId, noteLimit }) => {
      const limit = noteLimit ?? DEFAULT_NOTE_LIMIT;
      const unread: { section: string; error: string }[] = [];
      const read = async <T>(section: string, work: () => Promise<T>): Promise<T | null> => {
        try {
          return await work();
        } catch (err: unknown) {
          unread.push({ section, error: err instanceof Error ? err.message : "unknown error" });
          return null;
        }
      };

      const ticket = await client.get<CwRecord>(`/service/tickets/${ticketId}`);
      const company = toRef(ticket.company);
      const contact = toRef(ticket.contact);

      const alerts = (kind: AlertKind, refs: Ref[]) =>
        mapWithConcurrency(refs, 4, (ref) => readAlertRecord(client, kind, ref.id));

      const recent = (rows: CwRecord[]) => ({ total: rows.length, notes: rows.slice(0, limit) });

      const companyRecord = company
        ? await read("company", () => client.get<CwRecord>(`/company/companies/${company.id}`))
        : null;
      const status = toRef(companyRecord?.status);

      const [statusNotification, companyCustomNote, companyTypeAlerts, contactTypeAlerts, flagged, companyNotes, contactNotes] =
        await Promise.all([
          status ? read("statusNotification", () => readAlertRecord(client, STATUS_NOTIFICATION, status.id)) : null,
          company && status
            ? read("companyCustomNote", async () => {
                const rows = await listCustomStatusNotes(client, company.id);
                const row = rows.find((r) => toRef(r.status)?.id === status.id);
                return row ? { recordId: row.recordId, customNote: row.customNote } : null;
              })
            : null,
          companyRecord ? read("companyTypeAlerts", () => alerts(COMPANY_TYPE_ALERT, toRefs(companyRecord.types))) : null,
          contact
            ? read("contactTypeAlerts", async () => {
                const record = await client.get<CwRecord>(`/company/contacts/${contact.id}`);
                return alerts(CONTACT_TYPE_ALERT, toRefs(record.types));
              })
            : null,
          company ? read("flaggedCompanyNotes", () => listNotes(client, COMPANY_NOTES, company.id, true)) : null,
          company ? read("recentCompanyNotes", async () => recent(await listNotes(client, COMPANY_NOTES, company.id))) : null,
          contact ? read("contactNotes", async () => recent(await listNotes(client, CONTACT_NOTES, contact.id))) : null,
        ]);

      const context = {
        ticket: { id: ticketId, summary: ticket.summary ?? null, company, contact },
        complete: unread.length === 0,
        ...(unread.length > 0 ? { unread } : {}),
        statusNotification: statusNotification ? { ...statusNotification, companyCustomNote } : null,
        companyTypeAlerts,
        contactTypeAlerts,
        flaggedCompanyNotes: flagged,
        recentCompanyNotes: companyNotes,
        contactNotes,
        financeNotes: FINANCE_NOTES_UNAVAILABLE,
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(context, null, 2) }] };
    },
  );
}
