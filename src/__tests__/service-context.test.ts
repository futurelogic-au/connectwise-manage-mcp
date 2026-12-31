/**
 * Tests for the service notes, shared alert records and ticket service context
 * tools (CW 906783).
 *
 * The tools are driven through the Worker's MCP endpoint in gateway mode against
 * a fake ConnectWise that keeps what is written to it, so every read back is a
 * real second request.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../worker.js";

const headers = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
  "X-CW-Company-Id": "acme",
  "X-CW-Public-Key": "pub",
  "X-CW-Private-Key": "priv",
  "X-CW-Client-Id": "client-guid",
};

type Json = Record<string, unknown>;

interface ToolResult {
  content: { text: string }[];
  isError?: boolean;
}

interface ListedTool {
  name: string;
  annotations?: { readOnlyHint?: boolean };
  inputSchema: { required?: string[]; properties: Record<string, unknown> };
}

async function mcp<T>(method: string, params: unknown): Promise<T> {
  const response = await worker.fetch(
    new Request("http://worker.local/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    { AUTH_MODE: "gateway" },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: T }).result;
}

const call = (name: string, args: unknown) => mcp<ToolResult>("tools/call", { name, arguments: args });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (result: ToolResult) => JSON.parse(result.content[0].text) as Record<string, any>;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
}

/**
 * A GET answers from the table (a number is that HTTP status). POST appends to
 * the list at its path, PATCH applies the operations and PUT replaces.
 */
function fakeConnectWise(table: Record<string, unknown>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = url.pathname.replace("/v4_6_release/apis/3.0", "");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, query: Object.fromEntries(url.searchParams), body });
      if (method === "POST") {
        const record = { id: 900, ...body };
        table[`${path}/900`] = record;
        return jsonResponse(record, 201);
      }
      const held = table[path];
      if (held === undefined) return jsonResponse({ code: "NotFound" }, 404);
      if (typeof held === "number") return jsonResponse({ code: "Forbidden", message: "Missing permission" }, held);
      if (method === "PATCH") {
        const record = held as Json;
        for (const op of body as { path: string; value: unknown }[]) record[op.path] = op.value;
        return jsonResponse(record);
      }
      if (method === "PUT") {
        table[path] = body;
        return jsonResponse(body);
      }
      return jsonResponse(held);
    }),
  );
  return { calls, writes: () => calls.filter((c) => c.method !== "GET") };
}

afterEach(() => vi.unstubAllGlobals());

const vipStatus = () => ({ id: 25, name: "Active - VIP USERS", notifyFlag: true, notificationMessage: "VIPs apply", customNoteFlag: true });
const msaType = () => ({ id: 40, name: "Client - MSA", serviceAlertFlag: false });
const approverType = () => ({ id: 1, description: "Approver", serviceAlertFlag: true, serviceAlertMessage: "Approves spend" });
const companyNote = (over: Json = {}) => ({
  id: 613,
  text: "Call before reboot",
  type: { id: 2, name: "Comment" },
  flagged: false,
  enteredBy: "sj",
  _info: { lastUpdated: "2026-12-01T00:00:00Z" },
  ...over,
});

const GATED = [
  {
    tool: "cw_update_company_status_notification",
    idArg: "statusId",
    id: 25,
    path: "/company/companies/statuses/25",
    record: vipStatus,
    name: "Active - VIP USERS",
    change: { notificationMessage: "New VIP list" },
    countPath: "/company/companies/count",
    countQuery: { conditions: "status/id=25" },
    holders: "companiesHolding",
  },
  {
    tool: "cw_update_company_type_alert",
    idArg: "typeId",
    id: 40,
    path: "/company/companies/types/40",
    record: msaType,
    name: "Client - MSA",
    change: { serviceAlertFlag: true, serviceAlertMessage: "Check the agreement" },
    countPath: "/company/companies/count",
    countQuery: { childConditions: "types/id=40" },
    holders: "companiesHolding",
  },
  {
    tool: "cw_update_contact_type_alert",
    idArg: "typeId",
    id: 1,
    path: "/company/contacts/types/1",
    record: approverType,
    name: "Approver",
    change: { serviceAlertMessage: "Approves spend over 500" },
    countPath: "/company/contacts/count",
    countQuery: { childConditions: "types/id=1" },
    holders: "contactsHolding",
  },
];

