// Run a plugin's procedures as a host would, without a host, a network or a tailnet.
import type { AuditRow, Client, OperatorContext, Procedure, ProcedureContext } from "./index.ts";
import { checkRequest, errorResponse } from "./request.ts";

export interface TestHostOptions {
  /** This machine's name (default `test`). */
  node?: string;
  /** The caller's Tailscale address (default `100.64.0.1`). */
  peer?: string;
  /** Who procedures see as `ctx.client` (default `owner@example.com` on `laptop`). */
  client?: Client;
  /** The owner login `access: "secret"` procedures receive (default `owner@example.com`). */
  caller?: string;
  /** Fake operator account; without it, procedures get no `runOperator`, as on a host with no `operator` config. */
  operator?: OperatorContext;
  /** Replaces the audit sink, for example one that rejects; `false`: a host without one. Default: rows land in `audit`. */
  audit?: false | ((row: AuditRow) => Promise<void>);
  /** Writes the host reports besides the call being made (default 0). */
  otherWrites?: () => number;
}

export interface TestReply { status: number; body: unknown }

export interface TestHost {
  /** The host's answer to a request. An error that is not a `ProcedureError` is thrown, where a host answers 500. */
  fetch: (request: Request) => Promise<Response>;
  /** `GET` a procedure: `get("/disk?all=true")`. A JSON answer is parsed. */
  get: (path: string) => Promise<TestReply>;
  /** `POST` a JSON body; a string is sent as it is. */
  post: (path: string, body?: unknown, contentType?: string) => Promise<TestReply>;
  /** Rows written to the default audit sink, oldest first. */
  audit: AuditRow[];
}

/**
 * A stand-in host for tests: routes by method and path, checks the request against the declared schemas, calls the
 * handler and turns its result or `ProcedureError` into the response. It does not check who is calling.
 *
 *     const host = testHost(procedures);
 *     expect(await host.get("/temperature")).toEqual({ status: 200, body: { degrees: 21 } });
 */
export function testHost(procedures: Procedure[], options: TestHostOptions = {}): TestHost {
  const { node = "test", peer = "100.64.0.1", caller = "owner@example.com", operator, otherWrites = () => 0,
    client = { login: caller, node: "laptop" } } = options;
  const audit: AuditRow[] = [];
  const sink = options.audit ?? (async (row: AuditRow) => void audit.push(row));

  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const procedure = procedures.find(p => p.method === request.method && p.path === url.pathname);
    if (!procedure) return Response.json({ error: "Not Found" }, { status: 404 });
    const ctx: ProcedureContext = { url, request, node, peer, client, otherWrites, ...(sink ? { audit: sink } : {}),
      ...(procedure.hx.access === "secret" ? { caller } : {}),
      ...(procedure.operatorOnly && operator ? { runOperator: work => work(operator) } : {}) };
    try {
      const result = await procedure.handler(await checkRequest(procedure, ctx));
      return result instanceof Response ? result : Response.json(result);
    } catch (error) {
      const refused = errorResponse(error);
      if (refused) return refused;
      throw error;
    }
  }

  const reply = async (path: string, init?: RequestInit): Promise<TestReply> => {
    const response = await fetch(new Request(new URL(path, "http://host").href, init));
    const json = response.headers.get("content-type")?.startsWith("application/json");
    return { status: response.status, body: json ? await response.json() : await response.text() };
  };

  return { fetch, audit, get: path => reply(path),
    post: (path, body = {}, contentType = "application/json") => reply(path,
      { method: "POST", headers: { "content-type": contentType }, body: typeof body === "string" ? body : JSON.stringify(body) }) };
}
