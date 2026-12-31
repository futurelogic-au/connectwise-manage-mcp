import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CwManageClient } from "../api-client.js";
import { fetchAllPages } from "./paging.js";

/**
 * Company notes, contact notes, a company's own status pop-up text and the
 * update of a ticket's internal note (CW 906783).
 *
 * Company and contact notes are the same shape under different parents. Add is
 * a POST, update a PATCH and replace a PUT. There is no delete tool: a note is
 * removed in the ConnectWise UI. Every write needs confirm: true, is read back,
 * and returns the note before and after.
 */

const READ_ONLY = { readOnlyHint: true };
const ADD = { readOnlyHint: false, destructiveHint: false };
const UPDATE = { readOnlyHint: false, destructiveHint: true };

type CwRecord = Record<string, unknown>;

export interface NoteParent {
  label: "company" | "contact";
  idArg: "companyId" | "contactId";
  notesPath: (parentId: number) => string;
  /** The parent as a PUT body names it. */
  bodyParent: (parentId: number) => CwRecord;
}

export const COMPANY_NOTES: NoteParent = {
  label: "company",
  idArg: "companyId",
  notesPath: (id) => `/company/companies/${id}/notes`,
  bodyParent: (id) => ({ company: { id } }),
};

export const CONTACT_NOTES: NoteParent = {
  label: "contact",
  idArg: "contactId",
  notesPath: (id) => `/company/contacts/${id}/notes`,
  bodyParent: (id) => ({ contactId: id }),
};

function text(value: unknown) {
  return { type: "text" as const, text: JSON.stringify(value, null, 2) };
}

function asRecord(value: unknown): CwRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as CwRecord) : null;
}

/** A company or contact note with the ids a follow-up update needs. */
export function toNote(parent: NoteParent, parentId: number, note: CwRecord): CwRecord {
  const type = asRecord(note.type);
  const info = asRecord(note._info);
  return {
    recordId: note.id ?? null,
    [parent.idArg]: parentId,
    type: type ? { id: type.id ?? null, name: type.name ?? null } : null,
    flagged: note.flagged === true,
    text: typeof note.text === "string" ? note.text : "",
    enteredBy: note.enteredBy ?? null,
    lastUpdated: info?.lastUpdated ?? null,
  };
}

/** Every note on a company or contact, newest (highest id) first. */
export async function listNotes(
  client: CwManageClient,
  parent: NoteParent,
  parentId: number,
  flaggedOnly = false,
): Promise<CwRecord[]> {
  const rows = await fetchAllPages<CwRecord>(
    client,
    parent.notesPath(parentId),
    flaggedOnly ? { conditions: "flagged=true" } : {},
  );
  return rows
    .map((row) => toNote(parent, parentId, row))
    .sort((a, b) => Number(b.recordId) - Number(a.recordId));
}

async function readNote(client: CwManageClient, parent: NoteParent, parentId: number, noteId: number) {
  return toNote(parent, parentId, await client.get<CwRecord>(`${parent.notesPath(parentId)}/${noteId}`));
}

interface NoteChanges {
  text?: string;
  typeId?: number;
  flagged?: boolean;
}

/** The requested fields that the note does not hold. */
function differences(note: CwRecord, wanted: NoteChanges): string[] {
  const out: string[] = [];
  if (wanted.text !== undefined && note.text !== wanted.text) out.push("text");
  if (wanted.flagged !== undefined && note.flagged !== wanted.flagged) out.push("flagged");
  if (wanted.typeId !== undefined && asRecord(note.type)?.id !== wanted.typeId) out.push("type");
  return out;
}

/**
 * ConnectWise converts line endings on some text fields, so a read back is
 * compared with both sides normalised.
 */
function sameLines(note: CwRecord, wanted: NoteChanges): [CwRecord, NoteChanges] {
  const lf = (value: unknown) => String(value).replace(/\r\n/g, "\n");
  return [
    { ...note, text: lf(note.text) },
    { ...wanted, ...(wanted.text !== undefined ? { text: lf(wanted.text) } : {}) },
  ];
}

function verifiedResult(before: CwRecord | null, after: CwRecord, wanted: NoteChanges) {
  const mismatches = differences(...sameLines(after, wanted));
  return {
    content: [
      text({
        written: true,
        verified: mismatches.length === 0,
        ...(mismatches.length > 0 ? { mismatches } : {}),
        before,
        after,
      }),
    ],
    isError: mismatches.length > 0,
  };
}