describe.each(GATED)("shared-record gate: $tool", (g) => {
  const setup = () => fakeConnectWise({ [g.path]: g.record(), [g.countPath]: { count: 34 } });
  const args = { [g.idArg]: g.id, ...g.change };

  it.each([
    ["no confirm", { confirmName: g.name }],
    ["no confirmName", { confirm: true }],
    ["a wrong confirmName", { confirm: true, confirmName: "Active" }],
    ["a confirmName that differs only in case", { confirm: true, confirmName: g.name.toUpperCase() }],
    ["a confirmName with a trailing space", { confirm: true, confirmName: `${g.name} ` }],
  ])("writes nothing with %s", async (_label, gate) => {
    const cw = setup();
    const result = await call(g.tool, { ...args, ...gate });
    expect(result.isError).toBe(true);
    expect(json(result)).toMatchObject({ updated: false, confirmNameRequired: g.name, [g.holders]: 34 });
    expect(cw.writes()).toEqual([]);
    expect(cw.calls.find((c) => c.path === g.countPath)?.query).toMatchObject(g.countQuery);
  });

  it("writes with the exact name and returns before and after", async () => {
    const cw = setup();
    const result = await call(g.tool, { ...args, confirm: true, confirmName: g.name });
    const out = json(result);
    expect(result.isError).toBeFalsy();
    expect(out).toMatchObject({ updated: true, verified: true, [g.holders]: 34, after: g.change });
    expect(out.before).not.toMatchObject(g.change);
    expect(cw.writes()).toHaveLength(1);
    expect(cw.writes()[0]).toMatchObject({ method: "PATCH", path: g.path });
  });

  it("writes nothing when the holders cannot be counted", async () => {
    const cw = fakeConnectWise({ [g.path]: g.record(), [g.countPath]: 403 });
    const result = await call(g.tool, { ...args, confirm: true, confirmName: g.name });
    expect(result.isError).toBe(true);
    expect(cw.writes()).toEqual([]);
  });
});

describe("alert reads", () => {
  it("names a contact type by its description and counts the holders", async () => {
    fakeConnectWise({ "/company/contacts/types/1": approverType(), "/company/contacts/count": { count: 317 } });
    expect(json(await call("cw_get_contact_type_alert", { typeId: 1 }))).toEqual({
      recordId: 1,
      name: "Approver",
      serviceAlertFlag: true,
      serviceAlertMessage: "Approves spend",
      contactsHolding: 317,
    });
  });

  it("lists every status when no id is given", async () => {
    fakeConnectWise({ "/company/companies/statuses": [vipStatus()] });
    expect(json(await call("cw_get_company_status_notification", {}))).toMatchObject({
      count: 1,
      records: [{ recordId: 25, name: "Active - VIP USERS", notifyFlag: true }],
    });
  });
});

