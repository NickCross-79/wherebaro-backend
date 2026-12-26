import { collections, connectToDatabase } from "../db/database.service";
import { ObjectId } from "mongodb";
import Item from "../models/Item";
import { MANUAL_UNIQUE_NAME_MAP, isIgnoredBaroItem } from "../utils/itemMappings";
import { BaroApiInventoryItem } from "./baroApiService";
import {
    WfcdItem,
    getUniqueNameKey,
    lookupWfcdItem,
    getWfcdItems,
    buildWfcdNameMaps,
    findWfcdMatch,
    isSharedWfcdName,
    uniqueNameForWfcdName,
} from "../utils/wfcdItems";
import { storeTempModImage, MOD_IMAGE_SENTINEL } from "./tempModImageService";
import { lookupPublicExportItem, typeForItem } from "./publicExportService";
import {
    canonicalUniqueName,
    findItemBySimilarName,
    findItemByUniqueName,
    uniqueNameForms,
} from "./itemIdentityService";
import { generateModImage } from "./modGeneratorLoader";

// ─── Item Resolution ─────────────────────────────────────────────────────────

/** Adds today's visit to an item that is already stored. */
async function recordOffering(dbItem: any, entry: BaroApiInventoryItem, today: string): Promise<ObjectId> {
    const update: any = { $addToSet: { offeringDates: today } };
    if (!dbItem.uniqueName && entry.uniqueName) {
        update.$set = { uniqueName: canonicalUniqueName(entry.uniqueName) };
        console.log(`[Item Service] Matched "${entry.item}" by name, backfilled its uniqueName`);
    }
    await collections.items!.updateOne({ _id: dbItem._id }, update);
    await enrichPlaceholderItem(dbItem);
    return dbItem._id;
}

/**
 * The name to store for a @wfcd/items entry. Some entries are only called
 * "Blueprint" or similar, shared by many items, which identifies nothing: keep
 * the name from Baro's listing for those.
 */
function wfcdDisplayName(wfcdItem: WfcdItem, listingName: string): string {
    return isSharedWfcdName(wfcdItem.name) ? listingName || wfcdItem.name : wfcdItem.name;
}

/**
 * Resolves a Baro API inventory item to an existing DB item, or creates a new one.
 * Matches by name, then uniqueName, then a looser name comparison, before
 * creating anything from @wfcd/items, the Public Export or Baro's own listing.
 * @param isNewItem - true when this item was not in the DB before this Baro visit;
 *                    triggers mod image generation for newly introduced mods.
 */
