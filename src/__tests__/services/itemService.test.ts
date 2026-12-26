/**
 * Tests for itemService
 */
import { ObjectId } from "mongodb";
import { backfillItemData, fetchAllItems, resolveBaroInventory } from "../../services/itemService";
import { BaroApiInventoryItem } from "../../services/baroApiService";
import Item from "../../models/Item";

// ─── Mocks ───────────────────────────────────────────────────────────────────

jest.mock("../../db/database.service", () => ({
  connectToDatabase: jest.fn(),
  collections: {},
}));

import { collections } from "../../db/database.service";
const mockCollections = collections as Record<string, any>;

jest.mock("../../utils/itemMappings", () => ({
  MANUAL_UNIQUE_NAME_MAP: {},
  isIgnoredBaroItem: jest.fn((name: string) =>
    ["void surplus", "dragon mod pack"].includes(name.toLowerCase())
  ),
}));

// Mock @wfcd/items — returns a fake list of items
jest.mock("@wfcd/items", () => {
  return jest.fn().mockImplementation(() => [
    {
      name: "Archwing Rifle Ammo Max",
      uniqueName: "/Lotus/Upgrades/Mods/Archwing/Rifle/Expert/ArchwingRifleAmmoMaxModExpert",
      imageName: "archwing-rifle-ammo-max.png",
      type: "Mod",
      category: "Mods",
    },
    {
      name: "Prisma Grinlok",
      uniqueName: "/Lotus/Weapons/Tenno/Rifle/PrismaGrinlok",
      imageName: "prisma-grinlok.png",
      type: "Primary",
      category: "Weapons",
    },
    { name: "Blueprint", uniqueName: "/Lotus/Types/Keys/MummyQuestKeyBlueprint", type: "Key" },
    { name: "Blueprint", uniqueName: "/Lotus/Types/Keys/OtherBlueprint", type: "Key" },
  ]);
});

// Mock the mod image generator so tests don't attempt real canvas rendering
jest.mock("../../services/modGeneratorLoader");
import { generateModImage } from "../../services/modGeneratorLoader";
const mockGenerate = generateModImage as jest.MockedFunction<typeof generateModImage>;

// Mock tempModImageService so storeTempModImage calls are captured
jest.mock("../../services/tempModImageService", () => ({
  storeTempModImage: jest.fn().mockResolvedValue(undefined),
  MOD_IMAGE_SENTINEL: "temp:modImage",
}));
import { storeTempModImage } from "../../services/tempModImageService";
const mockStoreTempModImage = storeTempModImage as jest.MockedFunction<typeof storeTempModImage>;

// Mock the Public Export lookup so tests never touch the network. Defaults to
// "not in the export"; typeForItem keeps its real behaviour.
jest.mock("../../services/publicExportService", () => ({
  lookupPublicExportItem: jest.fn().mockResolvedValue(null),
  typeForItem: jest.requireActual("../../services/publicExportService").typeForItem,
}));
import { lookupPublicExportItem } from "../../services/publicExportService";
const mockLookupExport = lookupPublicExportItem as jest.MockedFunction<typeof lookupPublicExportItem>;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Creates a mock `items` collection.
 * `findResults` is what the batch `.find().project().toArray()` inside
 * `identifyNewItems` will return — pass the uniqueNames of items that
 * already exist in the DB so the service knows they are NOT new.
 */
function mockItemsCollection(
  overrides: Record<string, jest.Mock> = {},
  findResults: any[] = []
) {
  const toArray = jest.fn().mockResolvedValue(findResults);
  const col = {
    find: jest.fn().mockReturnValue({
      project: jest.fn().mockReturnValue({ toArray }),
      toArray,
    }),
    findOne: jest.fn().mockResolvedValue(null),
    insertOne: jest.fn().mockResolvedValue({ insertedId: new ObjectId() }),
    updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
    ...overrides,
  };
  mockCollections.items = col;
  return col;
}

function mockUnknownItemsCollection(overrides: Record<string, jest.Mock> = {}) {
  const col = {
    updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
    ...overrides,
  };
  mockCollections.unknownItems = col;
  return col;
}