describe.each([
  { label: "company", idArg: "companyId", parentId: 250, base: "/company/companies/250/notes", parent: { company: { id: 250 } } },
  { label: "contact", idArg: "contactId", parentId: 11, base: "/company/contacts/11/notes", parent: { contactId: 11 } },
])("$label notes", ({ label, idArg, parentId, base, parent }) => {
  const who = { [idArg]: parentId };

  it("lists newest first and passes the flagged filter", async () => {
    const cw = fakeConnectWise({ [base]: [companyNote(), companyNote({ id: 700, flagged: true })] });
    const out = json(await call(`cw_list_${label}_notes`, { ...who, flaggedOnly: true }));
    expect(out.notes.map((n: Json) => n.recordId)).toEqual([700, 613]);
    expect(cw.calls[0].query.conditions).toBe("flagged=true");
  });

  it("adds only with confirm, then reads the note back", async () => {
    const cw = fakeConnectWise({});
    const refused = await call(`cw_add_${label}_note`, { ...who, text: "Hello" });
    expect(refused.isError).toBe(true);
    expect(cw.calls).toEqual([]);

    const out = json(await call(`cw_add_${label}_note`, { ...who, text: "Hello", typeId: 2, confirm: true }));
    expect(out).toMatchObject({ written: true, verified: true, before: null, after: { recordId: 900, text: "Hello" } });
    expect(cw.writes()[0]).toMatchObject({ method: "POST", path: base, body: { text: "Hello", type: { id: 2 }, flagged: false } });
    expect(cw.calls.at(-1)).toMatchObject({ method: "GET", path: `${base}/900` });
  });

  it("sets and clears the flag, patching only that field", async () => {
    const cw = fakeConnectWise({ [`${base}/613`]: companyNote() });
    const on = json(await call(`cw_update_${label}_note`, { ...who, noteId: 613, flagged: true, confirm: true }));
    expect(on).toMatchObject({ verified: true, before: { flagged: false }, after: { flagged: true } });
    const off = json(await call(`cw_update_${label}_note`, { ...who, noteId: 613, flagged: false, confirm: true }));
    expect(off).toMatchObject({ verified: true, before: { flagged: true }, after: { flagged: false } });
    expect(cw.writes().map((w) => w.body)).toEqual([
      [{ op: "replace", path: "flagged", value: true }],
      [{ op: "replace", path: "flagged", value: false }],
    ]);
  });

  it("writes nothing on update or replace without confirm", async () => {
    const cw = fakeConnectWise({ [`${base}/613`]: companyNote() });
    await call(`cw_update_${label}_note`, { ...who, noteId: 613, text: "x" });
    await call(`cw_replace_${label}_note`, { ...who, noteId: 613, text: "x", typeId: 2, flagged: false });
    expect(cw.writes()).toEqual([]);
  });

  it("replaces with a PUT that names its parent", async () => {
    const cw = fakeConnectWise({ [`${base}/613`]: companyNote() });
    const out = json(
      await call(`cw_replace_${label}_note`, { ...who, noteId: 613, text: "Whole new", typeId: 3, flagged: true, confirm: true }),
    );
    expect(out).toMatchObject({ verified: true, before: { text: "Call before reboot" }, after: { text: "Whole new", flagged: true } });
    expect(cw.writes()[0]).toMatchObject({
      method: "PUT",
      body: { id: 613, text: "Whole new", type: { id: 3 }, flagged: true, ...parent },
    });
  });
});

describe("company custom status notes", () => {
  const base = "/company/companies/250/customStatusNotes";
  const held = () => ({ id: 3, customNote: "Jo is a VIP", status: { id: 25, name: "Active - VIP USERS" } });

  it("updates only with confirm, then reads the text back", async () => {
    const cw = fakeConnectWise({ [`${base}/3`]: held() });
    const args = { companyId: 250, noteId: 3, customNote: "Sam is a VIP" };
    expect((await call("cw_update_company_custom_status_note", args)).isError).toBe(true);
    expect(cw.writes()).toEqual([]);
    expect(json(await call("cw_update_company_custom_status_note", { ...args, confirm: true }))).toMatchObject({
      verified: true,
      before: { customNote: "Jo is a VIP" },
      after: { recordId: 3, customNote: "Sam is a VIP" },
    });
    expect(cw.writes()).toEqual([
      expect.objectContaining({ method: "PATCH", body: [{ op: "replace", path: "customNote", value: "Sam is a VIP" }] }),
    ]);
  });

  it("adds for a status with no text, and refuses a second", async () => {
    const cw = fakeConnectWise({ [base]: [held()] });
    const refused = await call("cw_add_company_custom_status_note", { companyId: 250, statusId: 25, customNote: "x", confirm: true });
    expect(refused.isError).toBe(true);
    expect(cw.writes()).toEqual([]);
    const out = json(await call("cw_add_company_custom_status_note", { companyId: 250, statusId: 24, customNote: "Ask first", confirm: true }));
    expect(out).toMatchObject({ verified: true, after: { recordId: 900, customNote: "Ask first" } });
    expect(cw.writes()[0]).toMatchObject({ method: "POST", body: { status: { id: 24 }, company: { id: 250 } } });
  });
});

describe("cw_update_ticket_note", () => {
  const path = "/service/tickets/77/notes/5";
  const note = (over: Json = {}) => ({ id: 5, ticketId: 77, text: "Old", internalAnalysisFlag: true, ...over });
  const args = { ticketId: 77, noteId: 5, text: "New", confirm: true };

  it("updates an internal note and reads it back", async () => {
    const cw = fakeConnectWise({ [path]: note() });
    expect(json(await call("cw_update_ticket_note", args))).toMatchObject({
      verified: true,
      before: { text: "Old" },
      after: { text: "New" },
    });
    expect(cw.writes()).toHaveLength(1);
  });

  it.each([
    ["a discussion note", { internalAnalysisFlag: false, detailDescriptionFlag: true }],
    ["a note that is internal and discussion", { detailDescriptionFlag: true }],
    ["a resolution note", { resolutionFlag: true }],
  ])("refuses %s", async (_label, flags) => {
    const cw = fakeConnectWise({ [path]: note(flags) });
    expect((await call("cw_update_ticket_note", args)).isError).toBe(true);
    expect(cw.writes()).toEqual([]);
  });
});

