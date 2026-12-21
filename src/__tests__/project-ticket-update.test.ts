/**
 * Tests for cw_update_project_ticket and the project ticket hint on
 * cw_update_ticket.
 *
 * The tools are driven through the Worker's MCP endpoint in gateway mode. A
 * small in-test fake stands in for the ConnectWise endpoints the tools call.
 * Test infrastructure only: nothing here is a live ConnectWise result, and no
 * test makes a network call. Ids follow the shape of the acceptance check
 * (board 27, status 540) but carry made-up values.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../worker.js";
import { PROJECT_TICKET_PATCH_PATHS } from "../tools/projects.js";

const headers = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
  "X-CW-Company-Id": "acme",
  "X-CW-Public-Key": "pub",
  "X-CW-Private-Key": "priv",
  "X-CW-Client-Id": "client-guid",
};

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

interface ListedTool {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
}

type Rec = Record<string, unknown>;

async function mcp<T = ToolResult>(method: string, params: unknown): Promise<{ result: T }> {
  const response = await worker.fetch(
    new Request("http://worker.local/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    { AUTH_MODE: "gateway" },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { result: T };
}

async function call(name: string, args: unknown): Promise<ToolResult> {
  return (await mcp("tools/call", { name, arguments: args })).result;
}

function body(result: ToolResult): Rec {
  return JSON.parse(result.content[0].text) as Rec;
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface Call {
  method: string;
  path: string;
  body: unknown;
}

interface World {
  projectTickets: Record<number, Rec>;
  serviceTickets: Record<number, Rec>;
  boardStatuses: Record<number, Rec[]>;
  /** A path ConnectWise accepts on the patch but does not keep. */
  dropOnPatch: string | null;
}

const BOARD = { id: 27, name: "Main Project Board" };
const STATUSES: Rec[] = [
  { id: 547, name: "New", inactive: false },
  { id: 540, name: "In Progress", inactive: false },
  { id: 544, name: "On Hold", inactive: true },
];

function projectTicket(overrides: Rec = {}): Rec {
  return {
    id: 1001,
    summary: "Implementation",
    board: BOARD,
    status: { id: 547, name: "New" },
    owner: null,
    company: { id: 250, name: "Future Logic" },
    priority: { id: 7, name: "Priority 4 - Low" },
    budgetHours: 10,
    project: { id: 669, name: "Test project" },
    phase: { id: 3031, name: "Implementation" },
    _info: { lastUpdated: "2026-12-21T00:00:00Z" },
    ...overrides,
  };
}

function fakeConnectWise(initial: Partial<World> = {}) {
  const world: World = {
    projectTickets: { 1001: projectTicket() },
    serviceTickets: {},
    boardStatuses: { 27: STATUSES },
    dropOnPatch: null,
    ...initial,
  };
  const calls: Call[] = [];
  const notFound = () => jsonResponse({ code: "NotFound", message: "Not found" }, 404);

  const fetchMock = vi.fn(async (url: string | URL, init: RequestInit = {}) => {
    const path = new URL(String(url)).pathname.replace("/v4_6_release/apis/3.0", "");
    const method = String(init.method ?? "GET");
    const payload = init.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
    calls.push({ method, path, body: payload });
    let m: RegExpMatchArray | null;

    if ((m = path.match(/^\/service\/boards\/(\d+)\/statuses$/))) {
      return jsonResponse(world.boardStatuses[Number(m[1])] ?? []);
    }
    if ((m = path.match(/^\/project\/tickets\/(\d+)$/))) {
      const id = Number(m[1]);
      const ticket = world.projectTickets[id];
      if (!ticket) return notFound();
      if (method === "PATCH") {
        for (const op of payload as Array<{ path: string; value: unknown }>) {
          if (op.path === world.dropOnPatch) continue;
          if (op.path.endsWith("/id")) {
            const key = op.path.slice(0, -3);
            const named = key === "status" ? STATUSES.find((s) => s.id === op.value) : undefined;
            ticket[key] = { id: op.value, name: (named?.name as string | undefined) ?? null };
          } else {
            ticket[op.path] = op.value;
          }
        }
        // The patch reply is deliberately not the ticket, so a test can tell the read-back from it.
        return jsonResponse({ patchReply: true });
      }
      return jsonResponse(ticket);
    }
    if ((m = path.match(/^\/service\/tickets\/(\d+)$/))) {
      const ticket = world.serviceTickets[Number(m[1])];
      if (!ticket) return notFound();
      return jsonResponse(method === "PATCH" ? { ...ticket, patched: true } : ticket);
    }
    return jsonResponse({ code: "NotFound", message: `Unexpected ${method} ${path}` }, 404);
  });

  vi.stubGlobal("fetch", fetchMock);
  return { calls, world };
}

