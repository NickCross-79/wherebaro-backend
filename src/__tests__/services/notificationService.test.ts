/**
 * Tests for notificationService
 */
import {
  sendPushNotifications,
  sendBaroArrivalNotification,
  sendBaroDepartingSoonNotification,
  sendBaroDepartureNotification,
  sendWishlistMatchNotifications,
} from "../../services/notificationService";

// ─── Mocks ───────────────────────────────────────────────────────────────────

jest.mock("expo-server-sdk", () => {
  const sendFn = jest.fn();
  const chunkFn = jest.fn((msgs: any[]) => [msgs]);
  const isTokenFn = jest.fn().mockReturnValue(true);

  return {
    Expo: Object.assign(
      jest.fn().mockImplementation(() => ({
        sendPushNotificationsAsync: sendFn,
        chunkPushNotifications: chunkFn,
      })),
      { isExpoPushToken: (...args: any[]) => isTokenFn(...args) }
    ),
    __sendFn: sendFn,
    __chunkFn: chunkFn,
    __isTokenFn: isTokenFn,
  };
});

jest.mock("../../services/wishlistService", () => ({
  pruneWishlistPushToken: jest.fn().mockResolvedValue(0),
}));

jest.mock("../../services/pushTokenService", () => ({
  getActivePushTokens: jest.fn().mockResolvedValue([]),
  deactivatePushToken: jest.fn(),
}));

const { __sendFn: mockSendPushNotificationsAsync, __chunkFn: mockChunkPushNotifications, __isTokenFn: mockIsExpoPushToken } =
  jest.requireMock("expo-server-sdk") as any;

