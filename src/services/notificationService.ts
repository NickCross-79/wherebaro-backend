/**
 * Service for sending push notifications using Expo
 */
import { Expo, ExpoPushMessage, ExpoPushTicket, ExpoPushErrorReceipt } from 'expo-server-sdk';
import { getActivePushTokens, getActiveTestPushTokens, deactivatePushToken } from './pushTokenService';
import { pruneWishlistPushToken } from './wishlistService';

const expo = new Expo();

/**
 * Truncate sensitive data for logging
 */
function truncate(value: string, maxLength: number = 20): string {
  if (!value || value.length <= maxLength) return value;
  return `${value.substring(0, maxLength)}...`;
}

/**
 * Stop sending to a device that can never receive: deactivate its Baro-alert
 * registration and remove it from every item wishlist it is attached to.
 * A wishlist clean-up failure is logged, not thrown, so it can't abort a send.
 */
async function retireDeadToken(token: string): Promise<void> {
  await deactivatePushToken(token);
  try {
    await pruneWishlistPushToken(token);
  } catch (error) {
    console.error(`[Notifications] Failed to prune wishlist token ${truncate(token)}:`, error);
  }
}

/**
 * Send push notifications to all registered devices
 * @param title - Notification title
 * @param body - Notification body
 * @param data - Optional data payload
 */
export async function sendPushNotifications(
  title: string,
  body: string,
  data?: Record<string, any>,
  type?: 'arrival' | 'departure'
): Promise<{ success: number; failed: number }> {
  const pushTokens = await getActivePushTokens(type);
  return sendToTokens(pushTokens, title, body, data);
}

/**
 * Send push notifications to all registered TEST devices only
 * (devices in the testPushTokens collection).
 */
export async function sendTestPushNotifications(
  title: string,
  body: string,
  data?: Record<string, any>
): Promise<{ success: number; failed: number }> {
  const pushTokens = await getActiveTestPushTokens();
  return sendToTokens(pushTokens, title, body, data);
}

/**
 * Sends one chunk and returns a ticket per message, or null for any that could
 * not be sent.
 *
 * Expo refuses a whole request when its tokens belong to more than one project,
 * so a single stray token would cost everyone in its chunk their notification.
 * Nothing was sent in that case, so split the chunk until the stray is alone.
 */
async function sendChunk(chunk: ExpoPushMessage[]): Promise<(ExpoPushTicket | null)[]> {
  try {
    return await expo.sendPushNotificationsAsync(chunk);
  } catch (error) {
    if ((error as { code?: string })?.code === 'PUSH_TOO_MANY_EXPERIENCE_IDS' && chunk.length > 1) {
      const middle = Math.ceil(chunk.length / 2);
      return [...(await sendChunk(chunk.slice(0, middle))), ...(await sendChunk(chunk.slice(middle)))];
    }
    console.error('[Notifications] Error sending chunk:', error);
    return chunk.map(() => null);
  }
}

/**
 * Sends messages in Expo-sized chunks, retiring devices that are gone.
 *
 * Each chunk's tickets are matched against that chunk's own messages. Tickets
 * come back in the order of the chunk they belong to; matching them against the
 * whole message list breaks as soon as one chunk throws, because every later
 * ticket shifts onto the wrong token and a DeviceNotRegistered error deactivates
 * some other user's device.
 */
async function sendMessages(messages: ExpoPushMessage[]): Promise<{ success: number; failed: number }> {
  let success = 0;
  let failed = 0;

  for (const chunk of expo.chunkPushNotifications(messages)) {
    const tickets = await sendChunk(chunk);

    for (let i = 0; i < chunk.length; i++) {
      const ticket = tickets[i];
      const token = chunk[i].to as string;

      if (ticket?.status === 'ok') {
        success++;
        continue;
      }

      failed++;
      if (!ticket) continue; // the chunk's own error is already logged

      console.error(`[Notifications] Failed for ${truncate(token)}: ${ticket.message} (${ticket.details?.error})`);

      // Only retire a token if the device itself is unregistered, not for
      // server-side config issues like a missing FCM key
      if (ticket.details?.error === 'DeviceNotRegistered') {
        await retireDeadToken(token);
      }
    }
  }

  return { success, failed };
}