async function resolveOrInsertItem(
    entry: BaroApiInventoryItem,
    today: string,
    isNewItem: boolean = false
): Promise<ObjectId | null> {
    if (!collections.items) {
        throw new Error("Items collection not initialized");
    }

    const existing =
        (await collections.items.findOne({ name: entry.item })) ??
        (await findItemByUniqueName(entry.uniqueName)) ??
        (await findItemBySimilarName(entry.item));
    if (existing) return recordOffering(existing, entry, today);

    // Look up in @wfcd/items for metadata
    const wfcdItem = lookupWfcdItem(entry.uniqueName);
    if (wfcdItem) {
        const name = wfcdDisplayName(wfcdItem, entry.item);
        const known = await findItemBySimilarName(name);
        if (known) return recordOffering(known, entry, today);

        // If this is the new Baro mod item and the wiki won't have an image yet,
        // generate one locally and store it on the `current` document. The item's
        // image field is set to a sentinel so fetchCurrent can substitute the
        // generated image until the wiki sync job replaces it with the official one.
        const isNewMod = isNewItem && wfcdItem.category?.toLowerCase().includes("mod");
        const wikiImageLink = isNewMod ? MOD_IMAGE_SENTINEL : "";
        const cdnImageLink = wfcdItem.imageName ?? "";

        const newItem = new Item(
            name,
            wikiImageLink,
            cdnImageLink,
            "",
            entry.credits ?? 0,
            entry.ducats ?? 0,
            wfcdItem.type || wfcdItem.category || "Unknown",
            [today],
            [],
            [],
            wfcdItem.uniqueName,
            [], // Initial empty wishlistPushTokens
            0   // Initial wishlistCount
        );

        // Use majority write concern so the document is visible to all replica-set
        // members before resolveBaroInventory returns. Without this, a full collection
        // scan (getAllItems) immediately after can miss the new document.
        const result = await collections.items.insertOne(newItem as any, { writeConcern: { w: "majority" } });
        console.log(`[Item Service] Inserted new item: "${wfcdItem.name}" (${wfcdItem.uniqueName})`);

        if (isNewMod) {
            // Generate mod image and persist it in tempModImages (best-effort).
            // The document references this item's _id so fetchCurrent can look it up
            // and serve a data URI to the frontend until the wiki sync provides the real image.
            try {
                const rank = wfcdItem.levelStats?.length ? wfcdItem.levelStats.length - 1 : 0;
                const imageBuffer = await generateModImage(wfcdItem as any, rank);
                if (imageBuffer) {
                    await storeTempModImage(result.insertedId, imageBuffer.toString("base64"));
                    console.log(`[Item Service] Generated and stored temp mod image for new item: "${wfcdItem.name}"`);
                } else {
                    console.warn(`[Item Service] Mod image generation returned empty result for "${wfcdItem.name}"`);
                }
            } catch (err) {
                console.error(`[Item Service] Failed to generate mod image for "${wfcdItem.name}":`, err);
            }
        }

        return result.insertedId;
    }

    // @wfcd/items lags the game by days, and the items Baro brings for the first
    // time are the ones most likely to be missing from it. DE's own Public Export
    // has them as soon as they are live.
    const exportItem = await lookupPublicExportItem(entry.uniqueName);
    if (exportItem) {
        // The wiki may already have added it under this name, while Baro's
        // listing still shows an internal one.
        const known = await findItemBySimilarName(exportItem.name);
        if (known) return recordOffering(known, entry, today);

        const newItem = new Item(
            exportItem.name,
            exportItem.imageUrl,
            exportItem.imageUrl,
            "",
            entry.credits ?? 0,
            entry.ducats ?? 0,
            typeForItem(exportItem.uniqueName, exportItem.manifest),
            [today],
            [],
            [],
            exportItem.uniqueName,
            [],
            0
        );
        const result = await collections.items.insertOne(newItem as any, { writeConcern: { w: "majority" } });
        console.log(`[Item Service] Inserted new item from the Public Export: "${exportItem.name}" (${exportItem.uniqueName})`);
        return result.insertedId;
    }

    // Neither source knows it yet. Store it from Baro's own listing anyway, so it
    // still shows in the inventory and can be marked new, wishlisted and
    // reviewed. needsMetadata makes a later visit fill in the proper details.
    console.warn(`[Item Service] Unknown item: "${entry.item}" (${entry.uniqueName}) — storing it from the Baro listing`);
    await logUnknownItem(entry, isNewItem);

    const uniqueName = canonicalUniqueName(entry.uniqueName);
    const placeholder = {
        ...new Item(
            entry.item,
            "",
            "",
            "",
            entry.credits ?? 0,
            entry.ducats ?? 0,
            typeForItem(uniqueName),
            [today],
            [],
            [],
            uniqueName,
            [],
            0
        ),
        needsMetadata: true,
    };
    const result = await collections.items.insertOne(placeholder as any, { writeConcern: { w: "majority" } });
    return result.insertedId;
}

/**
 * Fills in the real name, type and image of an item that was stored from the
 * Baro listing alone (needsMetadata), once @wfcd/items or the Public Export
 * knows it. Best-effort: leaves the item untouched if neither does yet.
 */
async function enrichPlaceholderItem(dbItem: any): Promise<void> {
    if (!dbItem?.needsMetadata || !dbItem.uniqueName || !collections.items) return;

    const wfcdItem = lookupWfcdItem(dbItem.uniqueName);
    const exportItem = wfcdItem ? null : await lookupPublicExportItem(dbItem.uniqueName);
    if (!wfcdItem && !exportItem) return;

    const fields = wfcdItem
        ? {
            name: wfcdDisplayName(wfcdItem, dbItem.name),
            type: wfcdItem.type || wfcdItem.category || dbItem.type,
            cdnImageLink: wfcdItem.imageName ?? "",
        }
        : {
            name: exportItem!.name,
            type: typeForItem(exportItem!.uniqueName, exportItem!.manifest),
            wikiImageLink: exportItem!.imageUrl,
            cdnImageLink: exportItem!.imageUrl,
        };

    await collections.items.updateOne(
        { _id: dbItem._id },
        { $set: fields, $unset: { needsMetadata: "" } }
    );
    console.log(`[Item Service] Filled in details for "${dbItem.name}" → "${fields.name}"`);
}