function notConfirmed(before: CwRecord | null, planned: CwRecord) {
  return {
    content: [
      text({ written: false, message: "No write was made. Pass confirm: true to make this change.", before, planned }),
    ],
    isError: true,
  };
}

const confirmArg = z.boolean().optional().describe("Must be true for the write. Omitted or false makes no write");
const noteIdArg = z.number().int().positive().describe("Note ID (recordId)");
const typeIdArg = z.number().int().positive().describe("Note type ID, from cw_list_note_types");

function registerNoteTools(server: McpServer, client: CwManageClient, parent: NoteParent) {
  const { label, idArg } = parent;
  const parentIdArg = z.number().int().positive().describe(`${label === "company" ? "Company" : "Contact"} ID`);
  const base = `/company/${label === "company" ? "companies" : "contacts"}/{id}/notes`;

  server.tool(
    `cw_list_${label}_notes`,
    `List the notes on a ${label} (GET ${base}), newest first, every page. flaggedOnly returns only flagged notes. Read-only.`,
    {
      [idArg]: parentIdArg,
      flaggedOnly: z.boolean().optional().describe("Only flagged notes (default: false)"),
    },
    READ_ONLY,
    async (args: Record<string, unknown>) => {
      const parentId = args[idArg] as number;
      const flaggedOnly = args.flaggedOnly === true;
      const notes = await listNotes(client, parent, parentId, flaggedOnly);
      return { content: [text({ [idArg]: parentId, flaggedOnly, count: notes.length, notes })] };
    },
  );

  server.tool(
    `cw_get_${label}_note`,
    `Get one note on a ${label} (GET ${base}/{noteId}). Read-only.`,
    { [idArg]: parentIdArg, noteId: noteIdArg },
    READ_ONLY,
    async (args: Record<string, unknown>) => ({
      content: [text(await readNote(client, parent, args[idArg] as number, args.noteId as number))],
    }),
  );

  server.tool(
    `cw_add_${label}_note`,
    `Add a note to a ${label} (POST ${base}). Needs confirm: true. The note is read back.`,
    {
      [idArg]: parentIdArg,
      text: z.string().min(1).describe("Note text"),
      typeId: typeIdArg.optional().describe("Note type ID from cw_list_note_types. Omit for the ConnectWise default"),
      flagged: z.boolean().optional().describe("Flag the note (default: false)"),
      confirm: confirmArg,
    },
    ADD,
    async (args: Record<string, unknown>) => {
      const parentId = args[idArg] as number;
      const wanted: NoteChanges = {
        text: args.text as string,
        flagged: args.flagged === true,
        typeId: args.typeId as number | undefined,
      };
      const body = {
        text: wanted.text,
        flagged: wanted.flagged,
        ...(wanted.typeId !== undefined ? { type: { id: wanted.typeId } } : {}),
      };
      if (args.confirm !== true) return notConfirmed(null, body);

      const created = await client.post<CwRecord>(parent.notesPath(parentId), body);
      if (typeof created?.id !== "number") {
        return {
          content: [
            text({
              written: true,
              verified: false,
              message: `ConnectWise returned no note id. Check with cw_list_${label}_notes before adding it again.`,
            }),
          ],
          isError: true,
        };
      }
      return verifiedResult(null, await readNote(client, parent, parentId, created.id), wanted);
    },
  );

  server.tool(
    `cw_update_${label}_note`,
    `Change fields of a ${label} note (PATCH ${base}/{noteId}): text, type, or the flag. flagged: true sets the flag and false clears it. Fields you leave out are kept. Needs confirm: true. Returns the note before and after.`,
    {
      [idArg]: parentIdArg,
      noteId: noteIdArg,
      text: z.string().min(1).optional().describe("New text, replacing the whole text"),
      typeId: typeIdArg.optional(),
      flagged: z.boolean().optional().describe("Set or clear the flag"),
      confirm: confirmArg,
    },
    UPDATE,
    async (args: Record<string, unknown>) => {
      const parentId = args[idArg] as number;
      const noteId = args.noteId as number;
      const wanted: NoteChanges = {
        text: args.text as string | undefined,
        typeId: args.typeId as number | undefined,
        flagged: args.flagged as boolean | undefined,
      };
      if (wanted.text === undefined && wanted.typeId === undefined && wanted.flagged === undefined) {
        return {
          content: [text({ written: false, message: "Pass text, typeId or flagged. Nothing was changed." })],
          isError: true,
        };
      }
      const before = await readNote(client, parent, parentId, noteId);
      const operations = differences(before, wanted).map((field) => ({
        op: "replace",
        path: field,
        value: field === "type" ? { id: wanted.typeId } : wanted[field as "text" | "flagged"],
      }));
      if (args.confirm !== true) return notConfirmed(before, { operations });
      if (operations.length === 0) {
        return {
          content: [text({ written: false, message: "The note already holds these values. Nothing was written.", before })],
        };
      }
      await client.patch(`${parent.notesPath(parentId)}/${noteId}`, operations);
      return verifiedResult(before, await readNote(client, parent, parentId, noteId), wanted);
    },
  );

  server.tool(
    `cw_replace_${label}_note`,
    `Replace a ${label} note (PUT ${base}/{noteId}). text, typeId and flagged are all required, so nothing is cleared by being left out. Needs confirm: true. Returns the note before and after.`,
    {
      [idArg]: parentIdArg,
      noteId: noteIdArg,
      text: z.string().min(1).describe("The whole new text"),
      typeId: typeIdArg,
      flagged: z.boolean().describe("Whether the note is flagged"),
      confirm: confirmArg,
    },
    UPDATE,
    async (args: Record<string, unknown>) => {
      const parentId = args[idArg] as number;
      const noteId = args.noteId as number;
      const wanted: NoteChanges = {
        text: args.text as string,
        typeId: args.typeId as number,
        flagged: args.flagged as boolean,
      };
      const body = {
        id: noteId,
        text: wanted.text,
        type: { id: wanted.typeId },
        flagged: wanted.flagged,
        ...parent.bodyParent(parentId),
      };
      const before = await readNote(client, parent, parentId, noteId);
      if (args.confirm !== true) return notConfirmed(before, body);
      await client.put(`${parent.notesPath(parentId)}/${noteId}`, body);
      return verifiedResult(before, await readNote(client, parent, parentId, noteId), wanted);
    },
  );
}

