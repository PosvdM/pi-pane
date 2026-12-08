import { randomUUID } from "node:crypto";
import { PaneServer } from "../../packages/server/dist/index.js";
import { providerPath, containment, testedAs } from "./helpers.mjs";
export async function startServer(fixture, extra = {}) {
  return PaneServer.start({ home: fixture.root + "/pane", agentDir: fixture.agentDir, piPath: fixture.install.packageDir,
    port: 0, env: fixture.env, extraExtensions: [providerPath], containment, testedPiVersions: testedAs(fixture.install),
    stopOptions: { abortTimeoutMs: 300, graceMs: 100, termGraceMs: 100 }, ...extra });
}
export async function request(server, route, body, method = body ? "POST" : "GET") {
  const response = await fetch(server.origin + route, { method, headers: body ? { "Content-Type": "application/json" } : {}, ...(body ? { body: JSON.stringify(body) } : {}) });
  const value = await response.json(); return { code: response.status, value };
}
export const open = async (server, fixture, extra = {}) => (await request(server, "/api/sessions/open", { requestId: randomUUID(), cwd: fixture.cwd, ...extra })).value;
export const control = async (server, snapshot, command, extra = {}) => request(server, "/api/sessions/" + snapshot.ref.id + "/control", { requestId: randomUUID(), expectedEpoch: snapshot.cursor.epoch, expectedRevision: snapshot.controlRevision, command, ...extra });
export const snapshot = async (server, id) => (await request(server, "/api/sessions/" + id + "/snapshot")).value;