const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");
const toInProgress = [{ op: "replace", path: "status/id", value: 540 }];

afterEach(() => vi.unstubAllGlobals());

describe("cw_update_project_ticket: listing and gate", () => {
  it("is listed as a write tool with an optional confirm", async () => {
    const tools = (await mcp<{ tools: ListedTool[] }>("tools/list", {})).result.tools;
    const tool = tools.find((entry) => entry.name === "cw_update_project_ticket");
    expect(tool).toBeDefined();
    expect(tool!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tool!.inputSchema.properties).toHaveProperty("confirm");
    expect(tool!.inputSchema.required ?? []).not.toContain("confirm");
  });

  it("writes nothing without confirm and returns the plan with the before-image", async () => {
    const cw = fakeConnectWise();
    const result = await call("cw_update_project_ticket", { id: 1001, operations: toInProgress });
    expect(result.isError).toBe(true);
    const out = body(result);
    expect(out.updated).toBe(false);
    expect(out.message).toMatch(/confirm: true/);
    expect((out.before as Rec).status).toEqual({ id: 547, name: "New" });
    expect(out.planned).toEqual({ operations: [{ op: "replace", path: "status/id", value: 540 }] });
    expect(writes(cw.calls)).toEqual([]);
  });

  it("writes nothing with confirm: false", async () => {
    const cw = fakeConnectWise();
    const result = await call("cw_update_project_ticket", { id: 1001, operations: toInProgress, confirm: false });
    expect(result.isError).toBe(true);
    expect(writes(cw.calls)).toEqual([]);
  });
});

