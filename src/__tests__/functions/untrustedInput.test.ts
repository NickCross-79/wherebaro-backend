/**
 * A public request body is parsed JSON, so any field can be an object. One like
 * {"$ne": null} reaching a MongoDB query matches other people's data, which let
 * anyone edit or delete reviews and wipe push tokens. These endpoints must
 * reject anything that is not a plain string before doing any work.
 */
import { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => ({ app: { http: jest.fn() } }));
jest.mock("expo-server-sdk", () => ({
  Expo: { isExpoPushToken: (t: unknown) => typeof t === "string" && /^ExponentPushToken\[.+\]$/.test(t) },
}));

const mockJob = jest.fn();
const mockJobs = (...names: string[]) =>
  Object.fromEntries(names.map((n) => [n, (...args: unknown[]) => mockJob(...args)]));

jest.mock("../../jobs/deleteReview.job", () => mockJobs("deleteReviewJob"));
jest.mock("../../jobs/updateReview.job", () => mockJobs("updateReviewJob"));
jest.mock("../../jobs/postReview.job", () => mockJobs("postReviewJob"));
jest.mock("../../jobs/reportReview.job", () => mockJobs("reportReviewJob"));
jest.mock("../../jobs/like.job", () => mockJobs("likeJob", "unlikeJob"));
jest.mock("../../jobs/vote.job", () => mockJobs("voteJob", "removeVoteJob"));
jest.mock("../../jobs/registerPushToken.job", () => mockJobs("registerPushTokenJob"));
jest.mock("../../jobs/removePushToken.job", () => mockJobs("removePushTokenJob"));
jest.mock("../../jobs/wishlistPushTokens.job", () =>
  mockJobs("addWishlistPushTokenJob", "removeWishlistPushTokenJob", "bulkSyncWishlistPushTokenJob")
);

import { deleteReview } from "../../functions/api/deleteReview";
import { updateReview } from "../../functions/api/updateReview";
import { postReview } from "../../functions/api/postReview";
import { reportReview } from "../../functions/api/reportReview";
import { likeItem } from "../../functions/api/likeItem";
import { unlikeItem } from "../../functions/api/unlikeItem";
import { voteItem } from "../../functions/api/voteItem";
import { removeVote } from "../../functions/api/removeVote";
import { registerPushToken } from "../../functions/api/registerPushToken";
import { removePushToken } from "../../functions/api/removePushToken";
import { addWishlistPushToken } from "../../functions/api/addWishlistPushToken";
import { removeWishlistPushToken } from "../../functions/api/removeWishlistPushToken";
import { bulkSyncWishlistPushToken } from "../../functions/api/bulkSyncWishlistPushToken";

const ID = "64b7f0c2a1b2c3d4e5f60718";
const TOKEN = "ExponentPushToken[abc123]";
const context = { log: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as InvocationContext;

function request(body: unknown): HttpRequest {
  const text = JSON.stringify(body);
  return { method: "POST", url: "https://example.test/api", text: async () => text, json: async () => JSON.parse(text) } as unknown as HttpRequest;
}

const review = { content: "c", date: "2026-01-02", time: "10:00:00", uid: "u" };
const endpoints: [string, (r: HttpRequest, c: InvocationContext) => Promise<any>, Record<string, unknown>][] = [
  ["deleteReview", deleteReview, { review_id: ID, uid: "u" }],
  ["updateReview", updateReview, { review_id: ID, ...review }],
  ["postReview", postReview, { item_oid: ID, user: "me", ...review }],
  ["reportReview", reportReview, { review_id: ID, uid: "u" }],
  ["likeItem", likeItem, { item_oid: ID, uid: "u" }],
  ["unlikeItem", unlikeItem, { item_oid: ID, uid: "u" }],
  ["voteItem", voteItem, { item_oid: ID, uid: "u", voteType: "buy" }],
  ["removeVote", removeVote, { item_oid: ID, uid: "u" }],
  ["registerPushToken", registerPushToken, { token: TOKEN, deviceId: "d" }],
  ["removePushToken", removePushToken, { token: TOKEN }],
  ["addWishlistPushToken", addWishlistPushToken, { item_oid: ID, pushToken: TOKEN, uid: "u" }],
  ["removeWishlistPushToken", removeWishlistPushToken, { item_oid: ID, pushToken: TOKEN, uid: "u" }],
  ["bulkSyncWishlistPushToken", bulkSyncWishlistPushToken, { item_oids: [ID], pushToken: TOKEN, action: "remove" }],
];

const cases = endpoints.flatMap(([name, handler, valid]) =>
  Object.keys(valid).map((field) => ({ name, handler, valid, field }))
);

beforeEach(() => mockJob.mockReset().mockResolvedValue({}));

describe("public write endpoints", () => {
  it.each(endpoints)("%s accepts a normal request", async (_name, handler, valid) => {
    const response = await handler(request(valid), context);

    expect(response.status).toBeLessThan(300);
    expect(mockJob).toHaveBeenCalledTimes(1);
  });

  it.each(cases)("$name rejects a query operator in $field", async ({ handler, valid, field }) => {
    for (const bad of [{ $ne: null }, [{ $ne: null }], 1, true]) {
      const response = await handler(request({ ...valid, [field]: bad }), context);
      expect(response.status).toBe(400);
    }
    expect(mockJob).not.toHaveBeenCalled();
  });

  it("removeWishlistPushToken still accepts a removal with no token (alerts off)", async () => {
    const response = await removeWishlistPushToken(request({ item_oid: ID, pushToken: null }), context);

    expect(response.status).toBe(200);
  });
});
