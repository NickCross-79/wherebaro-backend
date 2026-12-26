/**
 * Service for managing wishlist push tokens on items.
 * When a user wishlists an item, their push token is stored
 * directly on the item document for efficient lookup during
 * Baro arrival checks.
 */
import { collections, connectToDatabase } from '../db/database.service';
import { ObjectId } from 'mongodb';

/**
 * Matches items by id, including ids of duplicates that were merged into them.
 *
 * A phone that wishlisted a duplicate keeps using that record's id after the
 * merge. Without this, removing it from the wishlist would find nothing and the
 * user would keep getting alerts they can't turn off.
 */
function byItemId(id: ObjectId | { $in: ObjectId[] }): any {
  return { $or: [{ _id: id }, { mergedIds: id }] };
}

/**
 * Records whether a device has an item wishlisted, and returns whether that
 * changes the item's count.
 *
 * This is what lets the app safely retry a request that failed: the second one
 * finds nothing left to change. A device with no record yet is changing a choice
 * made before records existed, which is always a real change.
 */
async function recordWishlist(itemId: ObjectId, uid: string, active: boolean): Promise<boolean> {
  const before = await collections.wishlists!.findOneAndUpdate(
    { item_oid: itemId, uid },
    { $set: { active } },
    { upsert: true, returnDocument: 'before' }
  );
  return before?.active !== active;
}

/**
 * Applies a wishlist change to an item. With a uid the count changes at most
 * once per device; without one (older app versions) every request counts.
 */
async function changeWishlist(itemId: ObjectId, active: boolean, pushToken?: string, uid?: string): Promise<void> {
  const items = collections.items!;
  let targetId = itemId;
  let counts = true;

  if (uid) {
    if (!collections.wishlists) throw new Error('Wishlists collection not initialized');
    const item = await items.findOne(byItemId(itemId), { projection: { _id: 1 } });
    if (!item) throw new Error(`Item not found: ${itemId}`);
    targetId = item._id;
    counts = await recordWishlist(targetId, uid, active);
  }

  const updateOps: any = {};
  if (counts) updateOps.$inc = { wishlistCount: active ? 1 : -1 };
  if (pushToken) updateOps[active ? '$addToSet' : '$pull'] = { wishlistPushTokens: pushToken };
  if (Object.keys(updateOps).length === 0) return;

  try {
    const result = await items.updateOne(byItemId(targetId), updateOps);
    if (result.matchedCount === 0) throw new Error(`Item not found: ${itemId}`);
  } catch (error) {
    // Not counted after all, so a retry must be able to count it
    if (uid && counts) await recordWishlist(targetId, uid, !active).catch(() => {});
    throw error;
  }

  if (!active) {
    await items.updateOne(
      { ...byItemId(targetId), wishlistCount: { $lt: 0 } },
      { $set: { wishlistCount: 0 } }
    );
  }
}

/**
 * Add an item to a device's wishlist.
 * @param itemId - The MongoDB ObjectId of the item
 * @param pushToken - The Expo push token to alert, if alerts are on
 * @param uid - The device, so repeating the request doesn't count twice
 */
export async function addWishlistPushToken(itemId: ObjectId, pushToken?: string, uid?: string): Promise<boolean> {
  await connectToDatabase();

  if (!collections.items) {
    throw new Error('Items collection not initialized');
  }

  // Ensure wishlistPushTokens is an array (may be null on older documents)
  if (pushToken) {
    await collections.items.updateOne(
      { ...byItemId(itemId), wishlistPushTokens: null },
      { $set: { wishlistPushTokens: [] } }
    );
  }

  await changeWishlist(itemId, true, pushToken, uid);

  console.log(`[Wishlist] Added wishlist to item ${itemId} (pushToken: ${pushToken ? 'yes' : 'no'})`);
  return true;
}

/**
 * Remove an item from a device's wishlist.
 * @param itemId - The MongoDB ObjectId of the item
 * @param pushToken - The Expo push token to stop alerting
 * @param uid - The device, so repeating the request doesn't count twice
 */
export async function removeWishlistPushToken(itemId: ObjectId, pushToken?: string, uid?: string): Promise<boolean> {
  await connectToDatabase();

  if (!collections.items) {
    throw new Error('Items collection not initialized');
  }

  await changeWishlist(itemId, false, pushToken, uid);

  console.log(`[Wishlist] Removed wishlist from item ${itemId} (pushToken: ${pushToken ? 'yes' : 'no'})`);
  return true;
}

/**
 * Bulk add or remove a push token across multiple items.
 * Does NOT change wishlistCount — used only for notification preference toggling.
 * @param itemIds - Array of MongoDB ObjectIds
 * @param pushToken - The Expo push token
 * @param action - 'add' or 'remove'
 */