/** A ticket note the client can see is never editable here. */
function isInternalOnly(note: CwRecord): boolean {
  return note.internalAnalysisFlag === true && note.detailDescriptionFlag !== true && note.resolutionFlag !== true;
}

function toTicketNote(ticketId: number, note: CwRecord): CwRecord {
  return {
    recordId: note.id ?? null,
    ticketId,
    text: typeof note.text === "string" ? note.text : "",
    internalAnalysisFlag: note.internalAnalysisFlag === true,
    detailDescriptionFlag: note.detailDescriptionFlag === true,
    resolutionFlag: note.resolutionFlag === true,
    createdBy: note.createdBy ?? null,
    dateCreated: note.dateCreated ?? null,
  };
}

/** A company's own text under one status pop-up, for example who may approve. */
export function toCustomStatusNote(companyId: number, note: CwRecord): CwRecord {
  const status = asRecord(note.status);
  return {
    recordId: note.id ?? null,
    companyId,
    status: status ? { id: status.id ?? null, name: status.name ?? null } : null,
    customNote: typeof note.customNote === "string" ? note.customNote : "",
  };
}

const customStatusNotesPath = (companyId: number) => `/company/companies/${companyId}/customStatusNotes`;

/** One company's own pop-up text for each status it has one for. */
export async function listCustomStatusNotes(client: CwManageClient, companyId: number): Promise<CwRecord[]> {
  const rows = await fetchAllPages<CwRecord>(client, customStatusNotesPath(companyId));
  return rows.map((row) => toCustomStatusNote(companyId, row));
}