function inventoryEntry(overrides: Partial<BaroApiInventoryItem> = {}): BaroApiInventoryItem {
  return {
    uniqueName: "/Lotus/Upgrades/Mods/Archwing/Rifle/Expert/ArchwingRifleAmmoMaxModExpert",
    item: "Archwing Rifle Ammo Max",
    ducats: 300,
    credits: 175000,
    ...overrides,
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("itemService", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete mockCollections.items;
    delete mockCollections.unknownItems;
  });

  // ── fetchAllItems ──────────────────────────────────────────────────────────

  describe("fetchAllItems", () => {
    it("returns all items from the database", async () => {
      const items = [
        { _id: new ObjectId(), name: "Primed Flow" },
        { _id: new ObjectId(), name: "Prisma Grinlok" },
      ];
      mockItemsCollection({
        find: jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue(items) }),
      });

      const result = await fetchAllItems();
      expect(result).toHaveLength(2);
      // Tokens are most of the collection's size: they must not even be loaded.
      expect(mockCollections.items.find).toHaveBeenCalledWith({}, { projection: { wishlistPushTokens: 0 } });
      expect(result[0].name).toBe("Primed Flow");
    });

    it("returns empty array when no items exist", async () => {
      mockItemsCollection();
      const result = await fetchAllItems();
      expect(result).toEqual([]);
    });

    it("throws when items collection is not initialized", async () => {
      await expect(fetchAllItems()).rejects.toThrow("Database collection not initialized");
    });
  });

  // ── resolveBaroInventory ───────────────────────────────────────────────────

  describe("resolveBaroInventory", () => {
    it("resolves existing items by uniqueName key match", async () => {
      const existingId = new ObjectId();
      const existingUniqueName = "/Lotus/Upgrades/Mods/Archwing/Rifle/Expert/ArchwingRifleAmmoMaxModExpert";
      // Pass uniqueName in findResults so identifyNewItems sees this item as
      // already in the DB and does NOT flag it as new (preventing image gen).
      // findOne returns null for name queries and the existing item for key queries.
      const col = mockItemsCollection(
        {
          findOne: jest.fn().mockImplementation((query: any) => {
            if (query?.uniqueName?.$in?.includes(existingUniqueName)) {
              return Promise.resolve({ _id: existingId, uniqueName: existingUniqueName });
            }
            return Promise.resolve(null);
          }),
        },
        [{ uniqueName: existingUniqueName }]
      );
      mockUnknownItemsCollection();

      const result = await resolveBaroInventory([inventoryEntry()]);

      expect(result.inventoryIds).toHaveLength(1);
      expect(result.inventoryIds[0]).toEqual(existingId);
      expect(col.updateOne).toHaveBeenCalledWith(
        { _id: existingId },
        { $addToSet: { offeringDates: expect.any(String) } }
      );
    });

    // The app marks an item NEW when it has one offering date, and a new record
    // starts with one, so every case here used to bring back a false NEW tag.
    describe("recognising an item that is already stored", () => {
      const store = (doc: any) =>
        mockItemsCollection({
          findOne: jest.fn(async (q: any) => {
            if (q._id) return q._id === doc._id ? doc : null;
            if (q.name) return q.name === doc.name ? doc : null;
            return q.uniqueName.$in.includes(doc.uniqueName) ? doc : null;
          }),
        }, [doc]);

      it.each([
        ["different capitals", "Masker's Theodolite CrewSuit", "Masker's Theodolite Crewsuit"],
        ["a curly apostrophe", "Ki’Teer Drone", "Ki'Teer Drone"],
        ["the side written differently", "Prisma Latron Shoulder Plate (Left)", "Left Prisma Latron Shoulder Plate"],
      ])("matches the name with %s", async (_case, stored, listed) => {
        const _id = new ObjectId();
        const col = store({ _id, name: stored, uniqueName: "/Lotus/Misspelled" });

        const result = await resolveBaroInventory([inventoryEntry({ item: listed, uniqueName: "/Lotus/StoreItems/Types/X" })]);

        expect(result.inventoryIds).toEqual([_id]);
        expect(col.insertOne).not.toHaveBeenCalled();
        expect(col.updateOne).toHaveBeenCalledWith({ _id }, { $addToSet: { offeringDates: expect.any(String) } });
      });

      it("matches a uniqueName stored with the store prefix", async () => {
        const _id = new ObjectId();
        const col = store({ _id, name: "Old Name", uniqueName: "/Lotus/StoreItems/Types/Thing" });

        const result = await resolveBaroInventory([inventoryEntry({ item: "New Name", uniqueName: "/Lotus/Types/Thing" })]);

        expect(result.inventoryIds).toEqual([_id]);
        expect(col.insertOne).not.toHaveBeenCalled();
      });

      it("matches the item's proper name when Baro's listing shows an internal one", async () => {
        const _id = new ObjectId();
        const col = store({ _id, name: "Xenoflora Pedestal Decoration", uniqueName: "/Lotus/Wrong" });
        mockLookupExport.mockResolvedValueOnce({
          uniqueName: "/Lotus/Types/Pedestal", name: "Xenoflora Pedestal Decoration", manifest: "ExportResources", imageUrl: "",
        });

        const result = await resolveBaroInventory([
          inventoryEntry({ item: "Liset Prop Pedestal", uniqueName: "/Lotus/StoreItems/Types/Pedestal" }),
        ]);

        expect(result.inventoryIds).toEqual([_id]);
        expect(col.insertOne).not.toHaveBeenCalled();
      });

      it("fills in a missing uniqueName in the form later lookups search for", async () => {
        const _id = new ObjectId();
        const col = store({ _id, name: "Ki'Teer Drone" });

        await resolveBaroInventory([inventoryEntry({ item: "Ki'Teer Drone", uniqueName: "/Lotus/StoreItems/Types/Drone" })]);

        expect(col.updateOne).toHaveBeenCalledWith({ _id }, expect.objectContaining({ $set: { uniqueName: "/Lotus/Types/Drone" } }));
      });

      it("does not mistake one side of a pair for the other", async () => {
        const col = store({ _id: new ObjectId(), name: "Left Eos Prime Spurs", uniqueName: "/Lotus/L" });
        mockUnknownItemsCollection();

        await resolveBaroInventory([inventoryEntry({ item: "Right Eos Prime Spurs", uniqueName: "/Lotus/R" })]);

        expect(col.insertOne).toHaveBeenCalled();
      });

      it("stores Baro's own name when @wfcd/items only says \"Blueprint\"", async () => {
        const col = mockItemsCollection();

        await resolveBaroInventory([
          inventoryEntry({ item: "Mummy Quest Key Blueprint", uniqueName: "/Lotus/StoreItems/Types/Keys/MummyQuestKeyBlueprint" }),
        ]);

        expect(col.insertOne.mock.calls[0][0].name).toBe("Mummy Quest Key Blueprint");
      });
    });

    it("creates new item when not found in DB but matched via wfcd", async () => {
      const insertedId = new ObjectId();
      const col = mockItemsCollection({
        findOne: jest.fn().mockResolvedValue(null),
        insertOne: jest.fn().mockResolvedValue({ insertedId }),
      });
      mockUnknownItemsCollection();

      const result = await resolveBaroInventory([inventoryEntry()]);

      expect(result.inventoryIds).toHaveLength(1);
      expect(result.inventoryIds[0]).toEqual(insertedId);
      expect(col.insertOne).toHaveBeenCalled();
    });

    it("skips ignored items (Void Surplus, Dragon Mod Pack)", async () => {
      mockItemsCollection();
      mockUnknownItemsCollection();

      const result = await resolveBaroInventory([
        inventoryEntry({ item: "Void Surplus", uniqueName: "/Void" }),
        inventoryEntry({ item: "Dragon Mod Pack", uniqueName: "/Dragon" }),
      ]);

      expect(result.inventoryIds).toHaveLength(0);
      expect(result.ignoredItems).toEqual(["Void Surplus", "Dragon Mod Pack"]);
    });

    it("adds a new item from the Public Export when @wfcd/items doesn't know it yet", async () => {
      const insertedId = new ObjectId();
      const col = mockItemsCollection({
        findOne: jest.fn().mockResolvedValue(null),
        insertOne: jest.fn().mockResolvedValue({ insertedId }),
      });
      mockUnknownItemsCollection();
      mockLookupExport.mockResolvedValueOnce({
        uniqueName: "/Lotus/Types/Items/ShipDecos/Tau/LisetPropBaroKiTeerXenofloraPedestal",
        name: "Xenoflora Pedestal Decoration",
        manifest: "ExportResources",
        imageUrl: "https://content.warframe.com/PublicExport/Lotus/Interface/Icons/Pedestal.png!00_x",
      });

      const result = await resolveBaroInventory([
        inventoryEntry({
          item: "Liset Prop Baro Ki Teer Xenoflora Pedestal",
          uniqueName: "/Lotus/StoreItems/Types/Items/ShipDecos/Tau/LisetPropBaroKiTeerXenofloraPedestal",
          ducats: 0,
          credits: 1000000,
        }),
      ]);

      expect(result.inventoryIds).toEqual([insertedId]);
      expect(result.unmatchedItems).toHaveLength(0);
      const inserted = col.insertOne.mock.calls[0][0];
      expect(inserted).toMatchObject({
        name: "Xenoflora Pedestal Decoration",
        type: "Decoration",
        wikiImageLink: "https://content.warframe.com/PublicExport/Lotus/Interface/Icons/Pedestal.png!00_x",
        cdnImageLink: "https://content.warframe.com/PublicExport/Lotus/Interface/Icons/Pedestal.png!00_x",
        uniqueName: "/Lotus/Types/Items/ShipDecos/Tau/LisetPropBaroKiTeerXenofloraPedestal",
        creditPrice: 1000000,
        ducatPrice: 0,
      });
      // Exactly one offering date: this is what makes the app show it as NEW.
      expect(inserted.offeringDates).toHaveLength(1);
      expect(inserted.needsMetadata).toBeUndefined();
    });

    it("does not consult the Public Export when @wfcd/items knows the item", async () => {
      mockItemsCollection({ findOne: jest.fn().mockResolvedValue(null) });

      await resolveBaroInventory([
        inventoryEntry({ item: "Prisma Grinlok", uniqueName: "/Lotus/Weapons/Tenno/Rifle/PrismaGrinlok" }),
      ]);

      expect(mockLookupExport).not.toHaveBeenCalled();
    });

    it("stores an item neither source knows from the Baro listing, flagged for later", async () => {
      const insertedId = new ObjectId();
      const col = mockItemsCollection({
        findOne: jest.fn().mockResolvedValue(null),
        insertOne: jest.fn().mockResolvedValue({ insertedId }),
      });
      mockUnknownItemsCollection();

      const entry = inventoryEntry({
        item: "Unknown Widget",
        uniqueName: "/Lotus/StoreItems/Types/Items/ShipDecos/NothingMatchesThis",
      });

      const result = await resolveBaroInventory([entry]);

      expect(result.inventoryIds).toEqual([insertedId]);
      expect(result.unmatchedItems).toHaveLength(0);
      const inserted = col.insertOne.mock.calls[0][0];
      expect(inserted).toMatchObject({
        name: "Unknown Widget",
        type: "Decoration",
        uniqueName: "/Lotus/Types/Items/ShipDecos/NothingMatchesThis",
        needsMetadata: true,
      });
      expect(inserted.offeringDates).toHaveLength(1);
    });

    it("fills in a flagged item's details once the Public Export knows it", async () => {
      const id = new ObjectId();
      const col = mockItemsCollection({
        findOne: jest.fn().mockResolvedValue({
          _id: id,
          name: "Liset Prop Baro Ki Teer Xenoflora Pedestal",
          uniqueName: "/Lotus/Types/Items/ShipDecos/Tau/LisetPropBaroKiTeerXenofloraPedestal",
          type: "Decoration",
          needsMetadata: true,
        }),
      });
      mockLookupExport.mockResolvedValueOnce({
        uniqueName: "/Lotus/Types/Items/ShipDecos/Tau/LisetPropBaroKiTeerXenofloraPedestal",
        name: "Xenoflora Pedestal Decoration",
        manifest: "ExportResources",
        imageUrl: "https://content.warframe.com/PublicExport/x.png",
      });

      await resolveBaroInventory([
        inventoryEntry({
          item: "Liset Prop Baro Ki Teer Xenoflora Pedestal",
          uniqueName: "/Lotus/StoreItems/Types/Items/ShipDecos/Tau/LisetPropBaroKiTeerXenofloraPedestal",
        }),
      ]);

      expect(col.updateOne).toHaveBeenCalledWith(
        { _id: id },
        {
          $set: {
            name: "Xenoflora Pedestal Decoration",
            type: "Decoration",
            wikiImageLink: "https://content.warframe.com/PublicExport/x.png",
            cdnImageLink: "https://content.warframe.com/PublicExport/x.png",
          },
          $unset: { needsMetadata: "" },
        }
      );
      expect(col.insertOne).not.toHaveBeenCalled();
    });

    it("leaves a complete existing item alone", async () => {
      const col = mockItemsCollection({
        findOne: jest.fn().mockResolvedValue({ _id: new ObjectId(), name: "Prisma Grinlok", uniqueName: "/Lotus/Weapons/Tenno/Rifle/PrismaGrinlok" }),
      });

      await resolveBaroInventory([
        inventoryEntry({ item: "Prisma Grinlok", uniqueName: "/Lotus/Weapons/Tenno/Rifle/PrismaGrinlok" }),
      ]);

      expect(mockLookupExport).not.toHaveBeenCalled();
      expect(col.updateOne).toHaveBeenCalledTimes(1); // offeringDates only
    });

    it("logs unknown items to the unknownItems collection", async () => {
      mockItemsCollection({ findOne: jest.fn().mockResolvedValue(null) });
      const unknownCol = mockUnknownItemsCollection();

      const entry = inventoryEntry({
        item: "Mystery Item",
        uniqueName: "/Lotus/Unknown/MysteryItemXyz",
      });

      await resolveBaroInventory([entry]);

      expect(unknownCol.updateOne).toHaveBeenCalledWith(
        { uniqueName: "/Lotus/Unknown/MysteryItemXyz" },
        expect.objectContaining({
          $set: expect.objectContaining({ apiItemName: "Mystery Item" }),
          $setOnInsert: expect.objectContaining({ firstSeen: expect.any(String) }),
        }),
        { upsert: true }
      );
    });

    it("handles empty inventory array", async () => {
      mockItemsCollection();
      const result = await resolveBaroInventory([]);
      expect(result.inventoryIds).toEqual([]);
      expect(result.unmatchedItems).toEqual([]);
      expect(result.ignoredItems).toEqual([]);
    });

    it("throws when items collection is not initialized", async () => {
      await expect(resolveBaroInventory([inventoryEntry()])).rejects.toThrow(
        "Items collection not initialized"
      );
    });

    it("handles mixed inventory (existing, new, ignored, unknown)", async () => {
      const existingId = new ObjectId();
      const newInsertedId = new ObjectId();

      mockItemsCollection(
        {
          findOne: jest.fn().mockImplementation((query: any) => {
            // Return the existing Archwing mod for uniqueName key lookups;
            // everything else (Grinlok, unknown, name-based fallbacks) → null.
            if (query?.uniqueName?.$in?.includes("/Lotus/Upgrades/Mods/Archwing/Rifle/Expert/ArchwingRifleAmmoMaxModExpert")) {
              return Promise.resolve({ _id: existingId });
            }
            return Promise.resolve(null);
          }),
          insertOne: jest.fn().mockResolvedValue({ insertedId: newInsertedId }),
        },
        // Batch find result: only the Archwing mod is already in DB
        [{ uniqueName: "/Lotus/Upgrades/Mods/Archwing/Rifle/Expert/ArchwingRifleAmmoMaxModExpert" }]
      );
      mockUnknownItemsCollection();

      const result = await resolveBaroInventory([
        inventoryEntry(), // Archwing Rifle Ammo Max → existing
        inventoryEntry({ item: "Prisma Grinlok", uniqueName: "/Lotus/Weapons/Tenno/Rifle/PrismaGrinlok" }), // new via wfcd
        inventoryEntry({ item: "Void Surplus", uniqueName: "/Void" }), // ignored
        inventoryEntry({ item: "Alien Widget", uniqueName: "/Lotus/X/Y/Z/NoMatchHere" }), // unknown
      ]);

      // The unknown item is still stored (from the Baro listing), so all three
      // non-ignored items end up in the inventory.
      expect(result.inventoryIds).toHaveLength(3);
      expect(result.ignoredItems).toContain("Void Surplus");
      expect(result.unmatchedItems).toHaveLength(0);
    });

    // ── Mod image generation (new Baro mod items) ──────────────────────────

    describe("mod image generation for new mod items", () => {
      // ArchwingRifleAmmoMaxModExpert is a Mod — the wfcd mock gives it category: "Mods"
      const modEntry = () => inventoryEntry();

      beforeEach(() => {
        // Default: generate returns a fake PNG buffer
        mockGenerate.mockResolvedValue(Buffer.from("fake-png-data") as any);
        mockStoreTempModImage.mockResolvedValue(undefined);
      });

      it("inserts the new mod item with MOD_IMAGE_SENTINEL as its image", async () => {
        const insertedId = new ObjectId();
        const col = mockItemsCollection({
          findOne: jest.fn().mockResolvedValue(null),
          insertOne: jest.fn().mockResolvedValue({ insertedId }),
        });
        mockUnknownItemsCollection();

        await resolveBaroInventory([modEntry()]);

        const insertedDoc = col.insertOne.mock.calls[0][0];
        expect(insertedDoc.wikiImageLink).toBe("temp:modImage");
      });

      it("calls generate with the wfcd item data when a new mod is inserted", async () => {
        const insertedId = new ObjectId();
        mockItemsCollection({
          findOne: jest.fn().mockResolvedValue(null),
          insertOne: jest.fn().mockResolvedValue({ insertedId }),
        });
        mockUnknownItemsCollection();

        await resolveBaroInventory([modEntry()]);

        expect(mockGenerate).toHaveBeenCalledWith(
          expect.objectContaining({ name: "Archwing Rifle Ammo Max" }),
          0
        );
      });

      it("calls storeTempModImage with the inserted _id and the base64-encoded buffer", async () => {
        const insertedId = new ObjectId();
        const fakeBuffer = Buffer.from("fake-png-data");
        mockGenerate.mockResolvedValue(fakeBuffer as any);
        mockItemsCollection({
          findOne: jest.fn().mockResolvedValue(null),
          insertOne: jest.fn().mockResolvedValue({ insertedId }),
        });
        mockUnknownItemsCollection();

        await resolveBaroInventory([modEntry()]);

        expect(mockStoreTempModImage).toHaveBeenCalledWith(
          insertedId,
          fakeBuffer.toString("base64")
        );
      });

      it("does NOT call storeTempModImage when generate returns undefined", async () => {
        mockGenerate.mockResolvedValue(undefined as any);
        const insertedId = new ObjectId();
        mockItemsCollection({
          findOne: jest.fn().mockResolvedValue(null),
          insertOne: jest.fn().mockResolvedValue({ insertedId }),
        });
        mockUnknownItemsCollection();

        await resolveBaroInventory([modEntry()]);

        expect(mockStoreTempModImage).not.toHaveBeenCalled();
      });

      it("does not throw and still returns the item id when generate fails", async () => {
        mockGenerate.mockRejectedValue(new Error("Canvas render failed"));
        const insertedId = new ObjectId();
        mockItemsCollection({
          findOne: jest.fn().mockResolvedValue(null),
          insertOne: jest.fn().mockResolvedValue({ insertedId }),
        });
        mockUnknownItemsCollection();

        const result = await resolveBaroInventory([modEntry()]);

        expect(result.inventoryIds).toHaveLength(1);
        expect(result.inventoryIds[0]).toEqual(insertedId);
        expect(mockStoreTempModImage).not.toHaveBeenCalled();
      });

      it("does NOT generate an image for new non-mod items (e.g. weapons)", async () => {
        const insertedId = new ObjectId();
        mockItemsCollection({
          findOne: jest.fn().mockResolvedValue(null),
          insertOne: jest.fn().mockResolvedValue({ insertedId }),
        });
        mockUnknownItemsCollection();

        // Prisma Grinlok: category "Weapons" — not a mod
        await resolveBaroInventory([
          inventoryEntry({
            item: "Prisma Grinlok",
            uniqueName: "/Lotus/Weapons/Tenno/Rifle/PrismaGrinlok",
          }),
        ]);

        expect(mockGenerate).not.toHaveBeenCalled();
        expect(mockStoreTempModImage).not.toHaveBeenCalled();
      });

      it("does NOT generate an image for a mod item that already exists in the DB", async () => {
        const existingId = new ObjectId();
        mockItemsCollection(
          { findOne: jest.fn().mockResolvedValue({ _id: existingId }) },
          // Batch find tells identifyNewItems this item already exists
          [{ uniqueName: "/Lotus/Upgrades/Mods/Archwing/Rifle/Expert/ArchwingRifleAmmoMaxModExpert" }]
        );
        mockUnknownItemsCollection();

        await resolveBaroInventory([modEntry()]);

        expect(mockGenerate).not.toHaveBeenCalled();
        expect(mockStoreTempModImage).not.toHaveBeenCalled();
      });
    });
  });

  describe("backfillItemData", () => {
    it("only fills in a uniqueName it is sure of, and never blanks a picture", async () => {
      const loose = { _id: new ObjectId(), name: "Sands of Inaros Blueprint" }; // contains "Blueprint"
      const shared = { _id: new ObjectId(), name: "Blueprint", cdnImageLink: "kept.png" };
      const col = mockItemsCollection({}, [loose, shared]);

      await backfillItemData();

      for (const [, update] of col.updateOne.mock.calls) {
        expect(update.$set).not.toHaveProperty("uniqueName");
        expect(update.$set).not.toHaveProperty("cdnImageLink", "");
      }
    });
  });
});