describe("cw_update_project_ticket: allow-list", () => {
  it("allows exactly status/id, owner/id, priority/id, summary and budgetHours", () => {
    expect([...PROJECT_TICKET_PATCH_PATHS]).toEqual(["status/id", "owner/id", "priority/id", "summary", "budgetHours"]);
  });

  it.each(["company/id", "board/id", "phase/id", "closedFlag", "status/name", "summary/extra", ""])(
    "refuses path %j before any request",
    async (path) => {
      const cw = fakeConnectWise();
      const result = await call("cw_update_project_ticket", {
        id: 1001,
        operations: [{ op: "replace", path, value: 1 }],
        confirm: true,
      });
      expect(result.isError).toBe(true);
      expect(body(result).refused).toBe(true);
      expect(body(result).message).toMatch(/cannot be changed by this tool/);
      expect(cw.calls).toEqual([]);
    },
  );

  it("refuses the whole call when one path of several is outside the list", async () => {
    const cw = fakeConnectWise();
    const result = await call("cw_update_project_ticket", {
      id: 1001,
      operations: [...toInProgress, { op: "replace", path: "company/id", value: 2 }],
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(cw.calls).toEqual([]);
  });

  it("refuses a remove operation", async () => {
    const cw = fakeConnectWise();
    const result = await call("cw_update_project_ticket", {
      id: 1001,
      operations: [{ op: "remove", path: "owner/id" }],
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(body(result).message).toMatch(/remove operation is not allowed/);
    expect(cw.calls).toEqual([]);
  });

  it("refuses a path given twice", async () => {
    const cw = fakeConnectWise();
    const result = await call("cw_update_project_ticket", {
      id: 1001,
      operations: [...toInProgress, { op: "replace", path: "/status/id", value: 547 }],
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(body(result).message).toMatch(/more than once/);
    expect(cw.calls).toEqual([]);
  });

  it.each([
    ["status/id", "540"],
    ["owner/id", 0],
    ["priority/id", 1.5],
    ["summary", "   "],
    ["summary", "x".repeat(101)],
    ["budgetHours", -1],
    ["budgetHours", "8"],
  ])("refuses %s = %j before any request", async (path, value) => {
    const cw = fakeConnectWise();
    const result = await call("cw_update_project_ticket", {
      id: 1001,
      operations: [{ op: "replace", path, value }],
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(body(result).refused).toBe(true);
    expect(cw.calls).toEqual([]);
  });

  it("accepts a path with a leading slash and sends it without one", async () => {
    const cw = fakeConnectWise();
    const result = await call("cw_update_project_ticket", {
      id: 1001,
      operations: [{ op: "replace", path: "/summary", value: "Implementation, stage 2" }],
      confirm: true,
    });
    expect(result.isError).toBeFalsy();
    expect(writes(cw.calls)).toEqual([
      {
        method: "PATCH",
        path: "/project/tickets/1001",
        body: [{ op: "replace", path: "summary", value: "Implementation, stage 2" }],
      },
    ]);
  });
});

describe("cw_update_project_ticket: status check", () => {
  it("reads the statuses of the ticket's own board", async () => {
    const cw = fakeConnectWise();
    await call("cw_update_project_ticket", { id: 1001, operations: toInProgress });
    expect(cw.calls.some((c) => c.method === "GET" && c.path === "/service/boards/27/statuses")).toBe(true);
  });

  it("refuses a status that is not on the board and lists the board's active statuses", async () => {
    const cw = fakeConnectWise();
    const result = await call("cw_update_project_ticket", {
      id: 1001,
      operations: [{ op: "replace", path: "status/id", value: 9999 }],
      confirm: true,
    });
    expect(result.isError).toBe(true);
    const out = body(result);
    expect(out.message).toMatch(/not a status on board 27 \(Main Project Board\)/);
    expect(out.boardStatuses).toEqual([
      { id: 547, name: "New" },
      { id: 540, name: "In Progress" },
    ]);
    expect(writes(cw.calls)).toEqual([]);
  });

  it("refuses an inactive status", async () => {
    const cw = fakeConnectWise();
    const result = await call("cw_update_project_ticket", {
      id: 1001,
      operations: [{ op: "replace", path: "status/id", value: 544 }],
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(body(result).message).toMatch(/inactive on board 27/);
    expect(writes(cw.calls)).toEqual([]);
  });

  it("does not read board statuses when the status is not being changed", async () => {
    const cw = fakeConnectWise();
    await call("cw_update_project_ticket", {
      id: 1001,
      operations: [{ op: "replace", path: "budgetHours", value: 12 }],
      confirm: true,
    });
    expect(cw.calls.some((c) => c.path.includes("/statuses"))).toBe(false);
  });

  it("refuses an id that is not a project ticket and points at cw_update_ticket", async () => {
    const cw = fakeConnectWise();
    const result = await call("cw_update_project_ticket", { id: 4242, operations: toInProgress, confirm: true });
    expect(result.isError).toBe(true);
    expect(body(result).message).toMatch(/not found.*cw_update_ticket/);
    expect(writes(cw.calls)).toEqual([]);
  });
});

describe("cw_update_project_ticket: write and read-back", () => {
  it("patches, then returns the fresh read rather than the patch reply", async () => {
    const cw = fakeConnectWise();
    const result = await call("cw_update_project_ticket", { id: 1001, operations: toInProgress, confirm: true });
    expect(result.isError).toBeFalsy();
    const out = body(result);
    expect(out.updated).toBe(true);
    expect(out.verified).toBe(true);
    expect(out).not.toHaveProperty("patchReply");
    expect((out.before as Rec).status).toEqual({ id: 547, name: "New" });
    expect((out.ticket as Rec).status).toEqual({ id: 540, name: "In Progress" });
    expect((out.ticket as Rec).board).toEqual(BOARD);

    const order = cw.calls.map((c) => `${c.method} ${c.path}`);
    const patchAt = order.indexOf("PATCH /project/tickets/1001");
    expect(patchAt).toBeGreaterThan(-1);
    expect(order[patchAt + 1]).toBe("GET /project/tickets/1001");
  });

  it("changes several allowed fields in one patch", async () => {
    const cw = fakeConnectWise();
    const result = await call("cw_update_project_ticket", {
      id: 1001,
      operations: [
        { op: "replace", path: "owner/id", value: 147 },
        { op: "replace", path: "priority/id", value: 8 },
        { op: "replace", path: "budgetHours", value: 12.5 },
      ],
      confirm: true,
    });
    expect(result.isError).toBeFalsy();
    const ticket = body(result).ticket as Rec;
    expect((ticket.owner as Rec).id).toBe(147);
    expect((ticket.priority as Rec).id).toBe(8);
    expect(ticket.budgetHours).toBe(12.5);
    expect(writes(cw.calls)).toHaveLength(1);
  });

  it("reports a field ConnectWise did not keep as a mismatch, not as done", async () => {
    fakeConnectWise({ dropOnPatch: "status/id" });
    const result = await call("cw_update_project_ticket", { id: 1001, operations: toInProgress, confirm: true });
    expect(result.isError).toBe(true);
    const out = body(result);
    expect(out.updated).toBe(true);
    expect(out.verified).toBe(false);
    expect(out.mismatches).toEqual([{ path: "status/id", wanted: 540, found: 547 }]);
  });

  it("writes nothing when the ticket already has the values", async () => {
    const cw = fakeConnectWise({
      projectTickets: { 1001: projectTicket({ status: { id: 540, name: "In Progress" } }) },
    });
    const result = await call("cw_update_project_ticket", { id: 1001, operations: toInProgress, confirm: true });
    expect(result.isError).toBeFalsy();
    const out = body(result);
    expect(out.noChange).toBe(true);
    expect(out.updated).toBe(false);
    expect(writes(cw.calls)).toEqual([]);
  });

  it("sends only the operations that change something", async () => {
    const cw = fakeConnectWise();
    await call("cw_update_project_ticket", {
      id: 1001,
      operations: [
        { op: "replace", path: "summary", value: "Implementation" },
        { op: "replace", path: "budgetHours", value: 20 },
      ],
      confirm: true,
    });
    expect(writes(cw.calls)[0].body).toEqual([{ op: "replace", path: "budgetHours", value: 20 }]);
  });
});

describe("cw_update_ticket: project ticket hint", () => {
  it("names cw_update_project_ticket when a 404 id is a project ticket", async () => {
    fakeConnectWise();
    const result = await call("cw_update_ticket", { id: 1001, operations: toInProgress });
    expect(result.isError).toBe(true);
    const out = body(result);
    expect(out.saved).toBe(false);
    expect(out.reason).toBe("project-ticket");
    expect(out.useTool).toBe("cw_update_project_ticket");
    expect(out.message).toMatch(/project ticket.*cw_update_project_ticket/);
    expect(out.project).toEqual({ id: 669, name: "Test project" });
  });

  it("does not patch the project ticket on the way", async () => {
    const cw = fakeConnectWise();
    await call("cw_update_ticket", { id: 1001, operations: toInProgress });
    expect(writes(cw.calls)).toEqual([{ method: "PATCH", path: "/service/tickets/1001", body: toInProgress }]);
  });

  it("keeps the plain 404 when the id is neither kind of ticket", async () => {
    fakeConnectWise();
    const result = await call("cw_update_ticket", { id: 4242, operations: toInProgress });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toMatch(/cw_update_project_ticket/);
  });

  it("leaves a service ticket update as it was", async () => {
    fakeConnectWise({ serviceTickets: { 20: { id: 20, summary: "Printer" } } });
    const result = await call("cw_update_ticket", { id: 20, operations: [{ op: "replace", path: "summary", value: "x" }] });
    expect(result.isError).toBeFalsy();
    expect(body(result).patched).toBe(true);
  });
});