function registerCustomStatusNoteTools(server: McpServer, client: CwManageClient) {
  const companyId = z.number().int().positive().describe("Company ID");
  const customNote = z.string().min(1).describe("The whole text for this company, replacing what is there");
  const read = async (company: number, noteId: number) =>
    toCustomStatusNote(company, await client.get<CwRecord>(`${customStatusNotesPath(company)}/${noteId}`));
  const verified = (before: CwRecord | null, after: CwRecord, wanted: string) => {
    const lf = (value: unknown) => String(value).replace(/\r\n/g, "\n");
    const kept = lf(after.customNote) === lf(wanted);
    return {
      content: [text({ written: true, verified: kept, ...(kept ? {} : { mismatches: ["customNote"] }), before, after })],
      isError: !kept,
    };
  };

  server.tool(
    "cw_list_company_custom_status_notes",
    "List one company's own text under its status pop-up, one per status (GET /company/companies/{id}/customStatusNotes). Approved requesters and special handling are often kept here. Only the text for the company's current status shows in the pop-up. Read-only.",
    { companyId },
    READ_ONLY,
    async ({ companyId: company }) => {
      const notes = await listCustomStatusNotes(client, company);
      return { content: [text({ companyId: company, count: notes.length, notes })] };
    },
  );

  server.tool(
    "cw_update_company_custom_status_note",
    "Replace one company's own text under a status pop-up (PATCH /company/companies/{id}/customStatusNotes/{noteId}). Affects that company only. The shared status message is cw_update_company_status_notification. Needs confirm: true. Returns the text before and after.",
    { companyId, noteId: noteIdArg, customNote, confirm: confirmArg },
    UPDATE,
    async ({ companyId: company, noteId, customNote: wanted, confirm }) => {
      const before = await read(company, noteId);
      if (confirm !== true) return notConfirmed(before, { customNote: wanted });
      await client.patch(`${customStatusNotesPath(company)}/${noteId}`, [{ op: "replace", path: "customNote", value: wanted }]);
      return verified(before, await read(company, noteId), wanted);
    },
  );

  server.tool(
    "cw_add_company_custom_status_note",
    "Give one company its own text under a status pop-up (POST /company/companies/{id}/customStatusNotes), for a status it has none for. Refused if it already has one: use cw_update_company_custom_status_note. Needs confirm: true. The text is read back.",
    {
      companyId,
      statusId: z.number().int().positive().describe("Company status ID, from cw_get_company_status_notification"),
      customNote,
      confirm: confirmArg,
    },
    ADD,
    async ({ companyId: company, statusId, customNote: wanted, confirm }) => {
      const existing = (await listCustomStatusNotes(client, company)).find((n) => asRecord(n.status)?.id === statusId);
      if (existing) {
        return {
          content: [
            text({
              written: false,
              refused: true,
              message: "The company already has text for this status. Use cw_update_company_custom_status_note.",
              existing,
            }),
          ],
          isError: true,
        };
      }
      const body = { customNote: wanted, status: { id: statusId }, company: { id: company } };
      if (confirm !== true) return notConfirmed(null, body);
      const created = await client.post<CwRecord>(customStatusNotesPath(company), body);
      if (typeof created?.id !== "number") {
        return {
          content: [text({ written: true, verified: false, message: "ConnectWise returned no id. Check with cw_list_company_custom_status_notes." })],
          isError: true,
        };
      }
      return verified(null, await read(company, created.id), wanted);
    },
  );
}

export function registerServiceNoteTools(server: McpServer, client: CwManageClient) {
  server.tool(
    "cw_list_note_types",
    "List the company and contact note types (GET /company/noteTypes), for the typeId of a note. Read-only.",
    {},
    READ_ONLY,
    async () => {
      const rows = await fetchAllPages<CwRecord>(client, "/company/noteTypes");
      const types = rows.map((t) => ({ id: t.id ?? null, name: t.name ?? null, defaultFlag: t.defaultFlag === true }));
      return { content: [text({ count: types.length, types })] };
    },
  );

  registerCustomStatusNoteTools(server, client);
  registerNoteTools(server, client, COMPANY_NOTES);
  registerNoteTools(server, client, CONTACT_NOTES);

  server.tool(
    "cw_update_ticket_note",
    "Replace the text of an internal note on a service ticket (PATCH /service/tickets/{ticketId}/notes/{noteId}). Only an internal analysis note can be changed: a discussion or resolution note, which the client can see, is refused. Sends no email. Needs confirm: true. Returns the note before and after. Add notes with cw_add_ticket_note.",
    {
      ticketId: z.number().int().positive().describe("Ticket ID the note is on"),
      noteId: noteIdArg,
      text: z.string().min(1).describe("The whole new text"),
      confirm: confirmArg,
    },
    UPDATE,
    async ({ ticketId, noteId, text: newText, confirm }) => {
      const path = `/service/tickets/${ticketId}/notes/${noteId}`;
      const before = toTicketNote(ticketId, await client.get<CwRecord>(path));
      if (!isInternalOnly(before)) {
        return {
          content: [
            text({ written: false, refused: true, message: "This is not an internal-only note. Nothing was changed.", before }),
          ],
          isError: true,
        };
      }
      if (confirm !== true) return notConfirmed(before, { text: newText });
      await client.patch(path, [{ op: "replace", path: "text", value: newText }]);
      const after = toTicketNote(ticketId, await client.get<CwRecord>(path));
      return verifiedResult(before, after, { text: newText });
    },
  );
}
