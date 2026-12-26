import { collections, connectToDatabase } from "../db/database.service";
import Item from "../models/Item";
import { uniqueNameForWfcdName } from "../utils/wfcdItems";
import { findItemBySimilarName, findItemByUniqueName, normalizeItemName } from "./itemIdentityService";

/** Fields that should be updated from wiki data */
const SYNC_FIELDS = ["name", "wikiImageLink", "link", "creditPrice", "ducatPrice", "type", "offeringDates"] as const;

export interface SyncResult {
    totalWikiItems: number;
    matchedItems: number;
    updatedItems: number;
    newItems: number;
    unmatchedWikiItems: string[];
    changes: { name: string; fieldsUpdated: string[] }[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a visit may be missing from the wiki before the wiki is believed. */
const WIKI_LAG_MS = 21 * DAY_MS;
/** Two dates this close are the same visit. */
const SAME_VISIT_MS = 3 * DAY_MS;

/**
 * The wiki's offering dates, plus any recent visit it has not listed yet.
 *
 * The sync runs while Baro is here, often before anyone has added the visit to
 * the wiki. Taking the wiki's dates alone dropped the current visit, which could
 * leave an item with a single date and so mark it NEW.
 */
export function mergeOfferingDates(wikiDates: string[], dbDates: string[], now: Date = new Date()): string[] {
    const time = (date: string) => new Date(date).getTime();
    const missing = dbDates.filter((date) =>
        now.getTime() - time(date) <= WIKI_LAG_MS &&
        !wikiDates.some((wikiDate) => Math.abs(time(wikiDate) - time(date)) <= SAME_VISIT_MS)
    );
    return [...new Set([...wikiDates, ...missing])].sort();
}

/**
 * Compares a wiki item to a DB item and returns an object with only the changed fields.
 * Returns null if nothing changed.
 */
export function getChangedFields(
    wikiItem: { name: string; wikiImageLink: string; link: string; creditPrice: number; ducatPrice: number; type: string; offeringDates: string[] },
    dbItem: Record<string, any>,
    now: Date = new Date()
): Record<string, any> | null {
    const updates: Record<string, any> = {};

    for (const field of SYNC_FIELDS) {
        const wikiValue = wikiItem[field];
        const dbValue = dbItem[field];

        if (field === "offeringDates") {
            const dbDates = [...(dbValue as string[] || [])].sort();
            const wikiDates = mergeOfferingDates(wikiValue as string[], dbDates, now);
            if (JSON.stringify(wikiDates) !== JSON.stringify(dbDates)) {
                updates[field] = wikiDates;
            }
        } else if (wikiValue !== undefined && wikiValue !== null && wikiValue !== "" && wikiValue !== dbValue) {
            // A blank on the wiki never erases what is stored
            updates[field] = wikiValue;
        }
    }

    return Object.keys(updates).length > 0 ? updates : null;
}

/**
 * Finds the stored item for a wiki item: by name, then by a looser name match,
 * then by uniqueName. The last only accepts an item the wiki doesn't list under
 * its own name, so one wiki entry can't take over another's record.
 */
async function findDbItem(wikiName: string, wikiNames: Set<string>) {
    const byName = await collections.items!.findOne(
        { name: { $regex: new RegExp(`^${escapeRegex(wikiName)}$`, "i") } },
        { projection: { wishlistPushTokens: 0 } }
    );
    if (byName) return byName;

    const similar = await findItemBySimilarName(wikiName);
    if (similar) return similar;

    const byUniqueName = await findItemByUniqueName(uniqueNameForWfcdName(wikiName) ?? undefined);
    return byUniqueName && !wikiNames.has(normalizeItemName(byUniqueName.name ?? "")) ? byUniqueName : null;
}

/**
 * Syncs pre-mapped wiki items into the database.
 * Only updates fields that differ. Preserves _id, likes, reviews, uniqueName,
 * wishlistPushTokens, and wishlistCount.
 */
export async function syncItems(wikiItems: Item[]): Promise<SyncResult> {
    await connectToDatabase();
    if (!collections.items) throw new Error("Items collection not initialized");

    console.log(`[Sync] Syncing ${wikiItems.length} items...`);

    const result: SyncResult = {
        totalWikiItems: wikiItems.length,
        matchedItems: 0,
        updatedItems: 0,
        newItems: 0,
        unmatchedWikiItems: [],
        changes: [],
    };

    const wikiNames = new Set(wikiItems.map((item) => normalizeItemName(item.name)));

    for (const wikiItem of wikiItems) {
        const dbItem = await findDbItem(wikiItem.name, wikiNames);

        if (!dbItem) {
            // Insert new item that doesn't exist in DB yet
            await collections.items.insertOne({
                name: wikiItem.name,
                wikiImageLink: wikiItem.wikiImageLink,
                cdnImageLink: "",
                link: wikiItem.link,
                creditPrice: wikiItem.creditPrice,
                ducatPrice: wikiItem.ducatPrice,
                type: wikiItem.type,
                offeringDates: wikiItem.offeringDates,
                likes: [],
                reviews: [],
                wishlistPushTokens: [],
                wishlistCount: 0,
            } as any);
            result.newItems++;
            console.log(`[Sync] Inserted new item: "${wikiItem.name}"`);
            continue;
        }

        result.matchedItems++;

        const changes = getChangedFields(wikiItem, dbItem);
        if (changes) {
            await collections.items.updateOne(
                { _id: dbItem._id },
                { $set: changes }
            );
            result.updatedItems++;
            result.changes.push({
                name: wikiItem.name,
                fieldsUpdated: Object.keys(changes),
            });
            console.log(`[Sync] Updated "${wikiItem.name}": ${Object.keys(changes).join(", ")}`);
        }
    }

    console.log(`[Sync] Complete — matched: ${result.matchedItems}, updated: ${result.updatedItems}, new: ${result.newItems}`);
    return result;
}


function escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
