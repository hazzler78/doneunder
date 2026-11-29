import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { decideMcpAccess, mcpRateAllows } from "../lib/mcp/auth";
import { executeMcpTool, type McpDeps } from "../lib/mcp/execute";
import { MCP_SELECTS, shapeDiver, stripForbidden } from "../lib/mcp/shape";

function deps(overrides: Partial<McpDeps> = {}): McpDeps {
  return {
    async listInbox() {
      return { messages: [] };
    },
    async getInbox() {
      return null;
    },
    async searchOutreach() {
      return [];
    },
    async createDraft() {
      return { id: "draft-1", status: "pending" };
    },
    async searchDivers() {
      return [];
    },
    async getDiver() {
      return null;
    },
    async searchJobs() {
      return [];
    },
    async searchApplications() {
      return [];
    },
    async searchCompanies() {
      return [];
    },
    async stats() {
      return { divers: 0 };
    },
    async audit() {},
    ...overrides,
  };
}

describe("mcp auth", () => {
  it("rejects a missing token, a wrong token, and the inbox token", () => {
    assert.equal(decideMcpAccess(null, "mcp-secret").ok, false);
    assert.equal(decideMcpAccess("Bearer wrong", "mcp-secret").status, 401);
    assert.equal(decideMcpAccess("Bearer inbox-read-token", "mcp-secret").ok, false);
    assert.equal(decideMcpAccess("Bearer mcp-secret", "").ok, false);
    assert.equal(decideMcpAccess("Bearer mcp-secret", undefined).ok, false);
    assert.deepEqual(decideMcpAccess("Bearer mcp-secret", "mcp-secret"), { ok: true });
  });

  it("stops after 60 calls in a minute", () => {
    assert.equal(mcpRateAllows(59), true);
    assert.equal(mcpRateAllows(60), false);
  });
});

describe("mcp privacy", () => {
  it("never selects phone, email, passport, or document columns", () => {
    const forbidden = new Set(["phone", "email", "passport", "passports", "date_of_birth", "home_address", "cert_number"]);
    for (const columns of MCP_SELECTS) {
      for (const column of columns.split(",")) {
        assert.equal(forbidden.has(column), false, column);
        assert.equal(/storage|stripe/.test(column), false, column);
      }
    }
  });

  it("strips forbidden fields and storage URLs from tool results", async () => {
    const shaped = shapeDiver({
      id: "11111111-1111-1111-1111-111111111111",
      fullName: "Ada Diver",
      username: "ada-diver",
      profile: {
        headline: "Air diver",
        bio: "CV at https://abc.supabase.co/storage/v1/object/sign/docs/passport.png today",
        availability_status: "available",
        location: "Norway",
        phone: "555-secret-phone",
        email: "ada-secret@example.com",
      },
      certificates: [{ name: "IMCA", cert_number: "CERT-SECRET-77", issuing_body: "IMCA" }],
    });
    const poisoned = {
      ...shaped,
      phone: "555-secret-phone",
      email: "ada-secret@example.com",
      passports: [{ number: "PASSPORT-9988" }],
      date_of_birth: "1990-01-02",
      home_address: "1 Secret Street",
      certificates: [{ name: "IMCA", cert_number: "CERT-SECRET-77" }],
    };
    const result = await executeMcpTool(
      "divers_search",
      {},
      deps({
        searchDivers: async () => [poisoned],
      }),
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const text = JSON.stringify(result.data);
    for (const secret of ["555-secret-phone", "ada-secret@example.com", "PASSPORT-9988", "1990-01-02", "1 Secret Street", "CERT-SECRET-77", "passport.png"]) {
      assert.equal(text.includes(secret), false, secret);
    }
    assert.match(text, /ada-diver/);
    assert.match(text, /\[document removed\]/);
  });
});

describe("mcp drafts and read-only tools", () => {
  it("saves a draft and does not call a mail sender", async () => {
    let created = 0;
    const result = await executeMcpTool(
      "outreach_create_draft",
      {
        recipients: [{ email: "buyer@firm.com", name: "Bo" }],
        subject: "Divers available",
        body: "Hi {{name}}",
        campaign: "hotlist",
      },
      deps({
        createDraft: async (input) => {
          created += 1;
          assert.equal(input.recipients[0]?.email, "buyer@firm.com");
          assert.equal(input.subject, "Divers available");
          return { id: "draft-1", status: "pending" };
        },
      }),
    );
    assert.equal(created, 1);
    assert.equal(result.ok, true);
  });

  it("rejects an invalid draft before saving", async () => {
    let created = 0;
    const result = await executeMcpTool(
      "outreach_create_draft",
      { recipients: [{ email: "not-an-email" }], subject: "Hi", body: "Hello" },
      deps({
        createDraft: async () => {
          created += 1;
          return { id: "nope" };
        },
      }),
    );
    assert.equal(created, 0);
    assert.equal(result.ok, false);
  });

  it("does not import the mail sender or write SQL from the tool executor", () => {
    const execute = readFileSync(new URL("../lib/mcp/execute.ts", import.meta.url), "utf8");
    const store = readFileSync(new URL("../lib/mcp/store.ts", import.meta.url), "utf8");
    assert.equal(/from ["']resend["']/.test(execute), false);
    assert.equal(execute.includes("executeAdminOutreach"), false);
    assert.equal(/from ["']resend["']/.test(store), false);
    assert.equal(store.includes("emails.send"), false);
    assert.equal(store.includes(".update("), false);
    assert.equal(store.includes(".delete("), false);
    assert.equal(store.includes("mcpCreateDraft"), true);
    assert.equal(store.includes('.insert('), true);
  });
});
