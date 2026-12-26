/**
 * Tests that the duplicate merge endpoint needs the admin key, only previews
 * unless told to apply, and never changes anything without a backup.
 */
import { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => ({ app: { http: jest.fn() } }));

const insertOne = jest.fn();
jest.mock("../../db/database.service", () => ({
  connectToDatabase: jest.fn(),
  db: { client: "client", collection: jest.fn(() => ({ insertOne })) },
}));
jest.mock("../../scripts/mergeDuplicateItems", () => ({ collectBackup: jest.fn(), run: jest.fn() }));

import { mergeDuplicatesManualHttp } from "../../functions/manual/mergeDuplicatesManual";
import { collectBackup, run } from "../../scripts/mergeDuplicateItems";
import { connectToDatabase } from "../../db/database.service";

const originalKey = process.env.ADMIN_API_KEY;

beforeEach(() => {
  process.env.ADMIN_API_KEY = "key";
  insertOne.mockResolvedValue({});
  (collectBackup as jest.Mock).mockResolvedValue({ items: [{ wishlistPushTokens: ["secret-token"] }] });
  (run as jest.Mock).mockResolvedValue(0);
});

afterAll(() => {
  if (originalKey === undefined) delete process.env.ADMIN_API_KEY;
  else process.env.ADMIN_API_KEY = originalKey;
});

function call(query = "", key = "key") {
  return mergeDuplicatesManualHttp(
    {
      headers: { get: () => `Bearer ${key}` },
      query: new URLSearchParams(query),
    } as unknown as HttpRequest,
    { log: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as InvocationContext
  );
}

describe("mergeDuplicatesManual", () => {
  it("rejects a wrong key without touching the database", async () => {
    expect((await call("apply=true", "wrong")).status).toBe(401);
    expect(connectToDatabase).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it.each(["", "apply=false", "apply=1", "apply"])("only previews for ?%s", async (query) => {
    expect((await call(query)).status).toBe(200);
    expect(run).toHaveBeenCalledWith("client", false, expect.any(Function));
    expect(insertOne).not.toHaveBeenCalled();
  });

  it("stores a backup before applying, and does not return it", async () => {
    const response = await call("apply=true");

    expect(run).toHaveBeenCalledWith("client", true, expect.any(Function));
    expect(insertOne.mock.invocationCallOrder[0]).toBeLessThan((run as jest.Mock).mock.invocationCallOrder[0]);
    expect(response.body).not.toContain("secret-token");
  });

  it("changes nothing when the backup fails", async () => {
    insertOne.mockRejectedValue(new Error("no space"));

    expect((await call("apply=true")).status).toBe(500);
    expect(run).not.toHaveBeenCalled();
  });
});