async function sendToTokens(
  pushTokens: string[],
  title: string,
  body: string,
  data?: Record<string, any>
): Promise<{ success: number; failed: number }> {
  try {
    console.log(`[Notifications] Sending "${title}" to ${pushTokens.length} device(s)`);

    if (pushTokens.length === 0) {
      console.warn('[Notifications] No active push tokens found — skipping send');
      return { success: 0, failed: 0 };
    }

    // Create messages
    const messages: ExpoPushMessage[] = [];
    for (const pushToken of pushTokens) {
      // Check that the token is valid
      if (!Expo.isExpoPushToken(pushToken)) {
        console.error(`[Notifications] Invalid Expo push token: ${truncate(pushToken)}`);
        await retireDeadToken(pushToken);
        continue;
      }

      messages.push({
        to: pushToken,
        sound: 'default',
        title,
        body,
        data: data || {},
        priority: 'high',
        channelId: 'baro-alerts',
      });
    }

    const { success: successCount, failed: failedCount } = await sendMessages(messages);

    console.log(`[Notifications] Result: ${successCount} sent, ${failedCount} failed`);
    return { success: successCount, failed: failedCount };

  } catch (error) {
    console.error('[Notifications] Error:', error);
    throw error;
  }
}

/**
 * Send Baro arrival notification to all devices
 */
export async function sendBaroArrivalNotification(location: string): Promise<void> {
  await sendPushNotifications(
    'Baro Ki\'teer has arrived!',
    `Visit him at ${location}`,
    { type: 'baro-arrival', location },
    'arrival'
  );
}

/**
 * Send Baro departing soon notification.
 *
 * Gated on the departure preference: this announces Baro leaving, so someone who
 * turned departure alerts off does not want it either. Without the type argument
 * it went to every active token regardless of preference.
 */
export async function sendBaroDepartingSoonNotification(hoursRemaining: number): Promise<void> {
  const hoursText = hoursRemaining === 1 ? '1 hour' : `${hoursRemaining} hours`;
  await sendPushNotifications(
    'Baro is leaving soon!',
    `Only ${hoursText} remaining to visit Baro Ki'teer`,
    { type: 'baro-leaving-soon', hoursRemaining },
    'departure'
  );
}

/**
 * Send Baro departure notification
 */
export async function sendBaroDepartureNotification(): Promise<void> {
  await sendPushNotifications(
    'Baro Ki\'teer has departed',
    'Baro has left the relay. See you next time, Tenno!',
    { type: 'baro-departure' },
    'departure'
  );
}

/**
 * Tell each device which of its wishlisted items Baro brought.
 *
 * Sent in chunks: one request per device took minutes for a couple of thousand
 * devices, long enough for Azure to stop the job before it reached them all.
 * @param matches - Push token -> names of the wishlisted items Baro has
 */
export async function sendWishlistMatchNotifications(
  matches: Map<string, string[]>
): Promise<{ success: number; failed: number }> {
  const messages: ExpoPushMessage[] = [];
  let invalid = 0;

  for (const [pushToken, itemNames] of matches) {
    if (!Expo.isExpoPushToken(pushToken)) {
      console.error(`[Notifications] Invalid Expo push token: ${truncate(pushToken)}`);
      await retireDeadToken(pushToken);
      invalid++;
      continue;
    }

    const single = itemNames.length === 1;
    messages.push({
      to: pushToken,
      sound: 'default',
      title: single
        ? 'Baro brought an item on your wishlist!'
        : `Baro brought ${itemNames.length} items on your wishlist!`,
      body: single ? 'Grab it before he leaves!' : 'Grab them before he leaves!',
      data: { type: 'wishlist-match', items: itemNames },
      priority: 'high',
      channelId: 'baro-alerts',
    });
  }

  const { success, failed } = await sendMessages(messages);
  console.log(`[Notifications] Wishlist result: ${success} sent, ${failed + invalid} failed`);
  return { success, failed: failed + invalid };
}
