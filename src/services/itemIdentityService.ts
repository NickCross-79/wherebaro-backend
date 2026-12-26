/**
 * Decides whether an item is already in the database.
 *
 * The app marks an item NEW when it has exactly one offering date, and a new
 * record starts with exactly one. So failing to recognise an existing item both
 * stores it twice and shows it as NEW. The wiki, the Baro API, @wfcd/items and
 * the Public Export all spell names slightly differently, so an exact name
 * comparison is not enough.
 */
import { collections } from "../db/database.service";
import { getUniqueNameKey } from "../utils/wfcdItems";

/** The form uniqueNames are stored in: "/Lotus/...", without the store prefix. */
export function canonicalUniqueName(uniqueName: string): string {
    return `/Lotus/${getUniqueNameKey(uniqueName)}`;
}

/** Both forms a stored uniqueName can have. Older records kept the store prefix. */
export function uniqueNameForms(uniqueName: string): string[] {
    const key = getUniqueNameKey(uniqueName);
    return [`/Lotus/${key}`, `/Lotus/StoreItems/${key}`];
}

/**
 * Reduces a name to what identifies the item: ignores case, apostrophe style and
 * spacing, and reads "Left X" and "X (Left)" as the same thing.
 */
export function normalizeItemName(name: string): string {
    const plain = name.toLowerCase().replace(/[’‘`´]/g, "'").replace(/\s+/g, " ").trim();
    const sided = plain.match(/^(left|right) (.+)$/);
    return sided ? `${sided[2]} (${sided[1]})` : plain;
}

export async function findItemByUniqueName(uniqueName?: string): Promise<any | null> {
    if (!uniqueName) return null;
    return collections.items!.findOne({ uniqueName: { $in: uniqueNameForms(uniqueName) } });
}

/** Finds an item whose name differs only in the ways normalizeItemName ignores. */
export async function findItemBySimilarName(name?: string): Promise<any | null> {
    if (!name) return null;
    const target = normalizeItemName(name);
    const names = await collections.items!.find({}).project({ name: 1 }).toArray();
    const match = names.find((item: any) => item.name && normalizeItemName(item.name) === target);
    return match ? collections.items!.findOne({ _id: match._id }) : null;
}