/**
 * Identifies all genuinely new items in a Baro inventory by comparing every
 * non-ignored entry against the database in a single batch query.
 *
 * Strategy:
 * 1. Batch query by name to find existing items.
 * 2. Any entry whose name has no DB match is a candidate new item.
 * 3. For candidates, batch-check by uniqueName suffix as a fallback —
 *    if that matches, the item already exists.
 *
 * @returns Set of uniqueNames that are genuinely new (not in the DB yet).
 */
async function identifyNewItems(
    nonIgnored: BaroApiInventoryItem[]
): Promise<Set<string>> {
    if (!collections.items) {
        throw new Error("Items collection not initialized");
    }

    const newUniqueNames = new Set<string>();
    if (nonIgnored.length === 0) return newUniqueNames;

    // Primary batch query — find all DB items whose name matches any inventory item
    const names = nonIgnored.map((e) => e.item).filter(Boolean);
    const existingByName = await collections.items
        .find({ name: { $in: names } })
        .project({ name: 1 })
        .toArray();

    const foundNames = new Set(existingByName.map((i: any) => i.name));

    // Candidates: not matched by name — may still exist via uniqueName suffix fallback
    const candidates = nonIgnored.filter((e) => !foundNames.has(e.item));

    if (candidates.length > 0) {
        const uniqueNames = candidates.flatMap((e) => uniqueNameForms(e.uniqueName));
        const existingByUniqueName = await collections.items
            .find({ uniqueName: { $in: uniqueNames } })
            .project({ uniqueName: 1 })
            .toArray();

        const foundKeys = new Set(existingByUniqueName.map((i: any) => getUniqueNameKey(i.uniqueName)));

        for (const entry of candidates) {
            if (!foundKeys.has(getUniqueNameKey(entry.uniqueName))) {
                newUniqueNames.add(entry.uniqueName);
            }
        }
    }

    if (newUniqueNames.size > 0) {
        console.log(`[Item Service] Detected ${newUniqueNames.size} new item(s) this Baro visit`);
    } else {
        console.log(`[Item Service] No new items detected in this Baro visit`);
    }

    return newUniqueNames;
}

/**
 * Logs an unresolved inventory item to the unknownItems collection.
 */
async function logUnknownItem(entry: BaroApiInventoryItem, isNewItem: boolean): Promise<void> {
    if (!collections.unknownItems) {
        console.warn(`[Item Service] unknownItems collection unavailable, skipping "${entry.item}"`);
        return;
    }

    try {
        await collections.unknownItems.updateOne(
            { uniqueName: entry.uniqueName },
            {
                $set: {
                    apiItemName: entry.item,
                    uniqueName: entry.uniqueName,
                    ducats: entry.ducats,
                    credits: entry.credits,
                    isNewItem: isNewItem,
                    lastSeen: new Date().toISOString(),
                },
                $setOnInsert: { firstSeen: new Date().toISOString() },
            },
            { upsert: true }
        );
        console.log(`[Item Service] Logged unknown item: "${entry.item}"${isNewItem ? " (NEW)" : ""}`);
    } catch (error) {
        console.error(`[Item Service] Failed to log unknown item "${entry.item}":`, error);
    }
}

// ─── Exported Functions ──────────────────────────────────────────────────────

/**
 * Fetches all items from the database.
 * Vote counts come from the item's buy[] and skip[] arrays.
 */
export async function fetchAllItems(): Promise<Item[]> {
    await connectToDatabase();

    if (!collections.items) {
        throw new Error("Database collection not initialized");
    }

    // Push tokens are about 90% of the collection's size and must never leave the
    // backend, so leave them in the database rather than loading them to discard.
    const items = await collections.items
        .find({}, { projection: { wishlistPushTokens: 0 } })
        .toArray();

    // Strip push tokens again in case one ever gets through, ensure buy/skip arrays exist
    return items.map((item: any) => {
        const { wishlistPushTokens, ...rest } = item;
        return {
            ...rest,
            buy: rest.buy ?? [],
            skip: rest.skip ?? [],
        };
    });
}

/**
 * Resolves a list of Baro API inventory items to DB item ObjectIds.
 * Creates new item records for previously unseen items.
 * Skips ignored items (Void Surplus, Mod Packs, etc.).
 * @returns Object with resolved item IDs and lists of unmatched/ignored items.
 */