export async function bulkSyncWishlistPushToken(
  itemIds: ObjectId[],
  pushToken: string,
  action: 'add' | 'remove'
): Promise<number> {
  await connectToDatabase();

  if (!collections.items) {
    throw new Error('Items collection not initialized');
  }

  if (itemIds.length === 0) return 0;

  // Ensure wishlistPushTokens is an array (may be null on older documents)
  if (action === 'add') {
    await collections.items.updateMany(
      { ...byItemId({ $in: itemIds }), wishlistPushTokens: null },
      { $set: { wishlistPushTokens: [] } }
    );
  }

  const updateOp = action === 'add'
    ? { $addToSet: { wishlistPushTokens: pushToken } }
    : { $pull: { wishlistPushTokens: pushToken } };

  const result = await collections.items.updateMany(
    byItemId({ $in: itemIds }),
    updateOp as any
  );

  console.log(`[Wishlist] Bulk ${action} push token across ${result.modifiedCount}/${itemIds.length} item(s)`);
  return result.modifiedCount;
}

/**
 * Replace an old push token with a new one across all items.
 * Used when a device's push token refreshes.
 * @param oldToken - The old Expo push token
 * @param newToken - The new Expo push token
 */
export async function replaceWishlistPushToken(oldToken: string, newToken: string): Promise<number> {
  await connectToDatabase();

  if (!collections.items) {
    throw new Error('Items collection not initialized');
  }

  // Pull the old token and add the new one in items that had it
  const itemsWithOldToken = await collections.items
    .find({ wishlistPushTokens: oldToken })
    .toArray();

  let updatedCount = 0;
  for (const item of itemsWithOldToken) {
    await collections.items.updateOne(
      { _id: item._id },
      {
        $pull: { wishlistPushTokens: oldToken },
        $addToSet: { wishlistPushTokens: newToken }
      } as any
    );
    updatedCount++;
  }

  console.log(`[Wishlist] Replaced push token across ${updatedCount} item(s)`);
  return updatedCount;
}

/**
 * Remove a push token from every item's wishlistPushTokens array.
 *
 * Used when Expo reports a device as gone. Wishlist-only tokens are never
 * stored in the pushTokens collection, so deactivating them there does
 * nothing, and they would otherwise be retried on every Baro visit forever.
 * Does NOT change wishlistCount: the item is still wishlisted, the device is
 * just unreachable.
 * @param pushToken - The Expo push token to remove
 * @returns Number of items the token was removed from
 */
export async function pruneWishlistPushToken(pushToken: string): Promise<number> {
  await connectToDatabase();

  if (!collections.items) {
    throw new Error('Items collection not initialized');
  }

  const result = await collections.items.updateMany(
    { wishlistPushTokens: pushToken },
    { $pull: { wishlistPushTokens: pushToken } } as any
  );

  if (result.modifiedCount > 0) {
    console.log(`[Wishlist] Pruned dead push token from ${result.modifiedCount} item(s)`);
  }
  return result.modifiedCount;
}

/**
 * Get all items in the current Baro inventory that have wishlisted push tokens.
 * Queries the `current` collection for inventory item IDs, then finds which
 * of those items have non-empty wishlistPushTokens arrays.
 * @returns Map of pushToken -> array of item names that matched
 */
export async function getWishlistMatchesForCurrentInventory(): Promise<Map<string, string[]>> {
  await connectToDatabase();

  if (!collections.items || !collections.current) {
    throw new Error('Items or Current collection not initialized');
  }

  // Get the current Baro inventory item IDs
  const currentRecord = await collections.current.findOne({});
  if (!currentRecord || !currentRecord.inventory || currentRecord.inventory.length === 0) {
    console.log('[Wishlist] No current Baro inventory found');
    return new Map();
  }

  const inventoryIds = currentRecord.inventory.map((id: any) =>
    typeof id === 'string' ? new ObjectId(id) : id
  );

  // Find items in Baro's inventory that have wishlist tokens
  const matchedItems = await collections.items
    .find({
      _id: { $in: inventoryIds },
      wishlistPushTokens: { $exists: true, $ne: [] }
    })
    .toArray();

  // Build a map: pushToken -> [itemName, itemName, ...]
  const tokenToItems = new Map<string, string[]>();

  for (const item of matchedItems) {
    const tokens: string[] = item.wishlistPushTokens || [];
    for (const token of tokens) {
      if (!tokenToItems.has(token)) {
        tokenToItems.set(token, []);
      }
      tokenToItems.get(token)!.push(item.name);
    }
  }

  console.log(`[Wishlist] Found ${matchedItems.length} wishlisted item(s) in Baro inventory, across ${tokenToItems.size} user(s)`);
  return tokenToItems;
}