describe("cw_get_ticket_service_context", () => {
  const routes = (over: Record<string, unknown> = {}) => ({
    "/service/tickets/77": { id: 77, summary: "Printer", company: { id: 250, name: "Future Logic" }, contact: { id: 11, name: "Sam Example" } },
    "/company/companies/250": { id: 250, status: { id: 25 }, types: [{ id: 40, name: "Client - MSA" }] },
    "/company/companies/statuses/25": vipStatus(),
    "/company/companies/250/customStatusNotes": [
      { id: 2, customNote: "Other status", status: { id: 23 } },
      { id: 3, customNote: "Jo is a VIP", status: { id: 25 } },
    ],
    "/company/companies/types/40": msaType(),
    "/company/contacts/11": { id: 11, types: [{ id: 1, name: "Approver" }] },
    "/company/contacts/types/1": approverType(),
    "/company/companies/250/notes": [companyNote(), companyNote({ id: 700 })],
    "/company/contacts/11/notes": [companyNote({ id: 285, contactId: 11 })],
    ...over,
  });

  it("returns every section with its record id, using only GETs", async () => {
    const cw = fakeConnectWise(routes());
    const out = json(await call("cw_get_ticket_service_context", { ticketId: 77, noteLimit: 1 }));
    expect(out).toMatchObject({
      complete: true,
      statusNotification: { recordId: 25, notificationMessage: "VIPs apply", companyCustomNote: { recordId: 3, customNote: "Jo is a VIP" } },
      companyTypeAlerts: [{ recordId: 40, serviceAlertFlag: false }],
      contactTypeAlerts: [{ recordId: 1, serviceAlertMessage: "Approves spend" }],
      recentCompanyNotes: { total: 2, notes: [{ recordId: 700, companyId: 250 }] },
      contactNotes: { total: 1, notes: [{ recordId: 285, contactId: 11 }] },
      financeNotes: { available: false },
    });
    expect(cw.writes()).toEqual([]);
    expect(cw.calls.some((c) => c.query.conditions === "flagged=true")).toBe(true);
  });

  it("names a section it could not read instead of reporting it empty", async () => {
    fakeConnectWise(routes({ "/company/companies/statuses/25": 403 }));
    const out = json(await call("cw_get_ticket_service_context", { ticketId: 77 }));
    expect(out.complete).toBe(false);
    expect(out.unread).toEqual([{ section: "statusNotification", error: expect.stringContaining("403") }]);
    expect(out.statusNotification).toBeNull();
    expect(out.recentCompanyNotes.total).toBe(2);
  });

  it("copes with a ticket that has no contact", async () => {
    fakeConnectWise(routes({ "/service/tickets/77": { id: 77, company: { id: 250 } } }));
    const out = json(await call("cw_get_ticket_service_context", { ticketId: 77 }));
    expect(out).toMatchObject({ complete: true, contactTypeAlerts: null, contactNotes: null });
  });
});

describe("registration", () => {
  it("has no delete tool for a note, status or type alert, and gates every new write", async () => {
    const { tools } = await mcp<{ tools: ListedTool[] }>("tools/list", {});
    expect(tools.map((t) => t.name).filter((n) => /^cw_(delete|remove)_.*(_note$|alert|notification)/.test(n))).toEqual([]);
    const writes = tools.filter((t) => /^cw_(add|update|replace)_.*(_note$|_alert$|_notification$)/.test(t.name) && !/ticket_note|project/.test(t.name));
    expect(writes).toHaveLength(11);
    for (const tool of writes) {
      expect(tool.inputSchema.properties, tool.name).toHaveProperty("confirm");
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(false);
    }
    for (const tool of tools.filter((t) => /_alert$|_notification$/.test(t.name) && t.name.startsWith("cw_update"))) {
      expect(tool.inputSchema.properties, tool.name).toHaveProperty("confirmName");
    }
  });
});