export async function resolveBaroInventory(inventory: BaroApiInventoryItem[]): Promise<{
    inventoryIds: ObjectId[];
    unmatchedItems: string[];
    ignoredItems: string[];
}> {
    await connectToDatabase();

    if (!collections.items) {
        throw new Error("Items collection not initialized");
    }

    const today = new Date().toISOString().split("T")[0];
    const inventoryIds: ObjectId[] = [];
    const unmatchedItems: string[] = [];
    const ignoredItems: string[] = [];

    const nonIgnored = inventory.filter((e) => !isIgnoredBaroItem(e.item));

    // Batch-compare all inventory uniqueNames against the DB to find every new item
    const newUniqueNames = await identifyNewItems(nonIgnored);

    for (const entry of inventory) {
        if (isIgnoredBaroItem(entry.item)) {
            ignoredItems.push(entry.item);
            continue;
        }

        const isNewItem = newUniqueNames.has(entry.uniqueName);
        const itemId = await resolveOrInsertItem(entry, today, isNewItem);
        if (itemId) inventoryIds.push(itemId);
        else unmatchedItems.push(entry.item);
    }

    if (ignoredItems.length > 0) {
        console.log(`[Item Service] Ignored ${ignoredItems.length} items: ${ignoredItems.join(", ")}`);
    }

    console.log(`[Item Service] Resolved ${inventoryIds.length}/${inventory.length} items`);
    if (unmatchedItems.length > 0) {
        console.warn(`[Item Service] Unmatched: ${unmatchedItems.join(", ")}`);
    }

    return { inventoryIds, unmatchedItems, ignoredItems };
}

// ─── Backfill Item Data ──────────────────────────────────────────────────────

/**
 * Backfills missing `uniqueName` and `cdnImageLink` fields on all items in the DB.
 * Uses the @wfcd/items library to match items by name.
 */
export async function backfillItemData(): Promise<{
    total: number;
    matched: number;
    unmatched: number;
    unmatchedNames: string[];
}> {
    await connectToDatabase();

    if (!collections.items) {
        throw new Error("Items collection not initialized");
    }

    const { wfcdByExactName, wfcdByNormalized, allWfcdItems } = buildWfcdNameMaps();
    console.log(`[Backfill] Loaded ${wfcdByExactName.size} items from @wfcd/items library`);

    // Fetch all items — cdnImageLink is always refreshed; uniqueName is only filled when missing
    const itemsToUpdate = await collections.items
        .find({}, { projection: { name: 1, uniqueName: 1 } })
        .toArray();

    console.log(`[Backfill] Found ${itemsToUpdate.length} items to process`);

    let matched = 0;
    let unmatched = 0;
    const unmatchedNames: string[] = [];

    for (const dbItem of itemsToUpdate) {
        const itemName = (dbItem as any).name as string;
        if (!itemName) {
            unmatched++;
            continue;
        }

        const wfcdMatch = findWfcdMatch(itemName, wfcdByExactName, wfcdByNormalized, allWfcdItems);

        if (wfcdMatch) {
            const update: Record<string, any> = {};
            // findWfcdMatch also accepts loose matches. Those are good enough for a
            // picture, but a wrong uniqueName makes Baro's next listing look like
            // a different item, which stores it twice.
            if (!(dbItem as any).uniqueName) {
                const uniqueName = uniqueNameForWfcdName(itemName) ?? MANUAL_UNIQUE_NAME_MAP[itemName.toLowerCase()];
                if (uniqueName) update.uniqueName = uniqueName;
            }
            // No image in @wfcd/items must not erase one found elsewhere
            if (wfcdMatch.imageName) update.cdnImageLink = wfcdMatch.imageName;
            if (Object.keys(update).length > 0) {
                await collections.items.updateOne({ _id: dbItem._id }, { $set: update });
            }
            matched++;
        } else {
            unmatched++;
            unmatchedNames.push(itemName);
        }
    }

    console.log(`[Backfill] Results: ${matched} matched, ${unmatched} unmatched`);
    if (unmatchedNames.length > 0) {
        console.log(`[Backfill] Unmatched items: ${unmatchedNames.join(", ")}`);
    }

    return { total: itemsToUpdate.length, matched, unmatched, unmatchedNames };
}