import { getActivePushTokens, deactivatePushToken } from "../../services/pushTokenService";
const mockGetActiveTokens = getActivePushTokens as jest.Mock;
const mockDeactivateToken = deactivatePushToken as jest.Mock;
import { pruneWishlistPushToken } from "../../services/wishlistService";
const mockPruneWishlist = pruneWishlistPushToken as jest.Mock;

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("notificationService", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSendPushNotificationsAsync.mockReset();
    mockIsExpoPushToken.mockReturnValue(true);
  });

  // ── Per-type opt-out ───────────────────────────────────────────────────────

  describe("notification type preferences", () => {
    // Each Baro notification must ask getActivePushTokens for the audience that
    // opted in to that type. Passing no type asks for every active token, which
    // is how "Baro is leaving soon" used to reach people who had turned
    // departure alerts off.
    beforeEach(() => {
      mockGetActiveTokens.mockResolvedValue([]);
    });

    it("sends the arrival notification only to arrival subscribers", async () => {
      await sendBaroArrivalNotification("Larunda Relay");
      expect(mockGetActiveTokens).toHaveBeenCalledWith("arrival");
    });

    it("sends the departure notification only to departure subscribers", async () => {
      await sendBaroDepartureNotification();
      expect(mockGetActiveTokens).toHaveBeenCalledWith("departure");
    });

    it("sends the departing-soon warning only to departure subscribers", async () => {
      await sendBaroDepartingSoonNotification(3);
      expect(mockGetActiveTokens).toHaveBeenCalledWith("departure");
    });

    it("never asks for the unfiltered audience for a Baro notification", async () => {
      await sendBaroArrivalNotification("Larunda Relay");
      await sendBaroDepartingSoonNotification(3);
      await sendBaroDepartureNotification();

      for (const call of mockGetActiveTokens.mock.calls) {
        expect(call[0]).toBeDefined();
      }
    });
  });

  // ── sendPushNotifications ──────────────────────────────────────────────────

  describe("sendPushNotifications", () => {
    it("sends notifications to all active tokens", async () => {
      mockGetActiveTokens.mockResolvedValue(["token-1", "token-2"]);
      mockSendPushNotificationsAsync.mockResolvedValue([
        { status: "ok", id: "receipt-1" },
        { status: "ok", id: "receipt-2" },
      ]);

      const result = await sendPushNotifications("Title", "Body");

      expect(result.success).toBe(2);
      expect(result.failed).toBe(0);
    });

    it("returns early when no active tokens exist", async () => {
      mockGetActiveTokens.mockResolvedValue([]);
      const result = await sendPushNotifications("Title", "Body");

      expect(result.success).toBe(0);
      expect(result.failed).toBe(0);
      expect(mockSendPushNotificationsAsync).not.toHaveBeenCalled();
    });

    it("deactivates tokens that get DeviceNotRegistered error", async () => {
      mockGetActiveTokens.mockResolvedValue(["token-bad"]);
      mockSendPushNotificationsAsync.mockResolvedValue([
        { status: "error", message: "Device not registered", details: { error: "DeviceNotRegistered" } },
      ]);

      const result = await sendPushNotifications("Title", "Body");

      expect(result.failed).toBe(1);
      expect(mockDeactivateToken).toHaveBeenCalledWith("token-bad");
    });

    it("does NOT deactivate tokens for non-DeviceNotRegistered errors", async () => {
      mockGetActiveTokens.mockResolvedValue(["token-ok"]);
      mockSendPushNotificationsAsync.mockResolvedValue([
        { status: "error", message: "Some server error", details: { error: "MessageTooBig" } },
      ]);

      await sendPushNotifications("Title", "Body");
      expect(mockDeactivateToken).not.toHaveBeenCalled();
    });

    it("skips and deactivates invalid Expo push tokens", async () => {
      mockGetActiveTokens.mockResolvedValue(["invalid-token"]);
      mockIsExpoPushToken.mockReturnValue(false);
      mockSendPushNotificationsAsync.mockResolvedValue([]);

      await sendPushNotifications("Title", "Body");

      expect(mockDeactivateToken).toHaveBeenCalledWith("invalid-token");
    });

    it("passes data payload to notifications", async () => {
      mockGetActiveTokens.mockResolvedValue(["token-1"]);
      mockSendPushNotificationsAsync.mockResolvedValue([{ status: "ok" }]);

      await sendPushNotifications("T", "B", { type: "test" });

      const sentMessages = mockChunkPushNotifications.mock.calls[0][0];
      expect(sentMessages[0].data).toEqual({ type: "test" });
    });

    it("handles chunk send errors gracefully", async () => {
      mockGetActiveTokens.mockResolvedValue(["token-1"]);
      mockSendPushNotificationsAsync.mockRejectedValue(new Error("Network error"));

      // Should not throw
      const result = await sendPushNotifications("Title", "Body");
      expect(result.success).toBe(0);
      expect(result.failed).toBe(1);
    });

    it("matches tickets to the right tokens when an earlier chunk fails", async () => {
      // One message per chunk: the first chunk throws, the second reports its
      // device as unregistered. Only token-b may be deactivated.
      mockGetActiveTokens.mockResolvedValue(["token-a", "token-b"]);
      mockChunkPushNotifications.mockImplementationOnce((msgs: any[]) => msgs.map((m) => [m]));
      mockSendPushNotificationsAsync
        .mockRejectedValueOnce(new Error("Network error"))
        .mockResolvedValueOnce([
          { status: "error", message: "gone", details: { error: "DeviceNotRegistered" } },
        ]);

      const result = await sendPushNotifications("Title", "Body");

      expect(result).toEqual({ success: 0, failed: 2 });
      expect(mockDeactivateToken).toHaveBeenCalledTimes(1);
      expect(mockDeactivateToken).toHaveBeenCalledWith("token-b");
    });

    it("also removes a broadcast DeviceNotRegistered token from item wishlists", async () => {
      mockGetActiveTokens.mockResolvedValue(["token-bad"]);
      mockSendPushNotificationsAsync.mockResolvedValue([
        { status: "error", message: "gone", details: { error: "DeviceNotRegistered" } },
      ]);

      await sendPushNotifications("Title", "Body");

      expect(mockPruneWishlist).toHaveBeenCalledWith("token-bad");
    });

    it("counts a message with no ticket as failed without deactivating it", async () => {
      mockGetActiveTokens.mockResolvedValue(["token-1", "token-2"]);
      mockSendPushNotificationsAsync.mockResolvedValue([{ status: "ok" }]);

      const result = await sendPushNotifications("Title", "Body");

      expect(result).toEqual({ success: 1, failed: 1 });
      expect(mockDeactivateToken).not.toHaveBeenCalled();
    });
  });

  // ── sendBaroArrivalNotification ────────────────────────────────────────────

  describe("sendBaroArrivalNotification", () => {
    it("sends notification with Baro arrival title and location", async () => {
      mockGetActiveTokens.mockResolvedValue(["token-1"]);
      mockSendPushNotificationsAsync.mockResolvedValue([{ status: "ok" }]);

      await sendBaroArrivalNotification("Strata Relay");

      const sentMessages = mockChunkPushNotifications.mock.calls[0][0];
      expect(sentMessages[0].title).toContain("arrived");
      expect(sentMessages[0].body).toContain("Strata Relay");
      expect(sentMessages[0].data.type).toBe("baro-arrival");
    });
  });

  // ── sendBaroDepartingSoonNotification ──────────────────────────────────────

  describe("sendBaroDepartingSoonNotification", () => {
    it("sends notification with hours remaining", async () => {
      mockGetActiveTokens.mockResolvedValue(["token-1"]);
      mockSendPushNotificationsAsync.mockResolvedValue([{ status: "ok" }]);

      await sendBaroDepartingSoonNotification(3);

      const sentMessages = mockChunkPushNotifications.mock.calls[0][0];
      expect(sentMessages[0].title).toContain("leaving soon");
      expect(sentMessages[0].body).toContain("3");
      expect(sentMessages[0].data.type).toBe("baro-leaving-soon");
    });

    it("uses the singular when one hour is left", async () => {
      mockGetActiveTokens.mockResolvedValue(["token-1"]);
      mockSendPushNotificationsAsync.mockResolvedValue([{ status: "ok" }]);

      await sendBaroDepartingSoonNotification(1);

      const sentMessages = mockChunkPushNotifications.mock.calls[0][0];
      expect(sentMessages[0].body).toBe("Only 1 hour remaining to visit Baro Ki'teer");
    });
  });

  // ── sendBaroDepartureNotification ──────────────────────────────────────────

  describe("sendBaroDepartureNotification", () => {
    it("sends departure notification", async () => {
      mockGetActiveTokens.mockResolvedValue(["token-1"]);
      mockSendPushNotificationsAsync.mockResolvedValue([{ status: "ok" }]);

      await sendBaroDepartureNotification();

      const sentMessages = mockChunkPushNotifications.mock.calls[0][0];
      expect(sentMessages[0].title).toContain("departed");
      expect(sentMessages[0].data.type).toBe("baro-departure");
    });
  });

  // ── sendWishlistMatchNotifications ──────────────────────────────────────────

  describe("sendWishlistMatchNotifications", () => {
    it("sends single-item wishlist notification", async () => {
      mockSendPushNotificationsAsync.mockResolvedValue([{ status: "ok" }]);

      const result = await sendWishlistMatchNotifications(new Map([["token-1", ["Primed Flow"]]]));

      expect(result).toEqual({ success: 1, failed: 0 });
      const sentMessage = mockSendPushNotificationsAsync.mock.calls[0][0][0];
      expect(sentMessage.title).toContain("an item");
      expect(sentMessage.body).toContain("Grab it");
      expect(sentMessage.data.items).toEqual(["Primed Flow"]);
    });

    it("sends multi-item wishlist notification", async () => {
      mockSendPushNotificationsAsync.mockResolvedValue([{ status: "ok" }]);

      const result = await sendWishlistMatchNotifications(new Map([["token-1", ["Primed Flow", "Prisma Grinlok"]]]));

      expect(result).toEqual({ success: 1, failed: 0 });
      const sentMessage = mockSendPushNotificationsAsync.mock.calls[0][0][0];
      expect(sentMessage.title).toContain("2 items");
      expect(sentMessage.body).toContain("Grab them");
    });

    it("reports a failure for invalid push token", async () => {
      mockIsExpoPushToken.mockReturnValue(false);

      const result = await sendWishlistMatchNotifications(new Map([["bad-token", ["Item"]]]));

      expect(result).toEqual({ success: 0, failed: 1 });
      expect(mockDeactivateToken).toHaveBeenCalledWith("bad-token");
    });

    it("reports a failure when send fails with DeviceNotRegistered", async () => {
      mockSendPushNotificationsAsync.mockResolvedValue([
        { status: "error", message: "Not registered", details: { error: "DeviceNotRegistered" } },
      ]);

      const result = await sendWishlistMatchNotifications(new Map([["token-1", ["Item"]]]));

      expect(result).toEqual({ success: 0, failed: 1 });
      expect(mockDeactivateToken).toHaveBeenCalledWith("token-1");
    });

    it("removes a DeviceNotRegistered token from every item wishlist", async () => {
      // Wishlist-only tokens never live in pushTokens, so deactivating there is
      // not enough: without this they are retried on every Baro visit.
      mockSendPushNotificationsAsync.mockResolvedValue([
        { status: "error", message: "Not registered", details: { error: "DeviceNotRegistered" } },
      ]);

      await sendWishlistMatchNotifications(new Map([["token-1", ["Item"]]]));

      expect(mockPruneWishlist).toHaveBeenCalledWith("token-1");
    });

    it("removes an invalid token from every item wishlist", async () => {
      mockIsExpoPushToken.mockReturnValue(false);

      await sendWishlistMatchNotifications(new Map([["bad-token", ["Item"]]]));

      expect(mockPruneWishlist).toHaveBeenCalledWith("bad-token");
    });

    it("does not prune a token for a non-device error", async () => {
      mockSendPushNotificationsAsync.mockResolvedValue([
        { status: "error", message: "Rate limited", details: { error: "MessageRateExceeded" } },
      ]);

      await sendWishlistMatchNotifications(new Map([["token-1", ["Item"]]]));

      expect(mockPruneWishlist).not.toHaveBeenCalled();
      expect(mockDeactivateToken).not.toHaveBeenCalled();
    });

    it("still reports the failure if pruning the wishlists throws", async () => {
      mockSendPushNotificationsAsync.mockResolvedValue([
        { status: "error", message: "Not registered", details: { error: "DeviceNotRegistered" } },
      ]);
      mockPruneWishlist.mockRejectedValueOnce(new Error("db down"));

      const result = await sendWishlistMatchNotifications(new Map([["token-1", ["Item"]]]));

      expect(result).toEqual({ success: 0, failed: 1 });
      expect(mockDeactivateToken).toHaveBeenCalledWith("token-1");
    });

    it("reports a failure on unexpected error", async () => {
      mockSendPushNotificationsAsync.mockRejectedValue(new Error("Network error"));

      const result = await sendWishlistMatchNotifications(new Map([["token-1", ["Item"]]]));
      expect(result).toEqual({ success: 0, failed: 1 });
    });

    it("sends one request per chunk, not one per device", async () => {
      const matches = new Map(Array.from({ length: 250 }, (_, i) => [`t${i}`, [`Item ${i}`]] as [string, string[]]));
      mockChunkPushNotifications.mockImplementationOnce((m: any[]) => [m.slice(0, 100), m.slice(100, 200), m.slice(200)]);
      mockSendPushNotificationsAsync.mockImplementation(async (c: any[]) => c.map(() => ({ status: "ok" })));

      const result = await sendWishlistMatchNotifications(matches);

      expect(result).toEqual({ success: 250, failed: 0 });
      expect(mockSendPushNotificationsAsync).toHaveBeenCalledTimes(3);
      const sent = mockSendPushNotificationsAsync.mock.calls.flatMap(([c]: any) => c);
      expect(sent.every((m: any) => m.data.items[0] === `Item ${m.to.slice(1)}`)).toBe(true);
    });

    it("keeps going when one chunk fails", async () => {
      const matches = new Map(["a", "b", "c"].map((t) => [t, ["Item"]] as [string, string[]]));
      mockChunkPushNotifications.mockImplementationOnce((m: any[]) => m.map((x) => [x]));
      mockSendPushNotificationsAsync
        .mockResolvedValueOnce([{ status: "ok" }])
        .mockRejectedValueOnce(new Error("Network error"))
        .mockResolvedValueOnce([{ status: "ok" }]);

      expect(await sendWishlistMatchNotifications(matches)).toEqual({ success: 2, failed: 1 });
      expect(mockDeactivateToken).not.toHaveBeenCalled();
    });

    it("still reaches everyone else when a token from another project is mixed in", async () => {
      const tokens = Array.from({ length: 100 }, (_, i) => (i === 37 ? "stray" : `t${i}`));
      const delivered: string[] = [];
      mockSendPushNotificationsAsync.mockImplementation(async (c: any[]) => {
        if (c.length > 1 && c.some((m) => m.to === "stray")) {
          throw Object.assign(new Error("mixed projects"), { code: "PUSH_TOO_MANY_EXPERIENCE_IDS" });
        }
        delivered.push(...c.map((m) => m.to));
        return c.map(() => ({ status: "ok" }));
      });

      await sendWishlistMatchNotifications(new Map(tokens.map((t) => [t, ["Item"]])));

      expect(delivered).toEqual(tokens); // each exactly once, in order
    });
  });
});
