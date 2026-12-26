/**
 * Tests for syncService
 */
import { ObjectId } from "mongodb";
import { getChangedFields, mergeOfferingDates, syncItems } from "../../services/syncService";
import Item from "../../models/Item";

// ─── Mocks ───────────────────────────────────────────────────────────────────

jest.mock("../../db/database.service", () => ({
    connectToDatabase: jest.fn(),
    collections: {},
}));

jest.mock("@wfcd/items", () =>
    jest.fn().mockImplementation(() => [
        { name: "Xenoflora Pedestal Decoration", uniqueName: "/Lotus/Types/Items/ShipDecos/Pedestal" },
        { name: "Blueprint", uniqueName: "/Lotus/A" },
        { name: "Blueprint", uniqueName: "/Lotus/B" },
    ])
);

import { collections } from "../../db/database.service";

/** `find()` for the looser name match: the names stored in the database. */
const findNames = (docs: any[] = []) =>
    jest.fn().mockReturnValue({ project: () => ({ toArray: async () => docs }) });

const mockCollections = collections as Record<string, any>;

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("syncService", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        delete mockCollections.items;
    });

    // ── getChangedFields ─────────────────────────────────────────────────────

    describe("getChangedFields", () => {
        it("returns null when nothing changed", () => {
            const wiki = {
                name: "Primed Flow",
                wikiImageLink: "img.png",
                link: "/link",
                creditPrice: 175000,
                ducatPrice: 300,
                type: "Mod",
                offeringDates: ["2024-01-10"],
            };
            const db = { ...wiki };
            expect(getChangedFields(wiki, db)).toBeNull();
        });

        it("detects changed scalar fields", () => {
            const wiki = {
                name: "Primed Flow",
                wikiImageLink: "new-img.png",
                link: "/link",
                creditPrice: 200000,
                ducatPrice: 300,
                type: "Mod",
                offeringDates: ["2024-01-10"],
            };
            const db = {
                name: "Primed Flow",
                wikiImageLink: "old-img.png",
                link: "/link",
                creditPrice: 175000,
                ducatPrice: 300,
                type: "Mod",
                offeringDates: ["2024-01-10"],
            };
            const result = getChangedFields(wiki, db);
            expect(result).toEqual({
                wikiImageLink: "new-img.png",
                creditPrice: 200000,
            });
        });

        it("detects changed offeringDates regardless of order", () => {
            const wiki = {
                name: "Primed Flow",
                wikiImageLink: "img.png",
                link: "/link",
                creditPrice: 175000,
                ducatPrice: 300,
                type: "Mod",
                offeringDates: ["2024-01-10", "2024-03-15"],
            };
            const db = {
                name: "Primed Flow",
                wikiImageLink: "img.png",
                link: "/link",
                creditPrice: 175000,
                ducatPrice: 300,
                type: "Mod",
                offeringDates: ["2024-01-10"],
            };
            const result = getChangedFields(wiki, db);
            expect(result).toEqual({
                offeringDates: ["2024-01-10", "2024-03-15"],
            });
        });

        it("treats same offeringDates in different order as unchanged", () => {
            const wiki = {
                name: "Primed Flow",
                wikiImageLink: "img.png",
                link: "/link",
                creditPrice: 175000,
                ducatPrice: 300,
                type: "Mod",
                offeringDates: ["2024-03-15", "2024-01-10"],
            };
            const db = {
                name: "Primed Flow",
                wikiImageLink: "img.png",
                link: "/link",
                creditPrice: 175000,
                ducatPrice: 300,
                type: "Mod",
                offeringDates: ["2024-01-10", "2024-03-15"],
            };
            expect(getChangedFields(wiki, db)).toBeNull();
        });

        it("does not include preserved fields even if they differ", () => {
            const wiki = {
                name: "Primed Flow",
                wikiImageLink: "img.png",
                link: "/link",
                creditPrice: 175000,
                ducatPrice: 300,
                type: "Mod",
                offeringDates: ["2024-01-10"],
            };
            const db = {
                ...wiki,
                _id: new ObjectId(),
                likes: ["user1"],
                reviews: ["review1"],
                uniqueName: "/some/path",
                wishlistPushTokens: ["token1"],
                wishlistCount: 5,
            };
            expect(getChangedFields(wiki, db)).toBeNull();
        });
    });

    // ── syncItems ────────────────────────────────────────────────────────────

    describe("syncItems", () => {
        it("throws when items collection is not initialized", async () => {
            const items = [new Item("Test", "img.png", "", "/link", 100, 200, "Mod", [], [], [])];
            await expect(syncItems(items)).rejects.toThrow("Items collection not initialized");
        });

        it("updates only changed fields on existing items", async () => {
            const dbItemId = new ObjectId();
            const mockFindOne = jest.fn().mockResolvedValue({
                _id: dbItemId,
                name: "Primed Flow",
                wikiImageLink: "old-img.png",
                link: "/link",
                creditPrice: 175000,
                ducatPrice: 300,
                type: "Mod",
                offeringDates: ["2024-01-10"],
                likes: ["user1"],
                reviews: ["review1"],
                uniqueName: "/some/path",
                wishlistPushTokens: ["token1"],
                wishlistCount: 3,
            });
            const mockUpdateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
            const mockInsertOne = jest.fn();

            mockCollections.items = {
                findOne: mockFindOne,
                updateOne: mockUpdateOne,
                insertOne: mockInsertOne,
            };

            const wikiItems = [
                new Item("Primed Flow", "new-img.png", "", "/link", 175000, 300, "Mod", ["2024-01-10"], [], []),
            ];

            const result = await syncItems(wikiItems);

            expect(result.matchedItems).toBe(1);
            expect(result.updatedItems).toBe(1);
            expect(result.newItems).toBe(0);
            expect(result.changes).toEqual([
                { name: "Primed Flow", fieldsUpdated: ["wikiImageLink"] },
            ]);

            // Should only update the changed field, not preserved ones
            expect(mockUpdateOne).toHaveBeenCalledWith(
                { _id: dbItemId },
                { $set: { wikiImageLink: "new-img.png" } }
            );
            expect(mockInsertOne).not.toHaveBeenCalled();
        });

        it("skips update when item has no changes", async () => {
            mockCollections.items = {
                findOne: jest.fn().mockResolvedValue({
                    _id: new ObjectId(),
                    name: "Primed Flow",
                    wikiImageLink: "img.png",
                    link: "/link",
                    creditPrice: 175000,
                    ducatPrice: 300,
                    type: "Mod",
                    offeringDates: ["2024-01-10"],
                }),
                updateOne: jest.fn(),
                insertOne: jest.fn(),
            };

            const wikiItems = [
                new Item("Primed Flow", "img.png", "", "/link", 175000, 300, "Mod", ["2024-01-10"], [], []),
            ];

            const result = await syncItems(wikiItems);

            expect(result.matchedItems).toBe(1);
            expect(result.updatedItems).toBe(0);
            expect(result.changes).toEqual([]);
            expect(mockCollections.items.updateOne).not.toHaveBeenCalled();
        });

        it("inserts new items that don't exist in DB", async () => {
            const mockInsertOne = jest.fn().mockResolvedValue({ insertedId: new ObjectId() });

            mockCollections.items = {
                find: findNames(),
                findOne: jest.fn().mockResolvedValue(null),
                updateOne: jest.fn(),
                insertOne: mockInsertOne,
            };

            const wikiItems = [
                new Item("New Item", "img.png", "", "/link", 100000, 200, "Weapon", ["2024-05-01"], [], []),
            ];

            const result = await syncItems(wikiItems);

            expect(result.newItems).toBe(1);
            expect(result.matchedItems).toBe(0);
            expect(mockInsertOne).toHaveBeenCalledWith(
                expect.objectContaining({
                    name: "New Item",
                    wikiImageLink: "img.png",
                    link: "/link",
                    creditPrice: 100000,
                    ducatPrice: 200,
                    type: "Weapon",
                    offeringDates: ["2024-05-01"],
                    likes: [],
                    reviews: [],
                    wishlistPushTokens: [],
                    wishlistCount: 0,
                })
            );
        });

        it("handles multiple items with mixed results", async () => {
            const existingId = new ObjectId();
            const findOneMock = jest.fn()
                .mockResolvedValueOnce({
                    _id: existingId,
                    name: "Primed Flow",
                    wikiImageLink: "img.png",
                    link: "/link",
                    creditPrice: 175000,
                    ducatPrice: 300,
                    type: "Mod",
                    offeringDates: ["2024-01-10"],
                })
                .mockResolvedValueOnce(null);

            mockCollections.items = {
                find: findNames(),
                findOne: findOneMock,
                updateOne: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
                insertOne: jest.fn().mockResolvedValue({ insertedId: new ObjectId() }),
            };

            const wikiItems = [
                new Item("Primed Flow", "img.png", "", "/link", 175000, 300, "Mod", ["2024-01-10"], [], []),
                new Item("New Weapon", "weapon.png", "", "/weapon", 50000, 500, "Weapon", ["2024-06-01"], [], []),
            ];

            const result = await syncItems(wikiItems);

            expect(result.totalWikiItems).toBe(2);
            expect(result.matchedItems).toBe(1);
            expect(result.updatedItems).toBe(0);
            expect(result.newItems).toBe(1);
        });

        /** A tiny in-memory items collection, so matching runs for real. */
        const store = (docs: any[]) => {
            mockCollections.items = {
                find: findNames(docs),
                findOne: jest.fn(async (q: any) =>
                    docs.find((d) =>
                        q._id ? d._id === q._id
                            : q.name ? q.name.$regex.test(d.name)
                                : q.uniqueName.$in.includes(d.uniqueName)) ?? null),
                updateOne: jest.fn(),
                insertOne: jest.fn(),
            };
        };
        const wiki = (name: string) => new Item(name, "img.png", "", "/link", 1, 1, "Cosmetic", ["2024-01-10"], [], []);

        it.each([
            ["the side written differently", "Left Prisma Latron Shoulder Plate", { name: "Prisma Latron Shoulder Plate (Left)" }],
            ["a curly apostrophe", "Ki'Teer Drone", { name: "Ki’Teer Drone" }],
            ["an internal name from Baro's listing", "Xenoflora Pedestal Decoration", {
                name: "Liset Prop Pedestal", uniqueName: "/Lotus/Types/Items/ShipDecos/Pedestal",
            }],
        ])("updates the stored item instead of adding a copy: %s", async (_case, wikiName, stored) => {
            const _id = new ObjectId();
            store([{ _id, ...stored }]);

            const result = await syncItems([wiki(wikiName)]);

            expect(result.newItems).toBe(0);
            expect(mockCollections.items.insertOne).not.toHaveBeenCalled();
            expect(mockCollections.items.updateOne.mock.calls[0][0]).toEqual({ _id });
        });

        it("does not take over an item the wiki lists under its own name", async () => {
            store([{ _id: new ObjectId(), name: "Other Item", uniqueName: "/Lotus/Types/Items/ShipDecos/Pedestal" }]);

            const result = await syncItems([wiki("Other Item"), wiki("Xenoflora Pedestal Decoration")]);

            expect(result.newItems).toBe(1);
        });
    });

    // ── offering dates ───────────────────────────────────────────────────────

    describe("offering dates", () => {
        it("keeps the current visit when the wiki hasn't listed it yet", () => {
            expect(mergeOfferingDates(["2025-01-10"], ["2025-01-10", "2026-12-25"])).toEqual(["2025-01-10", "2026-12-25"]);
        });

        it("keeps every visit of an item the wiki lists no dates for", () => {
            const dates = ["2026-10-16", "2026-11-27", "2026-12-25"];
            expect(mergeOfferingDates([], dates)).toEqual(dates);
        });

        it("doesn't count one visit twice when the wiki dates it a day apart", () => {
            expect(mergeOfferingDates(["2026-12-26"], ["2026-12-25"])).toEqual(["2026-12-26"]);
        });

        it("still lets the wiki correct older dates", () => {
            expect(mergeOfferingDates(["2025-01-10", "2026-11-06"], ["2025-01-10", "2026-10-16"])).toEqual(["2025-01-10", "2026-11-06"]);
        });

        it("never replaces stored details with a blank from the wiki", () => {
            const base = { name: "A", link: "/a", creditPrice: 1, ducatPrice: 1, type: "Mod", offeringDates: [] };
            expect(getChangedFields({ ...base, wikiImageLink: "" }, { ...base, wikiImageLink: "stored.png" })).toBeNull();
        });
    });
});
